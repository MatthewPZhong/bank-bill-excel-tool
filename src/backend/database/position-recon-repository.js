'use strict';

// v3.2.34：平盘对账（重做）的目录表（建表见 migrations.ensurePositionReconSupport）。主库只存目录：
//   每类输入表当前一份（分工表很小，内容直接存 data_json；其余三张的数据在 run-data/position-recon/inputs/ 下）、
//   当前待确认的运行结果一行、每个已确认批次一行、每个账期的批次序号。
//   会让运行结果作废的写入（换输入表）在同一事务里删掉运行结果行，文件由调用方在提交后删除。

const INPUT_SELECT = `kind, file_name AS fileName, sha256, row_count AS rowCount, file_rel_path AS fileRelPath,
  data_json AS dataJson, imported_at AS importedAt`;
const RUN_SELECT = `period, channels_json AS channelsJson, stats_json AS statsJson, input_fingerprint AS inputFingerprint,
  adjustments_json AS adjustmentsJson, file_rel_path AS fileRelPath, created_at AS createdAt`;
const BATCH_SELECT = `id, period, version, batch_no AS batchNo, channels_json AS channelsJson, stats_json AS statsJson,
  input_fingerprint AS inputFingerprint, inputs_json AS inputsJson, file_rel_path AS fileRelPath, confirmed_at AS confirmedAt`;

function input(row) {
  if (!row) return null;
  const { dataJson, ...rest } = row;
  return { ...rest, data: dataJson ? JSON.parse(dataJson) : null };
}
function run(row) {
  if (!row) return null;
  const { channelsJson, statsJson, adjustmentsJson, ...rest } = row;
  return { ...rest, channels: JSON.parse(channelsJson), stats: JSON.parse(statsJson),
    adjustments: adjustmentsJson ? JSON.parse(adjustmentsJson) : null };
}
function batch(row) {
  if (!row) return null;
  const { channelsJson, statsJson, inputsJson, ...rest } = row;
  return { ...rest, channels: JSON.parse(channelsJson), stats: JSON.parse(statsJson), inputs: JSON.parse(inputsJson) };
}
function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = work();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* 保留原错误 */ }
    throw error;
  }
}

function createPositionReconRepository(db) {
  const takeRun = () => {
    const current = db.prepare('SELECT file_rel_path AS fileRelPath FROM position_recon_runs WHERE id = 1').get();
    if (current) db.exec('DELETE FROM position_recon_runs WHERE id = 1');
    return current ? current.fileRelPath : null;
  };

  return Object.freeze({
    listInputs() { return db.prepare(`SELECT ${INPUT_SELECT} FROM position_recon_inputs`).all().map(input); },
    getInput(kind) { return input(db.prepare(`SELECT ${INPUT_SELECT} FROM position_recon_inputs WHERE kind = ?`).get(kind)); },
    // 替换一类输入表，同时作废当前运行结果。返回提交后应删除的文件（被替换的输入文件、作废的运行结果文件）。
    replaceInput(entry, importedAt) {
      return transaction(db, () => {
        const old = db.prepare('SELECT file_rel_path AS fileRelPath FROM position_recon_inputs WHERE kind = ?').get(entry.kind);
        db.prepare('DELETE FROM position_recon_inputs WHERE kind = ?').run(entry.kind);
        db.prepare(`INSERT INTO position_recon_inputs (kind, file_name, sha256, row_count, file_rel_path, data_json, imported_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(entry.kind, entry.fileName, entry.sha256, entry.rowCount, entry.fileRelPath || null,
          entry.data ? JSON.stringify(entry.data) : null, importedAt);
        return { staleFiles: [old && old.fileRelPath, takeRun()].filter(Boolean) };
      });
    },

    getRun() { return run(db.prepare(`SELECT ${RUN_SELECT} FROM position_recon_runs WHERE id = 1`).get()); },
    // 保存本次运行结果（覆盖上一次未确认的）。返回被覆盖的结果文件。
    saveRun(entry, createdAt) {
      return transaction(db, () => {
        const staleFile = takeRun();
        db.prepare(`INSERT INTO position_recon_runs (id, period, channels_json, stats_json, input_fingerprint, adjustments_json,
          file_rel_path, created_at) VALUES (1, ?, ?, ?, ?, NULL, ?, ?)`).run(entry.period, JSON.stringify(entry.channels),
          JSON.stringify(entry.stats), entry.inputFingerprint, entry.fileRelPath, createdAt);
        return { staleFile };
      });
    },
    // 回导调整后：切换到按调整重算过的新结果文件，同时记下调整摘要与统计（同一条语句，三者不会各自为政）。
    // 须仍是调用方读到的那份结果（expectedFile），否则不切换。返回被替换下来的旧文件。
    replaceRunFile({ expectedFile, fileRelPath, adjustments, stats }) {
      return transaction(db, () => {
        const current = db.prepare('SELECT file_rel_path AS fileRelPath FROM position_recon_runs WHERE id = 1').get();
        if (!current || current.fileRelPath !== expectedFile) throw new Error('运行结果已变化，请重新导入调整');
        db.prepare('UPDATE position_recon_runs SET file_rel_path = ?, adjustments_json = ?, stats_json = ? WHERE id = 1')
          .run(fileRelPath, adjustments ? JSON.stringify(adjustments) : null, JSON.stringify(stats));
        return { staleFile: expectedFile };
      });
    },
    discardRun() { return transaction(db, () => takeRun()); },
    // 设置类写入：write（写设置）与作废运行结果在同一个事务里，要么都生效要么都不生效。返回被作废的结果文件。
    discardRunWith(write) { return transaction(db, () => { write(); return takeRun(); }); },

    nextVersion(period) {
      const row = db.prepare('SELECT last_version AS lastVersion FROM position_recon_versions WHERE period = ?').get(period);
      return (row ? row.lastVersion : 0) + 1;
    },
    // 确认：登记批次、推进该账期的序号、移除运行结果行，三者同一事务。序号须正好是下一个，否则不登记。
    confirmBatch(entry, confirmedAt) {
      return transaction(db, () => {
        const row = db.prepare('SELECT last_version AS lastVersion FROM position_recon_versions WHERE period = ?').get(entry.period);
        if (entry.version !== (row ? row.lastVersion : 0) + 1) throw new Error('批次序号已变化，请重新确认');
        // 确认的须是生成这份批次文件时读的那份运行结果。
        const current = db.prepare('SELECT file_rel_path AS fileRelPath FROM position_recon_runs WHERE id = 1').get();
        if (entry.runFile !== undefined && (!current || current.fileRelPath !== entry.runFile)) throw new Error('运行结果已变化，请重新确认');
        db.prepare(`INSERT INTO position_recon_versions (period, last_version) VALUES (?, ?)
          ON CONFLICT(period) DO UPDATE SET last_version = excluded.last_version`).run(entry.period, entry.version);
        const id = Number(db.prepare(`INSERT INTO position_recon_batches (period, version, batch_no, channels_json, stats_json,
          input_fingerprint, inputs_json, file_rel_path, confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(entry.period,
          entry.version, entry.batchNo, JSON.stringify(entry.channels), JSON.stringify(entry.stats), entry.inputFingerprint,
          JSON.stringify(entry.inputs), entry.fileRelPath, confirmedAt).lastInsertRowid);
        return { batch: batch(db.prepare(`SELECT ${BATCH_SELECT} FROM position_recon_batches WHERE id = ?`).get(id)), runFile: takeRun() };
      });
    },
    listBatches() {
      return db.prepare(`SELECT ${BATCH_SELECT} FROM position_recon_batches ORDER BY period DESC, version DESC`).all().map(batch);
    },
    getBatch(id) { return batch(db.prepare(`SELECT ${BATCH_SELECT} FROM position_recon_batches WHERE id = ?`).get(id)); },
    latestBatch() {
      return batch(db.prepare(`SELECT ${BATCH_SELECT} FROM position_recon_batches ORDER BY id DESC LIMIT 1`).get());
    },
    // 确认时的输入与设置（指纹）和给定值相同的最近一个批次；没有则为 null。
    latestBatchFor(inputFingerprint) {
      return batch(db.prepare(`SELECT ${BATCH_SELECT} FROM position_recon_batches WHERE input_fingerprint = ? ORDER BY id DESC LIMIT 1`)
        .get(String(inputFingerprint)));
    },

    // 启动清理用：目录里登记的全部数据文件。
    listFiles() {
      return [
        ...db.prepare('SELECT kind AS id, file_rel_path AS fileRelPath FROM position_recon_inputs WHERE file_rel_path IS NOT NULL').all()
          .map((row) => ({ ...row, kind: 'input' })),
        ...db.prepare('SELECT id, file_rel_path AS fileRelPath FROM position_recon_runs').all().map((row) => ({ ...row, kind: 'run' })),
        ...db.prepare('SELECT id, file_rel_path AS fileRelPath FROM position_recon_batches').all().map((row) => ({ ...row, kind: 'batch' }))
      ];
    },
    // 文件确实已丢失的目录行：输入表丢失同时作废运行结果。
    removeEntries(entries) {
      return transaction(db, () => {
        const staleFiles = [];
        for (const entry of entries) {
          if (entry.kind === 'input') {
            db.prepare('DELETE FROM position_recon_inputs WHERE kind = ?').run(entry.id);
            const runFile = takeRun();
            if (runFile) staleFiles.push(runFile);
          } else if (entry.kind === 'run') db.exec('DELETE FROM position_recon_runs WHERE id = 1');
          else db.prepare('DELETE FROM position_recon_batches WHERE id = ?').run(entry.id);
        }
        return { staleFiles };
      });
    }
  });
}

module.exports = { createPositionReconRepository };
