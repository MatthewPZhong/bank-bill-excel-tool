'use strict';

// Amazon Inbounds单管理：回导关联表时，按 Batch # 与库内关联表比对（纯函数）。
//   回导是整表替换：文件里有、库里没有 → 新增；都有但字段不同 → 修改；库里有、文件里没有 → 删除。
//   每行的来源（原始行、原始文件、制单批次）跟着 7 个业务列走，不跟着 Batch # 走：用户改号、删行后重新排号时，
//   行仍然挂在原来的原始行上。否则之后重新制单会给同一笔再分配一个 Batch #，删除原始表也带不走它或带走别的行。

const { usdFromInr } = require('./values');

const LINK_FIELDS = Object.freeze([
  'fileName', 'storeName', 'amazonSellerId', 'statementNumber', 'shipmentNumber', 'payableInr',
  'approvedBy', 'approvedOn', 'batchNo', 'fxRate', 'usd', 'sellerId', 'ref'
]);

const BUSINESS_FIELDS = Object.freeze([
  'storeName', 'amazonSellerId', 'statementNumber', 'shipmentNumber', 'payableInr', 'approvedBy', 'approvedOn'
]);
const NO_LINEAGE = Object.freeze({ rawRowId: null, rawFileId: null, runId: null });

function sameLinkRow(left, right) {
  return LINK_FIELDS.every((field) => left[field] === right[field]);
}

function businessKey(row) {
  return JSON.stringify(BUSINESS_FIELDS.map((field) => row[field]));
}

function lineageOf(row) {
  return { rawRowId: row.rawRowId ?? null, rawFileId: row.rawFileId ?? null, runId: row.runId ?? null };
}

// 文件里每一行该挂在哪条来源上。一条来源只给一行：
//   1. Batch # 与业务列都没变的行保持原样；
//   2. 业务列相同但 Batch # 变了的行（改号、删行后重新排号），沿用那条来源；
//   3. 同一个 Batch # 下改了业务列的行（如更正金额），原来源没被别的行带走时保留；
//   其余的行没有来源（手工新增）。
function resolveLineage(current, incoming) {
  const currentByBatch = new Map(current.map((row) => [row.batchNo, row]));
  const resolved = new Map();
  const claimed = new Set();
  const claim = (row, owner) => {
    resolved.set(row, lineageOf(owner));
    claimed.add(owner.id);
  };

  for (const row of incoming) {
    const existing = currentByBatch.get(row.batchNo);
    if (existing && businessKey(existing) === businessKey(row)) claim(row, existing);
  }

  const ownersByKey = new Map();
  for (const owner of current) {
    if (claimed.has(owner.id) || (owner.rawRowId ?? null) === null) continue;
    const key = businessKey(owner);
    if (!ownersByKey.has(key)) ownersByKey.set(key, []);
    ownersByKey.get(key).push(owner);
  }
  for (const row of incoming) {
    if (resolved.has(row)) continue;
    const owner = (ownersByKey.get(businessKey(row)) || []).shift();
    if (owner) claim(row, owner);
  }

  for (const row of incoming) {
    if (resolved.has(row)) continue;
    const existing = currentByBatch.get(row.batchNo);
    if (existing && !claimed.has(existing.id)) claim(row, existing);
    else resolved.set(row, NO_LINEAGE);
  }
  return resolved;
}

// current：库内关联表行（含 id 与来源）；incoming：parseLinkFile 的行。两边的取值都已规整。
//   added 与 modified[].after 带上解析出的来源（rawRowId、rawFileId、runId）。
function diffLinkRows(current, incoming) {
  const currentByBatch = new Map(current.map((row) => [row.batchNo, row]));
  const lineage = resolveLineage(current, incoming);
  const incomingBatches = new Set();
  const added = [];
  const modified = [];
  let unchanged = 0;
  let usdMismatch = 0;

  for (const row of incoming) {
    incomingBatches.add(row.batchNo);
    if (usdFromInr(row.payableInr, row.fxRate) !== row.usd) usdMismatch += 1;
    const existing = currentByBatch.get(row.batchNo);
    if (!existing) added.push({ ...row, ...lineage.get(row) });
    else if (sameLinkRow(existing, row)) unchanged += 1;
    else modified.push({ id: existing.id, before: existing, after: { ...row, ...lineage.get(row) } });
  }
  const removed = current.filter((row) => !incomingBatches.has(row.batchNo));

  return {
    added,
    modified,
    removed,
    unchanged,
    usdMismatch,
    summary: {
      currentRows: current.length,
      incomingRows: incoming.length,
      added: added.length,
      modified: modified.length,
      removed: removed.length,
      unchanged,
      usdMismatch
    }
  };
}

module.exports = {
  LINK_FIELDS,
  diffLinkRows
};
