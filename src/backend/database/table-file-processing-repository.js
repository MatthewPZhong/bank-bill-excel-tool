'use strict';

// v3.2.33：表格文件数据处理的台账（建表见 migrations.ensureTableFileProcessingSupport）。
//   主库只存流程配置与执行记录（文件名、大小、行数、计数），不存任何明细行。
//   执行记录带流程名称与配置快照，不设到流程表的外键：删除流程不影响已有记录。

const IN_CHUNK = 400;
const FLOW_SELECT = `id, name, chain, config_json AS configJson, sort_order AS sortOrder,
  last_output_dir AS lastOutputDir, created_at AS createdAt, updated_at AS updatedAt`;
const RUN_SELECT = `id, flow_id AS flowId, flow_name AS flowName, chain, status, run_date AS runDate,
  started_at AS startedAt, finished_at AS finishedAt, duration_ms AS durationMs,
  input_file_count AS inputFileCount, input_row_count AS inputRowCount,
  output_file_count AS outputFileCount, output_row_count AS outputRowCount,
  unmatched_row_count AS unmatchedRowCount, output_dir AS outputDir, message`;
const FILE_COLUMNS = `f.id, f.run_id AS runId, f.seq, f.file_name AS fileName, f.byte_size AS byteSize,
  f.sheet_count AS sheetCount, f.row_count AS rowCount,
  r.flow_name AS flowName, r.status, r.run_date AS runDate, r.started_at AS startedAt`;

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

function flow(row) {
  if (!row) return null;
  const { configJson, ...rest } = row;
  return { ...rest, config: JSON.parse(configJson) };
}

function dateClause(date, column) {
  return date ? { where: `WHERE ${column} = ?`, params: [date] } : { where: '', params: [] };
}

function createTableFileProcessingRepository(db) {
  return Object.freeze({
    listFlows() {
      return db.prepare(`SELECT ${FLOW_SELECT} FROM table_file_flows ORDER BY sort_order, id`).all().map(flow);
    },
    getFlow(id) {
      return flow(db.prepare(`SELECT ${FLOW_SELECT} FROM table_file_flows WHERE id = ?`).get(id));
    },
    insertFlow({ name, nameKey, chain, config }, now) {
      return transaction(db, () => {
        const next = db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS next FROM table_file_flows').get().next;
        const info = db.prepare(`INSERT INTO table_file_flows (name, name_key, chain, config_json, sort_order, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`).run(name, nameKey, chain, JSON.stringify(config), next, now, now);
        return Number(info.lastInsertRowid);
      });
    },
    updateFlow(id, { name, nameKey, chain, config }, now) {
      return Number(db.prepare(`UPDATE table_file_flows SET name = ?, name_key = ?, chain = ?, config_json = ?, updated_at = ?
        WHERE id = ?`).run(name, nameKey, chain, JSON.stringify(config), now, id).changes) === 1;
    },
    deleteFlow(id) {
      return Number(db.prepare('DELETE FROM table_file_flows WHERE id = ?').run(id).changes) === 1;
    },
    setFlowLastOutputDir(id, directory) {
      db.prepare('UPDATE table_file_flows SET last_output_dir = ? WHERE id = ?').run(directory, id);
    },

    // 一次运行的记录与它的输入、输出文件同一事务写入。
    insertRun(run, inputs, outputs) {
      return transaction(db, () => {
        const info = db.prepare(`INSERT INTO table_file_runs (flow_id, flow_name, chain, status, run_date, started_at, finished_at,
          duration_ms, input_file_count, input_row_count, output_file_count, output_row_count, unmatched_row_count,
          output_dir, message, config_json, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          run.flowId, run.flowName, run.chain, run.status, run.runDate, run.startedAt, run.finishedAt,
          run.durationMs, inputs.length, run.inputRowCount, outputs.length, run.outputRowCount, run.unmatchedRowCount,
          run.outputDir, run.message, JSON.stringify(run.config), JSON.stringify(run.detail));
        const runId = Number(info.lastInsertRowid);
        const insertInput = db.prepare(`INSERT INTO table_file_run_inputs (run_id, seq, file_name, byte_size, sheet_count, row_count)
          VALUES (?, ?, ?, ?, ?, ?)`);
        inputs.forEach((file, index) => insertInput.run(runId, index + 1, file.fileName, file.byteSize, file.sheetCount, file.rowCount));
        const insertOutput = db.prepare(`INSERT INTO table_file_run_outputs (run_id, seq, file_name, kind, byte_size, sheet_count, row_count)
          VALUES (?, ?, ?, ?, ?, ?, ?)`);
        outputs.forEach((file, index) => insertOutput.run(runId, index + 1, file.fileName, file.kind, file.byteSize, file.sheetCount, file.rowCount));
        return runId;
      });
    },
    listRuns({ date = '' } = {}) {
      const { where, params } = dateClause(date, 'run_date');
      return db.prepare(`SELECT ${RUN_SELECT} FROM table_file_runs ${where} ORDER BY started_at DESC, id DESC`).all(...params);
    },
    listRunInputs({ date = '' } = {}) {
      const { where, params } = dateClause(date, 'r.run_date');
      return db.prepare(`SELECT ${FILE_COLUMNS} FROM table_file_run_inputs f JOIN table_file_runs r ON r.id = f.run_id
        ${where} ORDER BY r.started_at DESC, r.id DESC, f.seq`).all(...params);
    },
    listRunOutputs({ date = '' } = {}) {
      const { where, params } = dateClause(date, 'r.run_date');
      return db.prepare(`SELECT ${FILE_COLUMNS}, f.kind, r.output_dir AS outputDir FROM table_file_run_outputs f
        JOIN table_file_runs r ON r.id = f.run_id ${where} ORDER BY r.started_at DESC, r.id DESC, f.seq`).all(...params);
    },
    getRun(id) {
      const row = db.prepare(`SELECT ${RUN_SELECT}, config_json AS configJson, detail_json AS detailJson
        FROM table_file_runs WHERE id = ?`).get(id);
      if (!row) return null;
      const { configJson, detailJson, ...rest } = row;
      return {
        ...rest,
        config: JSON.parse(configJson),
        detail: JSON.parse(detailJson),
        inputs: db.prepare(`SELECT seq, file_name AS fileName, byte_size AS byteSize, sheet_count AS sheetCount, row_count AS rowCount
          FROM table_file_run_inputs WHERE run_id = ? ORDER BY seq`).all(id),
        outputs: db.prepare(`SELECT seq, file_name AS fileName, kind, byte_size AS byteSize, sheet_count AS sheetCount, row_count AS rowCount
          FROM table_file_run_outputs WHERE run_id = ? ORDER BY seq`).all(id)
      };
    },
    // 只删记录，不动用户目录里的文件。
    deleteRuns(ids) {
      const list = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter(Number.isSafeInteger))];
      if (list.length === 0) return 0;
      return transaction(db, () => {
        let deleted = 0;
        for (let index = 0; index < list.length; index += IN_CHUNK) {
          const part = list.slice(index, index + IN_CHUNK);
          const marks = part.map(() => '?').join(',');
          db.prepare(`DELETE FROM table_file_run_inputs WHERE run_id IN (${marks})`).run(...part);
          db.prepare(`DELETE FROM table_file_run_outputs WHERE run_id IN (${marks})`).run(...part);
          deleted += Number(db.prepare(`DELETE FROM table_file_runs WHERE id IN (${marks})`).run(...part).changes);
        }
        return deleted;
      });
    }
  });
}

module.exports = { createTableFileProcessingRepository };
