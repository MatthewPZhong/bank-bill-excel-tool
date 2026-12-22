'use strict';

// 平盘订单销账处理·人工调整（纯函数，🔴 资金口径；spec D15、I10、I11）。
// 待确认表「调整销账订单」sheet 的每一行按「业务主键」认行：
//   销账类型、关联ID 都填  → 该行按所填值销账（原本命中的覆盖，原本未命中的新增）
//   两项都空              → 取消该行销账
//   只填一项、业务主键为空 / 重复 / 不是本次运行的参与行、销账类型不是该订单类型可用的 → 整份调整不接受，列出原因
// 其余列不读取：销账表除这两列外始终取原表的值。
const { W, HIT, WRITEOFF_TYPE_OPTIONS } = require('./definitions');
const { textOf } = require('./cells');

const ERROR_LIMIT = 200;

// rows：[{ rowNumber, cells }]（cells 为存放格式的 24 列，空行已剔除）；participants：Map(业务主键 → seq)。
// 返回 { ok: true, adjustments: [{ seq, bizKey, action: 'set' | 'cancel', writeoffType, linkId }] } 或 { ok: false, errorCount, errors }。
function parseAdjustments(rows, participants) {
  const errors = [];
  let errorCount = 0;
  const addError = (rowNumber, message) => { errorCount += 1; if (errors.length < ERROR_LIMIT) errors.push({ row: rowNumber, message }); };
  const seen = new Map();
  const adjustments = [];
  for (const { rowNumber, cells } of rows) {
    const bizKey = textOf(cells[W.bizKey]);
    const writeoffType = textOf(cells[W.writeoffType]);
    const linkId = textOf(cells[W.linkId]);
    if (!bizKey) { addError(rowNumber, '业务主键不能为空'); continue; }
    if (seen.has(bizKey)) { addError(rowNumber, `业务主键「${bizKey}」与第 ${seen.get(bizKey)} 行重复`); continue; }
    seen.set(bizKey, rowNumber);
    if (!participants.has(bizKey)) {
      addError(rowNumber, `业务主键「${bizKey}」不在本次运行的待销账数据中（须属于所选渠道且处理结果为未处理）`);
      continue;
    }
    if (Boolean(writeoffType) !== Boolean(linkId)) {
      addError(rowNumber, `业务主键「${bizKey}」：销账类型与关联ID 须同时填写，或同时留空表示取消销账`);
      continue;
    }
    adjustments.push({ seq: participants.get(bizKey), bizKey, action: writeoffType ? 'set' : 'cancel', writeoffType, linkId, rowNumber });
  }
  if (errorCount) return { ok: false, errorCount, errors };
  return { ok: true, adjustments };
}

// 调整填的销账类型须是这一行的订单类型可用的（与配置页同一份清单，spec D12）；其他订单类型的行可用任一已知类型。
// 订单类型取原表里的（orderTypeOf(seq)），不看调整页里可改的那一列。返回 [{ row, message }]。
function checkWriteoffTypes(adjustments, orderTypeOf) {
  const known = [...new Set(Object.values(WRITEOFF_TYPE_OPTIONS).flat())];
  const errors = [];
  for (const item of adjustments) {
    if (item.action !== 'set') continue;
    const orderType = orderTypeOf(item.seq);
    const own = Object.hasOwn(WRITEOFF_TYPE_OPTIONS, orderType);
    const allowed = own ? WRITEOFF_TYPE_OPTIONS[orderType] : known;
    if (!allowed.includes(item.writeoffType)) {
      errors.push({ row: item.rowNumber ?? null, message: `业务主键「${item.bizKey}」：销账类型「${item.writeoffType}」不是${own
        ? `「${orderType}」` : ''}可用的销账类型（可用：${allowed.join('、')}）` });
    }
  }
  return errors;
}

// outcomes：Map(seq → { hit, pairNo, partnerSeq, writeoffType, linkId })（pairRows 的结果）。
// 返回 Map(seq → { hit, pairNo, writeoffType, linkId, adjusted })，只含最终销账的行。
// 命中类型：原本命中的行即使被改了销账类型或关联ID 也保留原命中类型；原本未命中、由调整新增的为 manual。
function applyAdjustments(outcomes, adjustments) {
  const final = new Map();
  for (const [seq, outcome] of outcomes) {
    final.set(seq, { hit: outcome.hit, pairNo: outcome.pairNo, writeoffType: outcome.writeoffType, linkId: outcome.linkId, adjusted: false });
  }
  for (const item of adjustments) {
    if (item.action === 'cancel') { final.delete(item.seq); continue; }
    const auto = outcomes.get(item.seq);
    // adjusted：结果确实被调整改了（新增、改了销账类型或关联ID）；原样粘回的不算。
    final.set(item.seq, { hit: auto ? auto.hit : HIT.MANUAL, pairNo: auto ? auto.pairNo : null, writeoffType: item.writeoffType, linkId: item.linkId,
      adjusted: !auto || auto.writeoffType !== item.writeoffType || auto.linkId !== item.linkId });
  }
  return final;
}

// 调整摘要（给确认框显示）：新增、改值、取消各多少行；有多少行所在的一对只动了其中一行（另一行仍按原结果销账，提醒核对）。
// “动了”按结果算：调整页里原样粘回、销账类型与关联ID 都没变的行不算动过，所以整对粘回只改一行同样会提醒。
function summarizeAdjustments(outcomes, adjustments) {
  const effective = new Map();
  let added = 0; let changed = 0; let cancelled = 0; let unchanged = 0; let halfPairs = 0;
  for (const item of adjustments) {
    const auto = outcomes.get(item.seq);
    let kind = 'unchanged';
    if (item.action === 'cancel') kind = auto ? 'cancelled' : 'unchanged';
    else if (!auto) kind = 'added';
    else if (auto.writeoffType !== item.writeoffType || auto.linkId !== item.linkId) kind = 'changed';
    if (kind === 'added') added += 1; else if (kind === 'changed') changed += 1; else if (kind === 'cancelled') cancelled += 1; else unchanged += 1;
    if (kind !== 'unchanged') effective.set(item.seq, kind);
  }
  for (const seq of effective.keys()) {
    const auto = outcomes.get(seq);
    if (auto && !effective.has(auto.partnerSeq)) halfPairs += 1;
  }
  return { rows: adjustments.length, added, changed, cancelled, unchanged, halfPairs };
}

module.exports = { parseAdjustments, checkWriteoffTypes, applyAdjustments, summarizeAdjustments };
