'use strict';

// Amazon Inbounds单管理：回导关联表时，按 Batch # 与库内关联表比对（纯函数）。
//   回导是整表替换：文件里有、库里没有 → 新增；都有但字段不同 → 修改；库里有、文件里没有 → 删除。
//   每行的来源（原始行、原始文件、制单批次）跟着 7 个业务列走，不跟着 Batch # 走：用户改号、删行后重新排号时，
//   行仍然挂在原来的原始行上。否则之后重新制单会给同一笔再分配一个 Batch #，删除原始表也带不走它或带走别的行。
//   来源只在能唯一确定时才沿用；有多个候选时不按行序挑一个，而是整份拒绝，让用户先把这些行分开处理。

const { usdFromInr } = require('./values');

const LINK_FIELDS = Object.freeze([
  'fileName', 'storeName', 'amazonSellerId', 'statementNumber', 'shipmentNumber', 'payableInr',
  'approvedBy', 'approvedOn', 'batchNo', 'fxRate', 'usd', 'sellerId', 'ref'
]);

const BUSINESS_FIELDS = Object.freeze([
  'storeName', 'amazonSellerId', 'statementNumber', 'shipmentNumber', 'payableInr', 'approvedBy', 'approvedOn'
]);
const NO_LINEAGE = Object.freeze({ rawRowId: null, rawFileId: null, runId: null });
const CONFLICT_KIND = Object.freeze({ RENUMBERED: 'renumbered', DETACHED: 'detached' });

function sameLinkRow(left, right) {
  return LINK_FIELDS.every((field) => left[field] === right[field]);
}

function businessKey(row) {
  return JSON.stringify(BUSINESS_FIELDS.map((field) => row[field]));
}

function lineageOf(row) {
  return { rawRowId: row.rawRowId ?? null, rawFileId: row.rawFileId ?? null, runId: row.runId ?? null };
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (groups.has(key)) groups.get(key).push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

// 已不在关联表里的原始行（它的关联表行被之前的回导删掉或换走了）可以按两种业务列认回来：
//   原始表里的写法，以及它离开关联表时那一行的写法（期间可能在关联表里更正过金额）。
function detachedSources(detachedRawRows) {
  return detachedRawRows.map((item) => {
    const keys = new Set([businessKey(item)]);
    if (item.lastSnapshot) keys.add(businessKey(item.lastSnapshot));
    return {
      keys,
      lineage: {
        rawRowId: item.rawRowId,
        rawFileId: item.rawFileId,
        runId: item.lastSnapshot ? item.lastSnapshot.runId ?? null : null
      }
    };
  });
}

// 文件里每一行该挂在哪条来源上。一条来源只给一行，先按内容认，最后才按 Batch # 兜底：
//   1. Batch # 与业务列都没变的行保持原样；
//   2. 业务列相同但 Batch # 变了的行（改号、删行后重新排号），在一对一时沿用那条来源；
//   3. 还没有来源的行，与已不在关联表里的原始行一对一对上时挂回去（把之前删掉的行恢复回来）；
//   4. 同一个 Batch # 下改了业务列的行（如更正金额），原来源没被别的行带走时保留。
//   其余的行没有来源（手工新增）。第 2、3 步遇到多个候选时记为冲突。
//   第 3 步必须在第 4 步之前：Batch # 会被复用（删掉末尾的行之后再制单），恢复回来的旧行可能正好占着
//   另一笔现在用的号，按号兜底会把那一笔的来源错给它。
function resolveLineage(current, incoming, detachedRawRows) {
  const currentByBatch = new Map(current.map((row) => [row.batchNo, row]));
  const resolved = new Map();
  const claimed = new Set();
  const conflicts = [];
  const blocked = new Set();
  const claim = (row, owner) => {
    resolved.set(row, lineageOf(owner));
    claimed.add(owner.id);
  };
  const open = () => incoming.filter((row) => !resolved.has(row) && !blocked.has(row));
  const conflict = (kind, rows, sourceBatchNos = []) => {
    rows.forEach((row) => blocked.add(row));
    conflicts.push({ kind, batchNos: rows.map((row) => row.batchNo), sourceBatchNos });
  };

  for (const row of incoming) {
    const existing = currentByBatch.get(row.batchNo);
    if (existing && businessKey(existing) === businessKey(row)) claim(row, existing);
  }

  const ownersByKey = groupBy(
    current.filter((owner) => !claimed.has(owner.id) && (owner.rawRowId ?? null) !== null),
    businessKey
  );
  for (const [key, rows] of groupBy(open(), businessKey)) {
    const owners = ownersByKey.get(key);
    if (!owners) continue;
    if (rows.length === 1 && owners.length === 1) claim(rows[0], owners[0]);
    else conflict(CONFLICT_KIND.RENUMBERED, rows, owners.map((owner) => owner.batchNo));
  }

  const sources = detachedSources(detachedRawRows);
  if (sources.length) {
    const rowsByKey = groupBy(open(), businessKey);
    const candidates = new Map();
    for (const source of sources) {
      for (const key of source.keys) {
        for (const row of rowsByKey.get(key) || []) {
          if (!candidates.has(row)) candidates.set(row, new Set());
          candidates.get(row).add(source);
        }
      }
    }
    const rowsBySource = new Map();
    for (const [row, rowSources] of candidates) {
      for (const source of rowSources) {
        if (!rowsBySource.has(source)) rowsBySource.set(source, []);
        rowsBySource.get(source).push(row);
      }
    }
    const reported = new Set();
    for (const [row, rowSources] of candidates) {
      const [source] = rowSources;
      const rivals = rowsBySource.get(source);
      if (rowSources.size === 1 && rivals.length === 1) {
        resolved.set(row, { ...source.lineage });
        continue;
      }
      if (reported.has(row)) continue;
      // 同一条原始行对着多行，或一行对着多条原始行：把牵连到的行一起报出来。
      const involved = new Set([row]);
      for (const item of rowSources) (rowsBySource.get(item) || []).forEach((rival) => involved.add(rival));
      involved.forEach((item) => reported.add(item));
      conflict(CONFLICT_KIND.DETACHED, [...involved]);
    }
  }

  for (const row of open()) {
    const existing = currentByBatch.get(row.batchNo);
    if (existing && !claimed.has(existing.id) && (existing.rawRowId ?? null) !== null) claim(row, existing);
  }

  for (const row of incoming) {
    if (!resolved.has(row)) resolved.set(row, NO_LINEAGE);
  }
  return { lineage: resolved, conflicts };
}

function conflictLine({ kind, batchNos, sourceBatchNos }) {
  const rows = `Batch # ${batchNos.join('、')}`;
  if (kind === CONFLICT_KIND.RENUMBERED) {
    return `${rows} 的 7 个业务列与现有关联表的 Batch # ${sourceBatchNos.join('、')} 相同，而 Batch # 都改过，无法确定各自对应哪一行`;
  }
  return `${rows} 的 7 个业务列与之前从关联表删掉的行相同，无法确定各自对应哪一行原始数据`;
}

// current：库内关联表行（含 id 与来源）；incoming：parseLinkFile 的行；detachedRawRows：已制单、但关联表里已没有对应行的
//   原始行（含 7 个业务列与离开关联表时的快照 lastSnapshot）。各处的取值都已规整。
//   added 与 modified[].after 带上解析出的来源（rawRowId、rawFileId、runId）。conflicts 不为空时不能导入。
function diffLinkRows(current, incoming, detachedRawRows = []) {
  const currentByBatch = new Map(current.map((row) => [row.batchNo, row]));
  const { lineage, conflicts } = resolveLineage(current, incoming, detachedRawRows);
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
    conflicts,
    conflictLines: conflicts.map(conflictLine),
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
