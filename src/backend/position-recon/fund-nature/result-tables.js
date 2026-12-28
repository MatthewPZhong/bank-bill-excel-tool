'use strict';

// 平盘资金性质校验·结果文件的统计（🔴 资金口径，spec §4.3、§4.10）。运行、回导调整、结果确认之后各算一次。
// 已核对、不判定的流水不写进 results，只有运行时数出来的行数（meta.base）；其余各去向从 final_rows（叠加调整之后）数。
// 我的范围内每行只有一个去向，相加须等于对账单里这些渠道的行数；不等说明哪里算漏或算重了，不出结果。
const { OUTCOME } = require('./definitions');
const { DIRECTION, classifyType, transferDirection } = require('./fund-types');
const { MISSING, numbersOfRule, isPayer, namedOrders, allotKept, allotFilled } = require('./transfers');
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
//   几张单共用单号、人工填的是另一张单的换汇渠道的，也从这一张换到那一张，那张已经有收款的也一样。没有否掉的流水正好还是其中哪一笔的，那一笔照样算到了；
//   填好了、没有算到收款上的（或原来算的几笔不成立了，空出来的），单号、渠道对得上，就抵掉一笔缺的，一行只抵一笔（spec I36）
// 已合并的子账单（open_flows.grp 相同的）合成一行再算，金额是整笔的（open_bills），不管其中几行在 rows 里（spec I44）：有一行人工认定不是的，整笔就不是；
// 一共几行就填好了几行、填的换汇渠道也相同，才算填好；各行都改成普通调拨入的，同单独一行。其余当作没有动过：已经算到收款上的，和有行在待确认里的（isWaiting），才可能正好还是哪一笔。
function mergeBill(rows, { size, amount, amountWithFee }, isWaiting) {
  const denied = rows.filter((row) => row.isDenied);
  const isAll = (test) => rows.length === size && rows.every(test);
  const isFilled = isAll((row) => row.isFilled && row.fxChannel === rows[0].fxChannel);
  return { ...rows[0], amount, amountWithFee, bizIds: (denied.length ? denied : rows).flatMap((row) => row.bizIds || []), isFilled, isDenied: denied.length > 0,
    isPlainIn: !denied.length && !isFilled && (rows[0].unit > 0 || isWaiting || isAll((row) => row.isPlainIn)) };
}
// 单号是哪几张单在这个方向上的：[{ orderNo, fx, shared }]，见 transfers.js namedOrders；currency 是流水的币种，合用一行（shared）的只算同币种的。
const prepareLinks = (db) => { const links = db.prepare('SELECT n.order_no AS orderNo, s.fx, MAX(n.shared AND n.cur = ?) AS shared FROM open_numbers n JOIN order_sides s ON s.order_no = n.order_no WHERE n.no = ? AND n.dir = ? GROUP BY n.order_no ORDER BY n.order_no'); return (no, direction, currency) => links.all(currency, no, direction); };
function settleReceipts(db) {
  const billOf = db.prepare('SELECT size, amt AS amount, amt_fee AS amountWithFee FROM open_bills WHERE grp = ?');
  const waiting = new Set(); // 动过的合并账单里，自动结果有行待确认的
  const mergeBills = (list) => [...Map.groupBy(list, (row) => row.grp || row).values()].map((group) => (group[0].grp ? mergeBill(group, billOf.get(group[0].grp), waiting.has(group[0].grp)) : group[0]));
  db.prepare('DELETE FROM missing_buyers WHERE status = ?').run(MISSING.REJECTED); // 上一次调整留下的
  db.exec('DELETE FROM moved_claims');
  const isExpected = db.prepare('SELECT 1 FROM open_numbers WHERE no = ? AND dir = ? AND cur = ? LIMIT 1');
  const columns = 'o.no AS reconId, o.channel AS channelKey, o.cur AS currency, o.amt AS amount, o.amt_fee AS amountWithFee, o.unit, o.dir, o.grp';
  const adjusted = db.prepare(`SELECT ${columns}, a.biz_id AS bizId, a.outcome, a.new_type AS fundType, a.new_fx AS fxChannel, r.outcome AS auto
    FROM adjustments a JOIN open_flows o ON o.src = a.src AND o.seq = a.seq LEFT JOIN results r ON r.src = a.src AND r.seq = a.seq ORDER BY o.unit, a.src, a.seq`).all().map((row) => {
    const { family, state } = classifyType(row.fundType);
    const isIn = transferDirection(family) === DIRECTION.CREDIT;
    const isFilled = [OUTCOME.CHANGED, KEPT].includes(row.outcome) && isIn && isFx(state);
    const isDenied = row.outcome === KEPT ? row.auto === OUTCOME.PENDING && !isFilled : !(row.outcome === OUTCOME.CHANGED && isIn);
    return { ...row, bizIds: [row.bizId], isFilled, isDenied, isPlainIn: isIn && !isFilled && !isDenied, currencyFits: Boolean(isExpected.get(row.reconId, DIRECTION.CREDIT, row.currency)) };
  });
  const bills = new Set(adjusted.filter((row) => row.grp).map((row) => row.grp)); // 动过一行的合并账单
  if (bills.size) {
    for (const { grp } of db.prepare('SELECT o.grp FROM open_flows o JOIN results r ON r.src = o.src AND r.seq = o.seq WHERE o.grp > 0 AND r.outcome = ?').iterate(OUTCOME.PENDING)) if (bills.has(grp)) waiting.add(grp);
  }
  const rows = mergeBills(adjusted);
  // 填的换汇渠道是哪几张单的（见 allotFilled 的 named、isPooled）。单号、币种、换汇渠道都相同的行一起查。
  const linksOf = prepareLinks(db);
  for (const group of Map.groupBy(rows.filter((row) => row.isFilled), (row) => JSON.stringify([row.reconId, row.currency, row.fxChannel])).values()) {
    const links = namedOrders(linksOf(group[0].reconId, DIRECTION.CREDIT, group[0].currency), group[0].fxChannel);
    const found = { named: links.map(({ orderNo }) => orderNo), isPooled: links.some(({ shared }) => shared) };
    for (const row of group) Object.assign(row, found);
  }
  const withRule = (row) => ({ ...row, rule: JSON.parse(row.rule) });
  const needs = db.prepare('SELECT id, order_no AS orderNo, amount, rule FROM missing_buyers ORDER BY id').all().map(withRule);
  const receipts = 'SELECT unit, order_no AS orderNo, channel AS channelLabel, pay_channel AS payLabel, currency, amount, rule FROM receipts';
  const receiptsOf = db.prepare(`${receipts} WHERE unit = ? ORDER BY n`);
  const units = new Map(); // 动过的各组 → { receipts, changed: 其中动过的流水 }
  for (const row of rows) {
    if (row.unit && !units.has(row.unit)) units.set(row.unit, { receipts: receiptsOf.all(row.unit).map(withRule), changed: [] });
    if (row.unit) units.get(row.unit).changed.push(row);
  }
  const free = rows.filter((row) => row.isFilled && !row.unit);
  // 没有否掉、可能正好还是其中哪一笔的：没动过的，有同一组的其余各行，和还在待确认里、没有算到收款上的（样样相同的一行在待确认里就不算缺，spec §4.4）；
  // 还有人工改成普通调拨入的。填好的另算（free）；单号与它们相同的也取出来：同一个 Reference 的几行，合起来才看得出是不是重复到账（spec I33）。
  const numbers = new Set([...[...units.values()].flatMap((item) => item.receipts.flatMap(({ rule }) => numbersOfRule(rule))), ...free.map((row) => row.reconId)]);
  const kept = rows.filter((row) => row.isPlainIn && row.dir === DIRECTION.CREDIT && numbers.has(row.reconId));
  if (numbers.size) {
    const others = [];
    for (const row of db.prepare(`SELECT ${columns} FROM open_flows o WHERE (o.unit > 0 OR o.dir = ?) AND NOT EXISTS (SELECT 1 FROM adjustments a WHERE a.src = o.src AND a.seq = o.seq)
      AND (o.unit > 0 OR EXISTS (SELECT 1 FROM results r WHERE r.src = o.src AND r.seq = o.seq AND r.outcome = ?)) ORDER BY o.src, o.seq`).iterate(DIRECTION.CREDIT, OUTCOME.PENDING)) {
      if (numbers.has(row.reconId) && (!row.unit || units.has(row.unit)) && !bills.has(row.grp)) others.push(row);
    }
    for (const row of mergeBills(others)) kept.push(row);
  }
  const wanting = [...needs, ...receiptsOf.all(0).map(withRule)]; // 后面这些不问缺不缺（付款不在、轧差合并，或别人发起的），还没有收款
  const moved = new Set(); // 换到别的单上的流水：那张已经有收款的，这一行是多出来的，照样不是原来那一张的
  const chosen = new Map(); // 几张单都对得上、人工填的换汇渠道只是其中几张的流水 → 那几张
  const opened = []; // 不再算到了的收款
  const selectClaims = db.prepare('SELECT order_no AS orderNo FROM claims WHERE biz_id = ? AND dir = ?');
  const claimsOf = (row) => [...new Set(row.bizIds.flatMap((bizId) => selectClaims.all(bizId, DIRECTION.CREDIT).map(({ orderNo }) => orderNo)))];
  for (const { receipts: own, changed } of units.values()) {
    if (!own.length) continue; // 单号与我的单都不相同的：没有要查的收款，归属也照原来的
    // 用 Reference 对上的，这几行是登记的那几张单一起的，填的是其中哪一张的都不算换了单，归属也照旧；其中有的与我的单没有关系，不在 own 里，所以看登记的归属。
    const isTogether = own.some(({ rule }) => rule.byReference);
    const isMoved = (row) => row.isFilled && row.named.length > 0 && !own.some(({ rule }) => isPayer(row, rule)) && !(isTogether && claimsOf(row).some((orderNo) => row.named.includes(orderNo)));
    const gone = changed.filter((row) => row.isDenied || isMoved(row));
    // 其余的只够算一张单的，登记了几张，就是这几张各自都对得上：只留填的那几张。
    if (!isTogether) for (const row of changed) {
      if (!row.isFilled || !row.named.length || gone.includes(row)) continue;
      const claimed = claimsOf(row);
      const kept = claimed.filter((orderNo) => row.named.includes(orderNo));
      if (kept.length < claimed.length) chosen.set(row, kept);
    }
    if (!gone.length) continue;
    const goneIds = gone.flatMap((row) => row.bizIds);
    const note = `原来算作这一笔的流水 ${goneIds.slice(0, 3).join('、')}${goneIds.length > 3 ? ` 等 ${goneIds.length} 行` : ''}，人工认定不是`;
    // 原来那一行不算它的了，那一行所在的渠道（seen）也不再是认重复到账的依据（spec §4.9）。
    for (const receipt of own) opened.push({ ...receipt, rule: { ...receipt.rule, seen: undefined }, note });
    for (const row of changed) if (row.isFilled) free.push(row);
    for (const row of gone) if (!row.isDenied) moved.add(row);
  }
  const stillHere = allotKept(opened, [...free.filter((row) => row.unit), ...kept]);
  const lacking = [...wanting, ...opened.filter((receipt) => !stillHere.has(receipt))];
  const staying = new Set(stillHere.values());
  const spare = free.filter((row) => !staying.has(row));
  // 照样算到了的收款，单号与填好的哪一行相同的，连同算作它的流水（flows，已合并的取整笔的金额）：那一行可能是重复到账（见 allotFilled）。
  const arrived = [...stillHere].map(([receipt, row]) => ({ ...receipt, flows: [row] }));
  if (lacking.length && spare.length) {
    const spareNumbers = new Set(spare.map((row) => row.reconId));
    const closed = new Set(opened.map(({ unit }) => unit));
    const selectFlows = db.prepare('SELECT amt AS amount, amt_fee AS amountWithFee FROM unit_flows WHERE unit = ? ORDER BY n');
    const flowsOf = new Map();
    for (const row of db.prepare(`${receipts} WHERE unit > 0 ORDER BY unit, n`).iterate()) {
      const receipt = closed.has(row.unit) ? null : withRule(row);
      if (!receipt || !numbersOfRule(receipt.rule).some((no) => spareNumbers.has(no))) continue;
      if (!flowsOf.has(row.unit)) flowsOf.set(row.unit, selectFlows.all(row.unit));
      arrived.push({ ...receipt, flows: flowsOf.get(row.unit) });
    }
  }
  const filled = allotFilled(lacking, spare, arrived, kept.filter((row) => !row.unit && !staying.has(row)).map((row) => ({ ...row, named: [] })));
  const update = db.prepare('UPDATE missing_buyers SET filled = ? WHERE id = ?');
  for (const need of needs) update.run(filled.has(need) ? 1 : 0, need.id);
  // 又有别的流水填好的，等于没有缺过；付款不在、轧差合并、别人发起的不问缺不缺。
  const addMissing = prepareMissing(db);
  for (const receipt of lacking.slice(wanting.length)) if (receipt.rule.asked && !filled.has(receipt)) addMissing({ ...receipt, status: MISSING.REJECTED });
  // 换到了哪张单：抵掉了哪几笔就是哪几张；一笔都没抵上的（那几张另有收款了），填的换汇渠道是哪几张的就是哪几张。没有换、只是从几张里认定了哪几张的，也登记。
  // 多对1 几张单合用一行的，填的是其中另一张的、金额却正好是原来那一张的，抵的还是原来那一张：等于没有换。
  const insertMoved = db.prepare('INSERT OR IGNORE INTO moved_claims (biz_id, order_no) VALUES (?, ?)');
  const takenBy = new Map();
  for (const [need, row] of filled) if (moved.has(row)) takenBy.set(row, [...(takenBy.get(row) || []), need.orderNo]);
  for (const row of moved) {
    const taken = takenBy.get(row);
    if (!taken || taken.some((orderNo) => !units.get(row.unit).receipts.some((receipt) => receipt.orderNo === orderNo))) chosen.set(row, taken || row.named);
  }
  for (const [row, orderNos] of chosen) for (const orderNo of orderNos) for (const bizId of row.bizIds) insertMoved.run(bizId, orderNo);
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

module.exports = { summarizeMissing, prepareMissing, prepareLinks, settleReceipts, summarizeResults };
