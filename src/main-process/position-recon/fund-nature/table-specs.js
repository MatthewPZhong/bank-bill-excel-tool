'use strict';

// 平盘资金性质校验的七类输入表：导入说明与落盘方式（约定见 ../table-specs.js；读取与逐格校验见 ../import-task.js）。
// 各数据文件的结构见 backend/position-recon/fund-nature/files.js。
const { createHash } = require('node:crypto');
const {
  B, BANK_HEADERS, INPUT_KINDS, INPUT_LABELS, INPUT_HEADERS, AMOUNT_HEADERS, DATE_HEADERS, MAPPING_TYPE_SETTLEMENT, MAPPING_ENABLED
} = require('../../../backend/position-recon/fund-nature/definitions');
const { FORMAT, LOST_BUYER, assertInput, DDL } = require('../../../backend/position-recon/fund-nature/files');
const { bankColumns, comparableValue } = require('../../../backend/position-recon/fund-nature/values');
const { mappingRowOf } = require('../../../backend/position-recon/fund-nature/channels');
const { transferColumns } = require('../../../backend/position-recon/fund-nature/transfers');
const { NO_FIELDS, orderColumns } = require('../../../backend/position-recon/fund-nature/orders');
const { SEQ_FILE_STRIDE, locateSeq, createFile, copyForRewrite, writeMeta } = require('../../../backend/position-recon/files');
const { identityKey } = require('../../../backend/database/statement-account-source');
const { canonicalHeaderMapping, normalizeHeaders } = require('../../../backend/file-service/header-structure-diff');
const { openTableFile, reportDuplicateKeys } = require('../table-file');

// 渠道地区、FundType 各记一个小字典，换汇渠道有几种也数着。种类多得不合常理时多半是选错了文件或列错了位，不导入。
const MAX_CHANNELS = 10000;
const MAX_TYPES = 2000;
const MAX_FX_CHANNELS = 10000;
const MAX_MAPPING_ROWS = 20000;
// 判定用得到的列：模板文件当前版本里改了名或没有这一列时不能导入（当成空的会判错）。
const USED_BANK_HEADERS = Object.freeze(Object.values(B).map((index) => BANK_HEADERS[index]));

// 银行对账单除内置 46 列外，还认「设置 → 模板文件」里它的当前版本（payload.bankHeaders，没有用户版本时为 null）。
function bankLayouts({ bankHeaders }) {
  const headers = normalizeHeaders(bankHeaders);
  if (!headers.length || (headers.length === BANK_HEADERS.length && headers.every((header, index) => header === BANK_HEADERS[index]))) return [];
  const { sourceIndex } = canonicalHeaderMapping(BANK_HEADERS, headers);
  const missing = USED_BANK_HEADERS.filter((header) => headers[sourceIndex[BANK_HEADERS.indexOf(header)]] !== header);
  return [{ headers, sourceIndex, problem: missing.length
    ? `这个表头是「设置 → 模板文件」里「银行对账单（导入识别结构）」的当前版本，但它没有${missing.map((header) => `「${header}」`).join('')}列，平盘资金性质校验要用到，不能导入` : '' }];
}

// 银行对账单的写入：检索列、46 列原值、两个小字典与各渠道、各 FundType、各换汇渠道的行数。
function createBankStore(db, errors) {
  const insertRow = db.prepare(`INSERT INTO bank (seq, ch, ft, dir, cur, amt, amt_fee, recon_id, order_no, customer_ref, merchant_id, biz_id, fx, bill_date, value_date, merged)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertCells = db.prepare('INSERT INTO bank_cells (seq, cells) VALUES (?, ?)');
  const dictionary = (rows, limit, label) => {
    const ids = new Map(rows.map((row) => [row.key, row.id]));
    let reported = false;
    return { ids, of(key) {
      let id = ids.get(key);
      if (id === undefined) {
        id = ids.size + 1;
        ids.set(key, id);
        if (ids.size > limit && !reported) { reported = true; errors.add(null, `${label}超过 ${limit} 种，请确认是不是选错了文件`); }
      }
      return id;
    } };
  };
  const channels = dictionary(db.prepare('SELECT id, name, region FROM bank_channels').all().map((row) => ({ id: row.id, key: JSON.stringify([row.name, row.region]) })), MAX_CHANNELS, '渠道与地区');
  const types = dictionary(db.prepare('SELECT id, name FROM bank_types').all().map((row) => ({ id: row.id, key: row.name })), MAX_TYPES, 'FundType ');
  const fxChannels = dictionary([], MAX_FX_CHANNELS, '换汇渠道（fxChannel）');
  const counts = new Map();
  return {
    add(seq, record, text) {
      const ch = channels.of(JSON.stringify([record.channel, record.region]));
      const ft = types.of(record.fundType);
      insertRow.run(seq, ch, ft, record.direction, record.currencyText, record.amount, record.amountWithFee, record.reconId, record.orderNo, record.customerRef,
        record.merchantId, record.bizId, record.fxChannel, record.billDate, record.valueDate, record.merged ? 1 : 0);
      insertCells.run(seq, text);
      const key = `${ch}|${ft}|${fxChannels.of(record.fxChannel)}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    },
    finish() {
      const insertChannel = db.prepare('INSERT OR IGNORE INTO bank_channels (id, name, region) VALUES (?, ?, ?)');
      for (const [key, id] of channels.ids) insertChannel.run(id, ...JSON.parse(key));
      const insertType = db.prepare('INSERT OR IGNORE INTO bank_types (id, name) VALUES (?, ?)');
      for (const [key, id] of types.ids) insertType.run(id, key);
      const insertCount = db.prepare('INSERT INTO bank_counts (ch, ft, fx, n) VALUES (?, ?, ?, ?) ON CONFLICT(ch, ft, fx) DO UPDATE SET n = n + excluded.n');
      const fxNames = [...fxChannels.ids.keys()]; // 编号从 1 起，按先后
      for (const [key, n] of counts) { const [ch, ft, fx] = key.split('|').map(Number); insertCount.run(ch, ft, fxNames[fx - 1], n); }
      return channels.ids.size;
    }
  };
}
const checkBank = (stored) => { const record = bankColumns(stored); return { record, problem: record.bizId ? '' : 'BizId 不能为空' }; };

// 银行对账单：BizId 不得为空或重复。
function createBankSink({ stagingDir, fileNames, errors, checkCancel }) {
  const file = openTableFile({ stagingDir, ddl: DDL.BANK });
  const store = createBankStore(file.db, errors);
  // 已经有不合格的行时只记下 BizId，好把重复的一并查出来。
  const insertKey = file.db.prepare(`INSERT INTO bank (seq, ch, ft, dir, cur, recon_id, order_no, customer_ref, merchant_id, biz_id, fx, merged) VALUES (?, 0, 0, 0, '', '', '', '', '', ?, '', 0)`);
  return {
    check: checkBank,
    add({ seq, text, record, failed }) {
      if (failed) { if (record.bizId) insertKey.run(seq, record.bizId); } else store.add(seq, record, text);
      file.tick();
    },
    verify() {
      file.db.exec(DDL.BANK_INDEX);
      checkCancel();
      reportDuplicateKeys(file.db.prepare('SELECT biz_id AS key, seq FROM bank ORDER BY biz_id, seq').iterate(), { name: 'BizId', fileNames, errors, checkCancel });
    },
    finish(files) {
      const channelCount = store.finish();
      writeMeta(file.db, { format: FORMAT, kind: INPUT_KINDS.BANK, files: JSON.stringify(files) });
      file.commit();
      return { fileName: file.fileName, channelCount };
    },
    close: file.close
  };
}

// 买入方银行对账单：每次补导与已有的合并（payload.existing：已有数据文件的绝对路径；slots：它已用掉几个文件序号）。
// 同一个 BizId：46 列的值都相同的跳过，有不同的整次不导入。这次选的几个文件之间也照此处理。
// 没有导入时另给 changedRows：与之前补导过的内容不同的行数（要换成更正过的，得先删掉已有的）。
function createBuyerSink({ stagingDir, fileNames, errors, payload }) {
  const { existing = null, slots = 0 } = payload;
  const file = openTableFile({ stagingDir, ddl: existing ? '' : `${DDL.BANK}; ${DDL.BANK_INDEX}`, open: (target) => (existing ? copyForRewrite(existing, target, LOST_BUYER) : createFile(target)) });
  if (existing) { try { assertInput(file.db, INPUT_KINDS.BUYER); } catch (error) { file.close(); throw error; } }
  const store = createBankStore(file.db, errors);
  const seqOfBiz = file.db.prepare('SELECT seq FROM bank WHERE biz_id = ? LIMIT 1');
  const cellsOf = file.db.prepare('SELECT cells FROM bank_cells WHERE seq = ?');
  const columnTypes = BANK_HEADERS.map((header) => (AMOUNT_HEADERS.includes(header) ? 'amount' : DATE_HEADERS.includes(header) ? 'date' : ''));
  let total = existing ? file.db.prepare('SELECT COUNT(*) AS n FROM bank').get().n : 0;
  let added = 0;
  let skipped = 0;
  let changedRows = 0;
  return {
    check: checkBank,
    // 已经有不合格的行时照样比对、照样存：内容不同的要一次列全。
    add({ seq, fileIndex, stored, text, record }) {
      if (!record.bizId) return;
      const known = seqOfBiz.get(record.bizId);
      if (known) {
        const before = JSON.parse(cellsOf.get(known.seq).cells);
        const differs = BANK_HEADERS.filter((_header, index) => comparableValue(before[index], columnTypes[index]) !== comparableValue(stored[index], columnTypes[index]));
        if (!differs.length) { skipped += 1; return; }
        const at = locateSeq(known.seq);
        if (at.fileIndex < slots) changedRows += 1;
        errors.add(locateSeq(seq).row, `BizId「${record.bizId}」与${at.fileIndex < slots ? '之前导入的' : fileNames.length > 1 ? `「${fileNames[at.fileIndex - slots]}」第 ${at.row} 行的` : `第 ${at.row} 行的`}同一笔流水内容不同（${differs.slice(0, 5).join('、')}${differs.length > 5 ? ' 等' : ''}）`, fileIndex);
        return;
      }
      store.add(seq + slots * SEQ_FILE_STRIDE, record, text || JSON.stringify(stored));
      added += 1;
      total += 1;
      file.tick();
    },
    verify() { if (!errors.count && !added && skipped) errors.add(null, `这 ${skipped} 行流水之前都已经导入过，没有新的`, null); },
    rejection: () => (changedRows ? { changedRows } : {}),
    // 数据文件里不记文件清单：各次导入了哪些文件由服务记在目录行里。
    finish() {
      const channelCount = store.finish();
      writeMeta(file.db, { format: FORMAT, kind: INPUT_KINDS.BUYER });
      file.commit();
      return { fileName: file.fileName, channelCount, rowCount: total, added, skipped };
    },
    close: file.close
  };
}

// 网关原始调拨订单：一行一条，运行时再按订单号归并。
function createTransferSink({ stagingDir }) {
  const file = openTableFile({ stagingDir, ddl: DDL.TRANSFERS });
  const insert = file.db.prepare('INSERT INTO transfers (seq, order_no, content, data, cells) VALUES (?, ?, ?, ?, ?)');
  return {
    check: (stored) => { const { content, ...record } = transferColumns(stored); return { record: { content, data: record }, problem: record.orderNo ? '' : '订单号不能为空' }; },
    add({ seq, text, record, failed }) {
      if (!failed) insert.run(seq, record.data.orderNo, createHash('sha256').update(record.content).digest('hex').slice(0, 32), JSON.stringify(record.data), text);
      file.tick();
    },
    verify() {},
    finish(files) {
      writeMeta(file.db, { format: FORMAT, kind: INPUT_KINDS.TRANSFER, files: JSON.stringify(files) });
      file.commit();
      return { fileName: file.fileName, channelCount: 0 };
    },
    close: file.close
  };
}

// 网关入账、网关出账、中台出金：先写中间表，再按单号排好序写成聚簇表。单号为空的行用不上，只计数。
const createOrderSink = (kind) => ({ stagingDir, checkCancel }) => {
  const file = openTableFile({ stagingDir, ddl: DDL.ORDERS, scratchDdl: 'CREATE TABLE scratch.raw (no TEXT NOT NULL, seq INTEGER NOT NULL, fields TEXT NOT NULL)' });
  const insert = file.db.prepare('INSERT INTO scratch.raw (no, seq, fields) VALUES (?, ?, ?)');
  let withoutNo = 0;
  return {
    check: (stored) => ({ record: orderColumns(kind, stored), problem: '' }),
    add({ seq, record, failed }) {
      if (!record.no) withoutNo += 1;
      else if (!failed) insert.run(record.no, seq, JSON.stringify(record.fields));
      file.tick();
    },
    verify() {},
    finish(files) {
      checkCancel();
      file.db.exec('INSERT INTO order_rows (no, seq, fields) SELECT no, seq, fields FROM scratch.raw ORDER BY no, seq');
      writeMeta(file.db, { format: FORMAT, kind, files: JSON.stringify(files) });
      file.commit();
      return { fileName: file.fileName, channelCount: 0, withoutNo, noField: NO_FIELDS[kind] };
    },
    close: file.close
  };
};

// 换汇渠道映射配置：很小，只留“清结算渠道映射 + 启用”的行，存进目录行，不另存数据文件。
function createMappingSink({ errors }) {
  const rows = new Map();
  const fxOf = new Map();
  let ignored = 0;
  return {
    check: (stored) => ({ record: mappingRowOf(stored), problem: '' }),
    add({ record }) {
      if (!record) return;
      if (!record.bank || !record.fxChannel) { ignored += 1; return; }
      rows.set(JSON.stringify([record.bank, record.region, record.fxChannel]), record);
      const key = identityKey(record.bank, record.region);
      if (!fxOf.has(key)) fxOf.set(key, new Set());
      fxOf.get(key).add(record.fxChannel);
    },
    verify() {
      if (errors.count) return;
      if (!rows.size) errors.add(null, `没有可用的行：须有映射类型为“${MAPPING_TYPE_SETTLEMENT}”、状态为“${MAPPING_ENABLED}”，且清结算渠道名、映射换汇渠道都不为空的行`, null);
      else if (rows.size > MAX_MAPPING_ROWS) errors.add(null, `清结算渠道映射超过 ${MAX_MAPPING_ROWS} 行，请确认是不是选错了文件`, null);
    },
    finish: () => ({ data: { rows: [...rows.values()] }, channelCount: fxOf.size, ignored, conflicts: [...fxOf.values()].filter((set) => set.size > 1).length }),
    close() {}
  };
}

const spec = (kind, createSink, extra = {}) => Object.freeze({ label: INPUT_LABELS[kind], headers: INPUT_HEADERS[kind], amountHeaders: AMOUNT_HEADERS, dateHeaders: DATE_HEADERS,
  excelDecimals: true, createSink, ...extra });
const FUND_TABLES = Object.freeze({
  [INPUT_KINDS.MAPPING]: spec(INPUT_KINDS.MAPPING, createMappingSink),
  [INPUT_KINDS.BANK]: spec(INPUT_KINDS.BANK, createBankSink, { layouts: bankLayouts }),
  [INPUT_KINDS.BUYER]: spec(INPUT_KINDS.BUYER, createBuyerSink, { layouts: bankLayouts }),
  // 各订单表可以只有表头：当期没有这类订单是正常情况（spec I19）。
  [INPUT_KINDS.TRANSFER]: spec(INPUT_KINDS.TRANSFER, createTransferSink, { allowEmpty: true }),
  [INPUT_KINDS.INBOUND]: spec(INPUT_KINDS.INBOUND, createOrderSink(INPUT_KINDS.INBOUND), { allowEmpty: true }),
  [INPUT_KINDS.OUTBOUND]: spec(INPUT_KINDS.OUTBOUND, createOrderSink(INPUT_KINDS.OUTBOUND), { allowEmpty: true }),
  [INPUT_KINDS.PAYOUT]: spec(INPUT_KINDS.PAYOUT, createOrderSink(INPUT_KINDS.PAYOUT), { allowEmpty: true })
});

module.exports = { FUND_TABLES };
