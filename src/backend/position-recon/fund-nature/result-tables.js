'use strict';

// 平盘资金性质校验·结果文件的统计（🔴 资金口径，spec §4.3、§4.10）。运行、回导调整、结果确认之后各算一次。
// 已核对、不判定的流水不写进 results，只有运行时数出来的行数（meta.base）；其余各去向从 final_rows（叠加调整之后）数。
// 我的范围内每行只有一个去向，相加须等于对账单里这些渠道的行数；不等说明哪里算漏或算重了，不出结果。
const { OUTCOME } = require('./definitions');
const { classifyType } = require('./fund-types');
const { MISSING, allotFilled } = require('./transfers');
const { REASON_LABELS, isFx } = require('./decide');
const { KEPT } = require('./adjustments');
const { sumAmounts } = require('./values');
const { readMeta } = require('../files');

const inconsistent = (message) => Object.assign(new Error(message), { code: 'POSITION_RECON_DATA_FILE_INVALID' });
const COUNTED = Object.freeze([OUTCOME.VERIFIED, OUTCOME.CHANGED, OUTCOME.INITIATOR, OUTCOME.PENDING, OUTCOME.MISSED, OUTCOME.NONE, KEPT]);

// 缺买入方流水的笔数，与按收款渠道、情况、币种的分组：{ count, groups: [{ channel, status, currency, count, amount }] }。
function summarizeMissing(db) {
  const groups = new Map();
  let count = 0;
  for (const row of db.prepare('SELECT channel, status, currency, amount FROM missing_buyers WHERE filled = 0 ORDER BY id').iterate()) {
    count += 1;
    const key = JSON.stringify([row.channel, row.status, row.currency]);
    const group = groups.get(key) || { channel: row.channel, status: row.status, currency: row.currency, count: 0, amount: '0' };
    groups.set(key, { ...group, count: group.count + 1, amount: sumAmounts([group.amount, row.amount]) });
  }
  const order = Object.values(MISSING);
  return { count, groups: [...groups.values()].sort((left, right) => left.channel.localeCompare(right.channel, 'zh-Hans-CN') || order.indexOf(left.status) - order.indexOf(right.status)
    || left.currency.localeCompare(right.currency)) };
}
// 回导调整之后：收款渠道里单号对得上的流水，人工填成了调拨换汇（或原来就填好、定为保持原值），就抵掉一笔缺的买入方流水。一行只抵一笔（spec I36）。
function markFilled(db) {
  const rows = db.prepare(`SELECT o.no AS reconId, o.channel AS channelKey, o.amt AS amount, o.amt_fee AS amountWithFee, a.new_type AS fundType FROM adjustments a
    JOIN open_flows o ON o.src = a.src AND o.seq = a.seq WHERE o.counted = 0 AND a.new_fx <> '' AND a.outcome IN (?, ?) ORDER BY a.src, a.seq`).all(OUTCOME.CHANGED, KEPT)
    .filter(({ fundType }) => { const { family, state } = classifyType(fundType); return Boolean(family) && family.key === 'transfer-in' && isFx(state); });
  const needs = db.prepare('SELECT id, amount, rule FROM missing_buyers ORDER BY id').all().map((row) => ({ ...row, rule: JSON.parse(row.rule) }));
  const filled = allotFilled(needs, rows);
  const update = db.prepare('UPDATE missing_buyers SET filled = ? WHERE id = ?');
  for (const need of needs) update.run(filled.has(need) ? 1 : 0, need.id);
}

// meta.base：{ total, verified, none, … }（verified、none：不在 results 里的行数；其余是运行时就定下来的说明，原样带出）。
// meta.touched：{ verified, none }，人工调整动到的、原本不在 results 里的行数；没有调整时没有这一项。
// 返回 { total, counts, outside, reasons, missing, adjusted, …base 里的其余各项 }：counts 是我的范围内各去向的行数，outside 是范围外由我回填的。
function summarizeResults(db) {
  const meta = readMeta(db);
  const { total, verified, none, ...fixed } = JSON.parse(meta.base);
  const touched = { verified: 0, none: 0, ...JSON.parse(meta.touched || '{}') };
  const counts = Object.fromEntries(COUNTED.map((outcome) => [outcome, 0]));
  const outside = { ...counts };
  for (const row of db.prepare('SELECT scope, outcome, COUNT(*) AS n FROM final_rows GROUP BY scope, outcome').all()) {
    const target = row.scope === 0 ? counts : outside;
    if (!Object.hasOwn(target, row.outcome)) throw inconsistent('结果文件里有不认识的去向');
    target[row.outcome] += row.n;
  }
  counts[OUTCOME.VERIFIED] += verified - touched.verified;
  counts[OUTCOME.NONE] += none - touched.none;
  const sum = Object.values(counts).reduce((left, right) => left + right, 0);
  if (sum !== total) throw inconsistent(`各去向的行数合计 ${sum}，与我的渠道在对账单里的行数 ${total} 不符`);
  const reasons = new Map(db.prepare('SELECT reason, COUNT(*) AS n FROM final_rows WHERE outcome = ? GROUP BY reason').all(OUTCOME.PENDING).map((row) => [row.reason, row.n]));
  return { ...fixed, total, counts, outside, reasons: Object.keys(REASON_LABELS).filter((reason) => reasons.has(reason)).map((reason) => ({ reason, count: reasons.get(reason) })),
    missing: summarizeMissing(db), adjusted: db.prepare('SELECT COUNT(*) AS n FROM adjustments').get().n };
}

module.exports = { summarizeMissing, markFilled, summarizeResults };
