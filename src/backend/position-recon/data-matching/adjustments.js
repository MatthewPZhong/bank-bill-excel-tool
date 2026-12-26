'use strict';

// 平盘对账数据匹配·回导调整的逐行校验（纯函数，spec §4.12）：按数据类型与 BizId 认行，BizId 为空或重复的平盘单靠行标识；任一行不合格整份不接受。
// 不同换汇渠道不能归在一起，这里只查文件里自己填的；与没有动到的行比，由套用的一方查（那时才知道哪些行挪走了）。
const { DATA_TYPES, KIND, KIND_LABELS, rowMark } = require('./definitions');

const ERROR_LIMIT = 200;
const MARK = /^平盘单#(\d+)$/;

// rows：[{ rowNumber, data, bizId, value, mark }]。lookup：
//   ordersBy(bizId) → 参与匹配的平盘单 [{ seq, ch }]   orderAt(seq) → { seq, ch, kind, bizId, sameAs } 或 null   kindOf(bizId) → 不参与的平盘单归在哪一类，没有这个 BizId 为 null
//   flowsBy(bizId) → [{ id, ch, kind, side }]          nameOf(ch) → 换汇渠道名
// isSameRun：这份文件是不是这次运行导出的；行标识只在同一次运行里认得准。
// 返回 { ok: true, adjustments: [{ rowNumber, type: 'order' | 'flow', ref, bizId, ch, value }] } 或 { ok: false, errorCount, errors: [{ row, message }] }。
function parseAdjustments(rows, { lookup, isSameRun }) {
  const errors = [];
  let errorCount = 0;
  const adjustments = [];
  const seen = new Map(); // 数据类型与行 → 文件里的行号
  const channelOf = new Map(); // 主对账ID → { ch, rowNumber }

  function findOrder({ bizId, mark }) {
    const name = `平盘单 BizId「${bizId}」`;
    const found = bizId ? lookup.ordersBy(bizId) : [];
    if (found.length === 1 && (!mark || !isSameRun)) return found[0];
    if (bizId && !found.length) { const kind = lookup.kindOf(bizId); return kind === null ? `${name}不在这次的平盘单里` : `${name}归在「${KIND_LABELS[kind]}」，不参与匹配，不能调整`; }
    if (!mark) return bizId ? `${name}有 ${found.length} 行，请填行标识（「平盘单不平」的第一列）` : 'BizId 与行标识都没有填，认不出是哪一行';
    if (!isSameRun) return 'BizId 为空或重复的平盘单只能靠行标识认行，须填在这次运行导出的待确认表里';
    const matched = MARK.exec(mark);
    const order = matched && lookup.orderAt(Number(matched[1]));
    if (!order) return `行标识「${mark}」认不出，请照「平盘单不平」的第一列填`;
    if (bizId && order.bizId !== bizId) return `行标识「${mark}」那一行的 BizId 是「${order.bizId}」，与填的「${bizId}」不同`;
    if (order.kind === KIND.REPEAT) return `行标识「${mark}」与「${rowMark(order.sameAs)}」的内容相同，请填后一个`;
    return order.kind === KIND.MATCHING ? order : `行标识「${mark}」归在「${KIND_LABELS[order.kind]}」，不参与匹配，不能调整`;
  }
  function findFlow({ bizId, value }) {
    if (!bizId) return '银行流水的 BizId 不能为空';
    const name = `银行流水 BizId「${bizId}」`;
    const found = lookup.flowsBy(bizId);
    if (!found.length) return `${name}不在这次的银行流水里`;
    if (found.length > 1) return `${name}有 ${found.length} 行，分不出是哪一行`;
    const [flow] = found;
    if (flow.kind !== KIND.MATCHING) return `${name}归在「${KIND_LABELS[flow.kind]}」，不参与匹配，不能调整`;
    return flow.side === '' && value ? `${name}的借贷方向认不出，不能归组` : { seq: flow.id, ch: flow.ch };
  }
  function check(row) {
    const type = row.data === DATA_TYPES.ORDER ? 'order' : row.data === DATA_TYPES.FLOW ? 'flow' : '';
    if (!type) return `数据类型「${row.data}」不认识，请填「${DATA_TYPES.ORDER}」或「${DATA_TYPES.FLOW}」`;
    if (row.value === '/') return '匹配主对账ID 不能是「/」；要取消匹配请留空';
    const found = type === 'order' ? findOrder(row) : findFlow(row);
    if (typeof found === 'string') return found;
    const key = `${type} ${found.seq}`;
    if (seen.has(key)) return `与第 ${seen.get(key)} 行是同一行数据，只能出现一次`;
    seen.set(key, row.rowNumber);
    if (row.value) {
      const used = channelOf.get(row.value);
      if (used && used.ch !== found.ch) return `主对账ID「${row.value}」在第 ${used.rowNumber} 行填给了换汇渠道「${lookup.nameOf(used.ch)}」，这一行是「${lookup.nameOf(found.ch)}」，不同渠道不能归在一起`;
      if (!used) channelOf.set(row.value, { ch: found.ch, rowNumber: row.rowNumber });
    }
    adjustments.push({ rowNumber: row.rowNumber, type, ref: found.seq, bizId: row.bizId, ch: found.ch, value: row.value });
    return '';
  }

  for (const row of rows) {
    const message = check(row);
    if (!message) continue;
    errorCount += 1;
    if (errors.length < ERROR_LIMIT) errors.push({ row: row.rowNumber, message });
  }
  return errorCount ? { ok: false, errorCount, errors } : { ok: true, adjustments };
}

module.exports = { ERROR_LIMIT, parseAdjustments };
