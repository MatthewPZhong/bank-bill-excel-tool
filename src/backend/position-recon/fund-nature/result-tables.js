'use strict';

// 平盘资金性质校验·结果文件的统计（🔴 资金口径，spec §4.3、§4.10）。运行、回导调整、结果确认之后各算一次。
// 已核对、不判定的流水不写进 results，只有运行时数出来的行数（meta.base）；其余各去向从 final_rows（叠加调整之后）数。
// 我的范围内每行只有一个去向，相加须等于对账单里这些渠道的行数；不等说明哪里算漏或算重了，不出结果。
const { OUTCOME } = require('./definitions');
const { DIRECTION, classifyType, transferDirection } = require('./fund-types');
const { MISSING, canFill, isPayer, allotFilled } = require('./transfers');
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
// 写一笔缺的买入方流水：{ orderNo, status, channelLabel, payLabel, currency, amount, rule, note }，见 transfers.js matchTransfers 的 missing。
function prepareMissing(db) {
  const insert = db.prepare('INSERT INTO missing_buyers (order_no, status, channel, pay_channel, currency, amount, refs, main_ids, rule, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  return ({ orderNo, status, channelLabel, payLabel, currency, amount, rule, note }) => insert.run(orderNo, status, channelLabel, payLabel, currency, amount, rule.references.join('/'), rule.mainIds.join('/'), JSON.stringify(rule), note);
}
// 回导调整之后重算缺的买入方流水。填好，是指最后是调拨入的换汇值（原来就是、人工定为保持原值的也算）；换汇值必有换汇渠道，回导时已经核对（adjustments.js）。
//   原来算到流水上的收款，人工认定不是的，重新算缺（spec I42）：流水改成了别的资金性质、标为由发起方回填，或待确认而保持原值、原值又没有填好；
//   几张单共用单号、人工填的是另一张缺着的单的换汇渠道的，也从这一张换到那一张；
//   填好了、没有算到收款上的（或原来算的几笔不成立了，空出来的），单号、渠道对得上，就抵掉一笔缺的，一行只抵一笔（spec I36）
function settleReceipts(db) {
  const dropReopened = (extra = '') => db.prepare(`DELETE FROM missing_buyers WHERE status = ?${extra}`).run(MISSING.REJECTED);
  dropReopened(); // 上一次调整留下的
  const isExpected = db.prepare('SELECT 1 FROM open_numbers WHERE no = ? AND dir = ? AND cur = ? LIMIT 1');
  const rows = db.prepare(`SELECT o.no AS reconId, o.channel AS channelKey, o.cur AS currency, o.amt AS amount, o.amt_fee AS amountWithFee, o.unit, a.biz_id AS bizId, a.outcome, a.new_type AS fundType,
    a.new_fx AS fxChannel, r.outcome AS auto FROM adjustments a JOIN open_flows o ON o.src = a.src AND o.seq = a.seq LEFT JOIN results r ON r.src = a.src AND r.seq = a.seq
    ORDER BY a.src, a.seq`).all().map((row) => {
    const { family, state } = classifyType(row.fundType);
    const isIn = transferDirection(family) === DIRECTION.CREDIT;
    const isFilled = [OUTCOME.CHANGED, KEPT].includes(row.outcome) && isIn && isFx(state);
    return { ...row, isFilled, currencyFits: Boolean(isExpected.get(row.reconId, DIRECTION.CREDIT, row.currency)), isDenied: row.outcome === KEPT ? row.auto === OUTCOME.PENDING && !isFilled : !(row.outcome === OUTCOME.CHANGED && isIn) };
  });
  const missing = () => db.prepare('SELECT id, amount, rule FROM missing_buyers ORDER BY id').all().map((row) => ({ ...row, rule: JSON.parse(row.rule) }));
  const lacking = missing();
  const receiptsOf = db.prepare('SELECT order_no AS orderNo, channel AS channelLabel, pay_channel AS payLabel, currency, amount, rule FROM receipts WHERE unit = ? ORDER BY n');
  const addMissing = prepareMissing(db);
  const free = rows.filter((row) => row.isFilled && !row.unit);
  const units = new Map();
  for (const row of rows) if (row.unit) units.set(row.unit, [...(units.get(row.unit) || []), row]);
  for (const [unit, adjusted] of units) {
    const receipts = receiptsOf.all(unit).map((row) => ({ ...row, rule: JSON.parse(row.rule) }));
    const isMoved = (row) => row.isFilled && !receipts.some(({ rule }) => isPayer(row, rule)) && lacking.some(({ rule }) => canFill(row, rule) && isPayer(row, rule));
    const gone = adjusted.filter((row) => row.isDenied || isMoved(row)).map((row) => row.bizId);
    if (!gone.length) continue;
    for (const receipt of receipts) addMissing({ ...receipt, status: MISSING.REJECTED, note: `原来算作这一笔的流水 ${gone.slice(0, 3).join('、')}${gone.length > 3 ? ` 等 ${gone.length} 行` : ''}，人工认定不是` });
    free.push(...adjusted.filter((row) => row.isFilled));
  }
  const needs = missing();
  const filled = allotFilled(needs, free);
  const update = db.prepare('UPDATE missing_buyers SET filled = ? WHERE id = ?');
  for (const need of needs) update.run(filled.has(need) ? 1 : 0, need.id);
  dropReopened(' AND filled = 1'); // 又有别的流水填好的，等于没有缺过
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

module.exports = { summarizeMissing, prepareMissing, settleReceipts, summarizeResults };
