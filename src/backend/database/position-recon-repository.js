'use strict';

// v3.2.34：平盘对账（重做）的目录表（建表见 migrations.ensurePositionReconSupport）。主库只存目录：
//   每类输入表当前一份（分工表很小，内容直接存 data_json；其余三张的数据在 run-data/position-recon/inputs/ 下）、
//   当前待确认的运行结果一行、每个已确认批次一行、每个账期的批次序号。
//   会让运行结果作废的写入（换输入表）在同一事务里删掉运行结果行，文件由调用方在提交后删除。
//   原始导入文件（v3.2.36）：position_recon_original_refs 记每个文件归谁用——当前输入（owner_id = 导入时间）、待确认结果或批次
//   （owner_id = 数据文件路径）。归属随所属的行一起增删；没有引用的文件由服务删除。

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

// 引用的归属者仍在：输入表按类型与导入时间、运行结果与批次按数据文件路径对。
const LIVE_REF = `((r.owner = 'input' AND EXISTS (SELECT 1 FROM position_recon_inputs i WHERE i.kind = r.kind AND i.imported_at = r.owner_id))
  OR (r.owner = 'run' AND EXISTS (SELECT 1 FROM position_recon_runs n WHERE n.file_rel_path = r.owner_id))
  OR (r.owner = 'batch' AND EXISTS (SELECT 1 FROM position_recon_batches b WHERE b.file_rel_path = r.owner_id)))`;

function createPositionReconRepository(db) {
  const takeRun = () => {
    const current = db.prepare('SELECT file_rel_path AS fileRelPath FROM position_recon_runs WHERE id = 1').get();
    if (current) db.exec('DELETE FROM position_recon_runs WHERE id = 1');
    db.exec("DELETE FROM position_recon_original_refs WHERE owner = 'run'");
    return current ? current.fileRelPath : null;
  };
  const takeInput = (kind) => {
    const old = db.prepare('SELECT file_rel_path AS fileRelPath FROM position_recon_inputs WHERE kind = ?').get(kind);
    db.prepare('DELETE FROM position_recon_inputs WHERE kind = ?').run(kind);
    db.prepare("DELETE FROM position_recon_original_refs WHERE owner = 'input' AND kind = ?").run(kind);
    return old ? old.fileRelPath : null;
  };
  const takeBatch = (id) => {
    const old = db.prepare('SELECT file_rel_path AS fileRelPath FROM position_recon_batches WHERE id = ?').get(id);
    if (!old) return null;
    db.prepare('DELETE FROM position_recon_batches WHERE id = ?').run(id);
    db.prepare("DELETE FROM position_recon_original_refs WHERE owner = 'batch' AND owner_id = ?").run(old.fileRelPath);
    return old.fileRelPath;
  };
  // originals：[{ name, sha256, sizeBytes, rows }]，按文件的先后。
  const addOriginals = (owner, ownerId, kind, originals, importedAt) => {
    const insert = db.prepare(`INSERT INTO position_recon_original_refs (owner, owner_id, kind, ordinal, file_name, sha256, size_bytes, row_count, imported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    (originals || []).forEach((item, index) => insert.run(owner, ownerId, kind, index, item.name, item.sha256, item.sizeBytes, item.rows, importedAt));
  };

  return Object.freeze({
    listInputs() { return db.prepare(`SELECT ${INPUT_SELECT} FROM position_recon_inputs`).all().map(input); },
    getInput(kind) { return input(db.prepare(`SELECT ${INPUT_SELECT} FROM position_recon_inputs WHERE kind = ?`).get(kind)); },
    // 替换一类输入表，同时作废当前运行结果。entry.originals：这次存下来的原始文件（没有存则不给）。
    // 返回提交后应删除的文件（被替换的输入文件、作废的运行结果文件）。
    replaceInput(entry, importedAt) {
      return transaction(db, () => {
        const old = takeInput(entry.kind);
        db.prepare(`INSERT INTO position_recon_inputs (kind, file_name, sha256, row_count, file_rel_path, data_json, imported_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(entry.kind, entry.fileName, entry.sha256, entry.rowCount, entry.fileRelPath || null,
          entry.data ? JSON.stringify(entry.data) : null, importedAt);
        addOriginals('input', importedAt, entry.kind, entry.originals, importedAt);
        return { staleFiles: [old, takeRun()].filter(Boolean) };
      });
    },
    // 删除一类输入表，同时作废当前运行结果。须仍是调用方看到的那一次导入（importedAt），否则不删、返回 null。
    deleteInput({ kind, importedAt }) {
      return transaction(db, () => {
        if (!db.prepare('SELECT 1 FROM position_recon_inputs WHERE kind = ? AND imported_at = ?').get(kind, importedAt)) return null;
        const old = takeInput(kind);
        const runFile = takeRun();
        return { staleFiles: [old, runFile].filter(Boolean), runDiscarded: Boolean(runFile) };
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
    // 须仍是调用方读到的那份结果（expectedFile），否则不切换。originals：这次回导的文件（没有存则不给），替换上一次的。返回被替换下来的旧文件。
    replaceRunFile({ expectedFile, fileRelPath, adjustments, stats, originals, adjustedAt }) {
      return transaction(db, () => {
        const current = db.prepare('SELECT file_rel_path AS fileRelPath FROM position_recon_runs WHERE id = 1').get();
        if (!current || current.fileRelPath !== expectedFile) throw new Error('运行结果已变化，请重新导入调整');
        db.prepare('UPDATE position_recon_runs SET file_rel_path = ?, adjustments_json = ?, stats_json = ? WHERE id = 1')
          .run(fileRelPath, adjustments ? JSON.stringify(adjustments) : null, JSON.stringify(stats));
        db.exec("DELETE FROM position_recon_original_refs WHERE owner = 'run'");
        addOriginals('run', fileRelPath, 'adjustment', originals, adjustedAt);
        return { staleFile: expectedFile };
      });
    },
    discardRun() { return transaction(db, () => takeRun()); },
    // 删除待确认的运行结果。须仍是调用方看到的那一份，否则不删、返回 null。
    deleteRun(expectedFile) {
      return transaction(db, () => (db.prepare('SELECT 1 FROM position_recon_runs WHERE file_rel_path = ?').get(expectedFile) ? takeRun() : null));
    },
    // 设置类写入：write（写设置）与作废运行结果在同一个事务里，要么都生效要么都不生效。返回被作废的结果文件。
    discardRunWith(write) { return transaction(db, () => { write(); return takeRun(); }); },

    nextVersion(period) {
      const row = db.prepare('SELECT last_version AS lastVersion FROM position_recon_versions WHERE period = ?').get(period);
      return (row ? row.lastVersion : 0) + 1;
    },
    // 确认：登记批次、推进该账期的序号、移除运行结果行，三者同一事务。序号须正好是下一个，否则不登记。
    // 当前输入表与这份结果回导时存下的原始文件一并记到批次名下。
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
        db.prepare(`INSERT INTO position_recon_original_refs (owner, owner_id, kind, ordinal, file_name, sha256, size_bytes, row_count, imported_at)
          SELECT 'batch', ?, r.kind, r.ordinal, r.file_name, r.sha256, r.size_bytes, r.row_count, r.imported_at
          FROM position_recon_original_refs r WHERE r.owner IN ('input', 'run') AND ${LIVE_REF}`).run(entry.fileRelPath);
        return { batch: batch(db.prepare(`SELECT ${BATCH_SELECT} FROM position_recon_batches WHERE id = ?`).get(id)), runFile: takeRun() };
      });
    },
    listBatches() {
      return db.prepare(`SELECT ${BATCH_SELECT} FROM position_recon_batches ORDER BY period DESC, version DESC`).all().map(batch);
    },
    // 删除一个已确认批次。批次序号不回退（不重复使用）。不存在时返回 null。
    deleteBatch(id) { return transaction(db, () => takeBatch(id)); },
    getBatch(id) { return batch(db.prepare(`SELECT ${BATCH_SELECT} FROM position_recon_batches WHERE id = ?`).get(id)); },
    latestBatch() {
      return batch(db.prepare(`SELECT ${BATCH_SELECT} FROM position_recon_batches ORDER BY id DESC LIMIT 1`).get());
    },
    // 确认时的输入与设置（指纹）和给定值相同的最近一个批次；没有则为 null。
    latestBatchFor(inputFingerprint) {
      return batch(db.prepare(`SELECT ${BATCH_SELECT} FROM position_recon_batches WHERE input_fingerprint = ? ORDER BY id DESC LIMIT 1`)
        .get(String(inputFingerprint)));
    },

    // 全部有效的原始文件引用。batchId、batchNo 只有归批次的才有。
    listOriginalRefs() {
      return db.prepare(`SELECT r.owner, r.kind, r.ordinal, r.file_name AS fileName, r.sha256, r.size_bytes AS sizeBytes, r.row_count AS rowCount,
        r.imported_at AS importedAt, c.id AS batchId, c.batch_no AS batchNo FROM position_recon_original_refs r
        LEFT JOIN position_recon_batches c ON r.owner = 'batch' AND c.file_rel_path = r.owner_id
        WHERE ${LIVE_REF} ORDER BY r.imported_at DESC, r.kind, r.ordinal, c.id`).all();
    },
    // 启动清理用：删掉归属者已不在的引用（退回旧版本换过输入表之后会有），以及文件已丢失（missing：摘要）的引用。
    pruneOriginalRefs(missing = []) {
      return transaction(db, () => {
        db.exec(`DELETE FROM position_recon_original_refs AS r WHERE NOT ${LIVE_REF}`);
        const remove = db.prepare('DELETE FROM position_recon_original_refs WHERE sha256 = ?');
        for (const sha256 of missing) remove.run(sha256);
      });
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
            takeInput(entry.id);
            const runFile = takeRun();
            if (runFile) staleFiles.push(runFile);
          } else if (entry.kind === 'run') takeRun();
          else takeBatch(entry.id);
        }
        return { staleFiles };
      });
    }
  });
}

module.exports = { createPositionReconRepository };
