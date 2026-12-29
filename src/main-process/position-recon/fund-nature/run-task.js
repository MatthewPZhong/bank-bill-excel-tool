'use strict';

// 平盘资金性质校验·运行（在后台线程运行；判定口径见 backend/position-recon/fund-nature/ 各规则文件，spec §4）。
// 对账单可以有上千万行，内存里不放整表，中间结果放 staging 里的中间库，用完即删：
//   1 调拨单按订单号归并，挂上账单修复表的行。同时写出调拨平盘对账单
//   2 对账单扫一遍，取出单号对得上调拨单的流水；共用这些单号的几张单分到同一批，逐批找流水（transfers.js）。缺买入方流水、又没有选择跳过时到此结束
//   3 网关、中台出金：流水的三个单号排好序后与订单关联，记下每行对上哪些单、每张单对上几行、结论是否一致
//   4 我的渠道按行号扫一遍，逐行定去向（decide.js）；已核对、不判定的只计数，其余写进 results
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { B, INPUT_KINDS, INPUT_LABELS, OUTCOME } = require('../../../backend/position-recon/fund-nature/definitions');
const { SOURCE, DIRECTION, classifyType, transferDirection } = require('../../../backend/position-recon/fund-nature/fund-types');
const { OWNER, OWNER_LABELS, buildChannelIndex } = require('../../../backend/position-recon/fund-nature/channels');
const { repairColumns, buildOrder, numberSizes, orderNote, matchTransfers } = require('../../../backend/position-recon/fund-nature/transfers');
const { judgeOrder, combineOrders } = require('../../../backend/position-recon/fund-nature/orders');
const { buildAccountIndex, judgeAccounts } = require('../../../backend/position-recon/fund-nature/accounts');
const { normalizeConfig, compileConfig } = require('../../../backend/position-recon/fund-nature/config');
const { isFx, decideFlow } = require('../../../backend/position-recon/fund-nature/decide');
const { currencyKey } = require('../../../backend/position-recon/fund-nature/values');
const { FORMAT, RULESET, LOST_BUYER, assertInput, DDL } = require('../../../backend/position-recon/fund-nature/files');
const { summarizeMissing, prepareMissing, summarizeResults } = require('../../../backend/position-recon/fund-nature/result-tables');
const { textOf } = require('../../../backend/position-recon/cells');
const { sumBills } = require('../../../backend/position-recon/merged-bills');
const { locateSeq, lostInput, isPresent, invalidFile, attach, attachScratch, createFile, lostBatch, openReadonly, readMeta, writeMeta, assertMeta, fsyncFile } = require('../../../backend/position-recon/files');
const { groupRows, follow, readDictionaries } = require('./scan');

const ORDER_KINDS = Object.freeze([INPUT_KINDS.INBOUND, INPUT_KINDS.OUTBOUND, INPUT_KINDS.PAYOUT]);
// 一个单号被（订单数 × 流水数）这么多对共用，或者单是一边就有这么多行时，多半是“-”之类的占位值：逐对核对没有意义，也跑不完、放不进内存。
// 调拨单的 1对多 按拆成几笔算：每一笔都要拿这些流水比一遍，各留一份候选。
const MAX_SHARED_PAIRS = 5000000;
// 几个单号由同一些调拨单连成一批的，一次全放进内存，合起来不能超过这么多对：后台线程的内存（task-lane.js 的 WORKER_HEAP_MB）放得下这么多。
const MAX_BATCH_PAIRS = 10000000;
const MAX_SHARED_ROWS = 20000;
const SAMPLE_LIMIT = 20;

const SCRATCH_DDL = `CREATE TABLE scratch.repairs (order_no TEXT NOT NULL, seq INTEGER NOT NULL, dir INTEGER NOT NULL, reference TEXT NOT NULL, done INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (order_no, seq)) WITHOUT ROWID;
  CREATE TABLE scratch.orders (id INTEGER PRIMARY KEY, order_no TEXT NOT NULL, data TEXT NOT NULL);
  CREATE TABLE scratch.order_numbers (no TEXT NOT NULL, id INTEGER NOT NULL, size INTEGER NOT NULL);
  CREATE TABLE scratch.absent (reference TEXT NOT NULL, dir INTEGER NOT NULL, order_no TEXT NOT NULL, PRIMARY KEY (reference, dir, order_no)) WITHOUT ROWID;
  CREATE TABLE scratch.members (batch INTEGER NOT NULL, id INTEGER NOT NULL, PRIMARY KEY (batch, id)) WITHOUT ROWID;
  CREATE TABLE scratch.numbers (no TEXT PRIMARY KEY, orders INTEGER NOT NULL, size INTEGER NOT NULL, batch INTEGER) WITHOUT ROWID;
  CREATE TABLE scratch.flows (src INTEGER NOT NULL, seq INTEGER NOT NULL, ch INTEGER NOT NULL, ft INTEGER NOT NULL, dir INTEGER NOT NULL,
    cur TEXT NOT NULL, amt TEXT, amt_fee TEXT, recon_id TEXT NOT NULL, biz_id TEXT NOT NULL, fx TEXT NOT NULL, merged INTEGER NOT NULL);
  CREATE TABLE scratch.prior_claims (biz_id TEXT NOT NULL, order_no TEXT NOT NULL, batch_no TEXT NOT NULL, PRIMARY KEY (biz_id, order_no)) WITHOUT ROWID;
  CREATE TABLE scratch.verdicts (seq INTEGER PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE scratch.nos (kind TEXT NOT NULL, no TEXT NOT NULL, seq INTEGER NOT NULL, ch INTEGER NOT NULL, ft INTEGER NOT NULL, cur TEXT NOT NULL,
    merchant_id TEXT NOT NULL, PRIMARY KEY (kind, no, seq)) WITHOUT ROWID;
  CREATE TABLE scratch.hits (seq INTEGER NOT NULL, kind TEXT NOT NULL, no TEXT NOT NULL, oseq INTEGER NOT NULL, fields TEXT NOT NULL);
  CREATE TABLE scratch.shared (kind TEXT NOT NULL, no TEXT NOT NULL, oseq INTEGER NOT NULL, flows INTEGER NOT NULL, mixed INTEGER NOT NULL,
    PRIMARY KEY (kind, no, oseq)) WITHOUT ROWID`;

const sharedNumberError = (label, no, orders, flows, size = orders) => Object.assign(new Error(`单号「${no}」被「${label}」里的 ${orders} 张单${size > orders ? `（1对多 拆开算共 ${size} 笔）` : ''}与 ${flows} 行流水共用，多半是占位的值，没法逐一核对。请在这张表里清空它后重新导入`),
  { code: 'POSITION_RECON_SHARED_NUMBER' });

// 1 归并调拨单，写出调拨平盘对账单。返回 { orders, fx }。
function prepareOrders(db, index) {
  const insertRepair = db.prepare('INSERT INTO scratch.repairs (order_no, seq, dir, reference, done, data) VALUES (?, ?, ?, ?, ?, ?)');
  for (const row of db.prepare('SELECT seq, cells FROM repair.rows ORDER BY seq').iterate()) {
    const columns = repairColumns(JSON.parse(row.cells));
    if (columns) insertRepair.run(columns.orderNo, row.seq, columns.direction, columns.reference, columns.done ? 1 : 0, JSON.stringify(columns));
  }
  const repairsOf = db.prepare('SELECT data FROM scratch.repairs WHERE order_no = ? ORDER BY seq');
  const cellsOf = db.prepare('SELECT cells FROM transfer.transfers WHERE seq = ?');
  const insertOrder = db.prepare('INSERT INTO scratch.orders (id, order_no, data) VALUES (?, ?, ?)');
  const insertNumber = db.prepare('INSERT INTO scratch.order_numbers (no, id, size) VALUES (?, ?, ?)');
  const insertRow = db.prepare('INSERT INTO transfer_rows (seq, out_ref, in_ref, pay_bank, recv_bank, note, cells) VALUES (?, ?, ?, ?, ?, ?, ?)');
  let count = 0;
  let fx = 0;
  for (const [orderNo, rows] of groupRows(db.prepare('SELECT seq, order_no AS orderNo, content, data FROM transfer.transfers ORDER BY order_no, seq').iterate(), (row) => row.orderNo)) {
    const variants = new Map();
    for (const row of rows) if (!variants.has(row.content)) variants.set(row.content, { ...JSON.parse(row.data), seq: row.seq });
    const order = buildOrder({ id: count, variants: [...variants.values()], repairs: repairsOf.all(orderNo).map((row) => JSON.parse(row.data)) });
    insertOrder.run(count, orderNo, JSON.stringify(order));
    for (const [no, size] of numberSizes(order)) insertNumber.run(no, count, size);
    if (order.fx) {
      const owner = order.out.region === null ? null : index.resolve(order.out.bank, order.out.region);
      insertRow.run(order.seq, order.out.shown.join('/'), order.in.shown.join('/'), order.out.label, order.in.label, orderNote(order, owner), cellsOf.get(order.seq).cells);
      fx += 1;
    }
    count += 1;
  }
  // 调拨单里没有的订单，单号也照 spec I11 取：有修复成功的行时，没成功的连 Reference 也不看。
  db.exec(`CREATE INDEX scratch.orders_no ON orders (order_no);
    INSERT OR IGNORE INTO scratch.absent (reference, dir, order_no) SELECT reference, dir, order_no FROM scratch.repairs r
      WHERE reference <> '' AND NOT EXISTS (SELECT 1 FROM scratch.orders o WHERE o.order_no = r.order_no)
      AND (r.done = 1 OR NOT EXISTS (SELECT 1 FROM scratch.repairs s WHERE s.order_no = r.order_no AND s.dir = r.dir AND s.done = 1));
    CREATE INDEX scratch.order_numbers_no ON order_numbers (no, id);
    INSERT INTO scratch.numbers (no, orders, size) SELECT no, COUNT(*), SUM(size) FROM scratch.order_numbers GROUP BY no`);
  return { orders: count, fx };
}

// 2 取出单号对得上的流水。补导的买入方对账单里，BizId 与本次对账单相同的是同一笔，不重复算。
function collectFlows(db, { hasBuyer, maxSharedPairs, maxSharedRows }) {
  const columns = '?, b.seq, b.ch, b.ft, b.dir, b.cur, b.amt, b.amt_fee, b.recon_id, b.biz_id, b.fx, b.merged';
  db.prepare(`INSERT INTO scratch.flows SELECT ${columns} FROM bank.bank b CROSS JOIN scratch.numbers n WHERE n.no = b.recon_id`).run(0);
  if (hasBuyer) {
    db.prepare(`INSERT INTO scratch.flows SELECT ${columns} FROM buyer.bank b CROSS JOIN scratch.numbers n WHERE n.no = b.recon_id
      AND NOT EXISTS (SELECT 1 FROM bank.bank m WHERE m.biz_id = b.biz_id)`).run(1);
  }
  const crowded = db.prepare(`SELECT f.recon_id AS no, n.orders, n.size, COUNT(*) AS flows FROM scratch.flows f JOIN scratch.numbers n ON n.no = f.recon_id
    GROUP BY f.recon_id HAVING COUNT(*) * n.size > ? OR COUNT(*) > ? OR n.orders > ? LIMIT 1`).get(maxSharedPairs, maxSharedRows, maxSharedRows);
  if (crowded) throw sharedNumberError(numberTables(db, [crowded]), crowded.no, crowded.orders, crowded.flows, crowded.size);
}
// 这几个单号写在哪几张表里：主对账Id 在调拨单里，Reference 在账单修复表里。numbers：[{ no, orders }]。
function numberTables(db, numbers) {
  const repairedOf = db.prepare('SELECT COUNT(DISTINCT order_no) AS repaired FROM scratch.repairs WHERE reference = ?');
  const counts = numbers.map(({ no, orders }) => ({ orders, repaired: repairedOf.get(no).repaired }));
  const kinds = [...(counts.some(({ orders, repaired }) => repaired < orders) ? [INPUT_KINDS.TRANSFER] : []), ...(counts.some(({ repaired }) => repaired) ? [INPUT_KINDS.REPAIR] : [])];
  return kinds.map((kind) => INPUT_LABELS[kind]).join('」「');
}
// 有共同的单号、这个单号又有流水的几张单放在同一批里核对，各批互不影响。没有流水的单号不用看：占位的主对账Id 可能把上万张单连在一起。
function groupOrders(db, count) {
  const parent = Int32Array.from({ length: count }, (_value, id) => id);
  const rootOf = (id) => { let current = id; while (parent[current] !== current) { parent[current] = parent[parent[current]]; current = parent[current]; } return current; };
  const numbers = db.prepare('SELECT o.no, o.id FROM (SELECT DISTINCT recon_id AS no FROM scratch.flows) f CROSS JOIN scratch.order_numbers o WHERE o.no = f.no ORDER BY o.no, o.id');
  const used = new Uint8Array(count);
  let previous = null;
  for (const row of numbers.iterate()) {
    if (previous && previous.no === row.no) parent[rootOf(row.id)] = rootOf(previous.id);
    used[row.id] = 1;
    previous = row;
  }
  const setBatch = db.prepare('UPDATE scratch.numbers SET batch = ? WHERE no = ?');
  previous = null;
  for (const row of numbers.iterate()) {
    if (!previous || previous.no !== row.no) setBatch.run(rootOf(row.id), row.no);
    previous = row;
  }
  const insertMember = db.prepare('INSERT INTO scratch.members (batch, id) VALUES (?, ?)');
  for (let id = 0; id < count; id += 1) if (used[id]) insertMember.run(rootOf(id), id);
}
// 连成一批的几个单号，各自都没有超过上限，合起来也可能放不下。点名对数最多的几个：清空它们以后，其余的就放得下了。
function checkBatches(db, maxBatchPairs) {
  const counted = 'FROM (SELECT recon_id AS no, COUNT(*) AS flows FROM scratch.flows GROUP BY recon_id) f JOIN scratch.numbers n ON n.no = f.no';
  const crowded = db.prepare(`SELECT n.batch, SUM(f.flows * n.size) AS pairs ${counted} GROUP BY n.batch HAVING pairs > ? ORDER BY n.batch LIMIT 1`).get(maxBatchPairs);
  if (!crowded) return;
  const numbers = [];
  let rest = crowded.pairs;
  for (const row of db.prepare(`SELECT n.no, n.orders, f.flows * n.size AS pairs ${counted} WHERE n.batch = ? ORDER BY pairs DESC, n.no`).iterate(crowded.batch)) {
    if (rest <= maxBatchPairs) break;
    numbers.push(row);
    rest -= row.pairs;
  }
  throw Object.assign(new Error(`单号${numbers.slice(0, SAMPLE_LIMIT).map(({ no }) => `「${no}」`).join('')}${numbers.length > SAMPLE_LIMIT ? ` 等 ${numbers.length} 个` : ''}被「${numberTables(db, numbers)}」里的同一批单共用，这一批与流水合计要核对 ${
    crowded.pairs} 对，多半是占位的值，没法逐一核对。请在这张表里清空${numbers.length > 1 ? '它们' : '它'}后重新导入`), { code: 'POSITION_RECON_SHARED_NUMBER' });
}
// 这些流水在以前的批次里归过哪几张调拨单：从新到旧逐个批次查，以最近一个登记过的为准（spec I16）。数据文件丢了的、格式不同的核对不了，一次说全是哪几个。
function collectPriorClaims(db, batches) {
  const formatOf = ({ batchPath, batchNo }) => { const file = openReadonly(batchPath, lostBatch(batchNo)); try { return readMeta(file).format; } finally { file.close(); } };
  const lost = batches.filter(({ batchPath }) => !isPresent(batchPath));
  const outdated = lost.length ? [] : batches.filter((batch) => formatOf(batch) !== FORMAT);
  for (const [list, problem] of [[lost, '的数据文件已丢失'], [outdated, '是软件升级前确认的']]) {
    if (list.length) throw invalidFile(`批次 ${list.slice(0, SAMPLE_LIMIT).map(({ batchNo }) => batchNo).join('、')}${list.length > SAMPLE_LIMIT ? ` 等 ${list.length} 个` : ''} ${problem}，不能核对流水在里面归了哪张调拨单。请到【配置/数据管理】的「校验结果」里删除，再重新运行`);
  }
  db.exec('COMMIT'); // 挂接、解除挂接都不能在事务里做
  for (const { batchPath, batchNo } of batches) {
    attach(db, 'prior', batchPath);
    assertMeta(db, { kind: 'batch', batchNo }, 'prior', FORMAT);
    db.prepare(`INSERT OR IGNORE INTO scratch.prior_claims (biz_id, order_no, batch_no) SELECT c.biz_id, c.order_no, ? FROM scratch.flows f
      CROSS JOIN prior.claims c WHERE c.biz_id = f.biz_id AND NOT EXISTS (SELECT 1 FROM scratch.prior_claims p WHERE p.biz_id = f.biz_id AND p.batch_no <> ?)`).run(batchNo, batchNo);
    db.exec('DETACH DATABASE prior');
  }
  db.exec('BEGIN');
}

// 逐批找流水。我的渠道里的结论先存着，按行号扫描时再用；范围外由我处理的在这里就定下来。
function matchFlows(db, { index, dictionaries, insertResult, checkCancel }) {
  const membersOf = db.prepare('SELECT o.data FROM scratch.members m JOIN scratch.orders o ON o.id = m.id WHERE m.batch = ? ORDER BY m.id');
  const priorOf = db.prepare('SELECT order_no AS orderNo, batch_no AS batchNo FROM scratch.prior_claims WHERE biz_id = ? ORDER BY order_no');
  const absentRows = db.prepare('SELECT order_no AS orderNo FROM scratch.absent WHERE reference = ? AND dir = ? ORDER BY order_no');
  const insertVerdict = db.prepare('INSERT INTO scratch.verdicts (seq, data) VALUES (?, ?)');
  const insertClaim = db.prepare('INSERT OR IGNORE INTO claims (biz_id, order_no, dir) VALUES (?, ?, ?)');
  const insertOpen = db.prepare('INSERT INTO open_flows (src, seq, no, channel, dir, cur, amt, amt_fee, unit, by_me, grp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const insertBill = db.prepare('INSERT INTO open_bills (grp, size, amt, amt_fee) VALUES (?, ?, ?, ?)');
  const insertBillClaim = db.prepare('INSERT OR IGNORE INTO bill_claims (grp, order_no, dir) VALUES (?, ?, ?)');
  const insertSides = db.prepare('INSERT INTO order_sides (order_no, fx, out_cur, out_amt, in_cur, in_amt) VALUES (?, ?, ?, ?, ?, ?)');
  const insertReceipt = db.prepare('INSERT INTO receipts (unit, n, order_no, channel, pay_channel, currency, amount, rule) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const insertUnitFlow = db.prepare('INSERT INTO unit_flows (unit, n, amt, amt_fee) VALUES (?, ?, ?, ?)');
  const insertNumber = db.prepare('INSERT OR IGNORE INTO open_numbers (no, dir, order_no, cur, shared) VALUES (?, ?, ?, ?, ?)');
  const addMissing = prepareMissing(db);
  const addReceipt = (unit, n, item) => insertReceipt.run(unit, n, item.orderNo, item.channelLabel, item.payLabel, item.currency, item.amount, JSON.stringify(item.rule));
  let units = 0; // 到了的收款从 1 编起；0 是不问缺不缺、还没有收款的那几笔
  let billCount = 0; // 已合并的子账单合成的一笔，从 1 编起
  let idleCount = 0;
  const present = new Set(dictionaries.flatMap(({ channels }) => [...channels.values()].map((channel) => channel.key)));
  for (const [batch, rows] of groupRows(db.prepare('SELECT n.batch, f.* FROM scratch.flows f JOIN scratch.numbers n ON n.no = f.recon_id ORDER BY n.batch, f.src, f.seq').iterate(), (row) => row.batch)) {
    checkCancel();
    const flows = rows.map((row) => {
      const { channels, types } = dictionaries[row.src];
      const channel = channels.get(row.ch);
      const type = types.get(row.ft);
      const own = row.src === 0 && channel.inScope;
      return { src: row.src, seq: row.seq, bizId: row.biz_id, reconId: row.recon_id, direction: row.dir, currency: currencyKey(row.cur), currencyText: row.cur, amount: row.amt,
        amountWithFee: row.amt_fee, channelKey: channel.key, channelLabel: channel.label, typeDirection: transferDirection(type.type.family), skip: channel.inScope && type.skip, prior: priorOf.all(row.biz_id),
        own, type, fxChannel: row.fx, channel, merged: Boolean(row.merged) };
    });
    const orders = membersOf.all(batch).map((row) => JSON.parse(row.data));
    const { bills, verdicts, claims, missing, arrived, idle, linksOf, fills } = matchTransfers({ orders, flows, resolveOwner: index.resolve,
      channelPresent: (key) => present.has(key), absentOf: (reference, direction) => absentRows.all(reference, direction).map((row) => row.orderNo) });
    for (const { orderNo, problem, out, in: into } of orders) insertSides.run(orderNo, fills.get(orderNo), ...(problem ? [null, null, null, null] : [out.currency, out.amount, into.currency, into.amount]));
    // 只处理、只登记由我处理的流水：我的渠道里的，与由我作为发起方回填的（不在我的渠道里也列出来，好在待确认表里直接处理，spec I21）。别人的流水这次
    // 没有列出来，登记了会盖掉以前批次里的归属，或让那边以后无故待确认（spec I16）。
    const handled = new Set();
    const openNumbers = new Set();
    const unitOf = new Map(); // 流水 → 它算到的那一组收款
    const billOf = new Map(); // 流水 → 合成的那一笔 { grp: 编号, rows, isSaved }
    for (const found of bills) { billCount += 1; const bill = { grp: billCount, rows: found, isSaved: false }; for (const flow of found) billOf.set(flow, bill); }
    for (const item of idle) addReceipt(0, idleCount += 1, item);
    for (const { flows: found, receipts } of arrived) {
      units += 1;
      for (const flow of found) unitOf.set(flow, units);
      receipts.forEach((item, n) => addReceipt(units, n, item));
      if (!receipts.length) continue;
      const amounts = new Map(); // 算作它们的流水有哪几种金额
      for (const flow of found) {
        const bill = billOf.get(flow);
        if (bill && bill.rows[0] !== flow) continue;
        const { amount, amountWithFee } = bill ? sumBills(bill.rows) : flow;
        amounts.set(JSON.stringify([amount, amountWithFee]), [amount, amountWithFee]);
      }
      const isPlain = receipts.length === 1 && [...amounts.values()].every(([amount, amountWithFee]) => amount === receipts[0].amount && (amountWithFee === null || amountWithFee === amount));
      if (!isPlain) [...amounts.values()].forEach((pair, n) => insertUnitFlow.run(units, n, ...pair));
    }
    // 对上了、却没有算到哪一笔收款上的（别人发起的单，单号与我的单都不同）：同样不能再抵别的缺口，自成一组。已合并的按整笔给，其中设为不校验的行没有结论，不论排在前面还是后面都要有，所以先给完再写 open_flows。
    for (const flow of flows) {
      if (unitOf.has(flow) || flow.direction !== DIRECTION.CREDIT || !verdicts.get(flow)?.matched) continue;
      units += 1;
      for (const row of billOf.get(flow)?.rows || [flow]) unitOf.set(row, units);
    }
    for (const flow of flows) {
      const verdict = verdicts.get(flow);
      // 补导的对账单里、我的渠道设为不校验的：没有结论，只留着，单号正好是缺的那笔时可以人工填（spec I22）。
      if (!flow.own && !flow.skip && !(verdict && verdict.mine)) continue;
      if (flow.own && verdict) {
        const { matched, owed, kind, reason, fxChannel, basis } = verdict;
        insertVerdict.run(flow.seq, JSON.stringify({ matched, owed, kind, reason, fxChannel, basis }));
      } else if (verdict) {
        insertResult(flow, 1, decideFlow({ flow: { type: flow.type.type, fundType: flow.type.name, direction: flow.direction, fxChannel: flow.fxChannel, skip: false }, owner: flow.channel, transfer: verdict, outside: true }));
      }
      if (verdict && verdict.matched) handled.add(flow);
      const bill = billOf.get(flow) || { grp: 0, rows: [flow], isSaved: true };
      insertOpen.run(flow.src, flow.seq, flow.reconId, flow.channelKey, flow.direction, flow.currency, flow.amount, flow.amountWithFee, unitOf.get(flow) || 0, verdict && verdict.byMe ? 1 : 0, bill.grp);
      if (!bill.isSaved) { const { amount, amountWithFee } = sumBills(bill.rows); insertBill.run(bill.grp, bill.rows.length, amount, amountWithFee); bill.isSaved = true; }
      openNumbers.add(flow.reconId);
    }
    for (const { flow, orderNo, direction } of claims) {
      if (handled.has(flow)) insertClaim.run(flow.bizId, orderNo, direction);
      const bill = billOf.get(flow);
      if (bill && bill.rows[0] === flow) insertBillClaim.run(bill.grp, orderNo, direction); // 归属各行都一样，一笔只存一份
    }
    for (const no of openNumbers) for (const { orderNo, direction, currency, shared } of linksOf(no)) insertNumber.run(no, direction, orderNo, currency, shared ? 1 : 0);
    missing.forEach(addMissing);
  }
}

// 3 网关、中台出金与流水的关联：同一张单对上几行（只算这张单确实是它们的）、是否换汇与应填的换汇渠道是否一致。
function matchOrders(db, { kinds, dictionaries, maxSharedPairs, maxSharedRows, checkCancel }) {
  const [{ channels, types }] = dictionaries;
  const insertType = db.prepare('INSERT INTO temp.order_types (ft, kind) VALUES (?, ?)');
  for (const [id, item] of types) if (item.type.family && kinds.includes(item.type.family.source) && !item.skip) insertType.run(id, item.type.family.source);
  const select = (column, others) => `SELECT t.kind, b.${column} AS no, b.seq, b.ch, b.ft, b.cur, b.merchant_id FROM bank.bank b JOIN temp.order_types t ON t.ft = b.ft
    WHERE b.ch IN (SELECT ch FROM temp.scope) AND b.${column} <> ''${others.map((other) => ` AND b.${column} <> b.${other}`).join('')}`;
  db.exec(`INSERT INTO scratch.nos SELECT * FROM (${select('recon_id', [])} UNION ALL ${select('order_no', ['recon_id'])} UNION ALL ${select('customer_ref', ['recon_id', 'order_no'])})
    ORDER BY kind, no, seq`);
  const insertHit = db.prepare('INSERT INTO scratch.hits (seq, kind, no, oseq, fields) VALUES (?, ?, ?, ?, ?)');
  const insertShared = db.prepare('INSERT INTO scratch.shared (kind, no, oseq, flows, mixed) VALUES (?, ?, ?, ?, ?)');
  for (const kind of kinds) {
    const rows = db.prepare(`SELECT f.no, f.seq, f.ch, f.ft, f.cur, f.merchant_id AS merchantId, o.seq AS oseq, o.fields FROM scratch.nos f CROSS JOIN ${kind}.order_rows o
      WHERE f.kind = ? AND o.no = f.no ORDER BY f.no, f.seq, o.seq`).iterate(kind);
    let no = null;
    let seq = 0;
    let pairs = 0;
    let flowCount = 0; // 当前这个单号有几行流水
    let orderCount = 0; // 当前这一行流水对上几张单
    let used = new Map(); // 订单行号 → { flows, results }
    const close = () => { for (const [oseq, item] of used) if (item.flows > 1) insertShared.run(kind, no, oseq, item.flows, item.results.size > 1 ? 1 : 0); };
    for (const row of rows) {
      if (row.no !== no) { close(); no = row.no; used = new Map(); pairs = 0; flowCount = 0; seq = 0; checkCancel(); }
      if (row.seq !== seq) { seq = row.seq; orderCount = 0; flowCount += 1; }
      pairs += 1;
      orderCount += 1;
      if (pairs > maxSharedPairs || orderCount > maxSharedRows || flowCount > maxSharedRows) {
        const { orders } = db.prepare(`SELECT COUNT(*) AS orders FROM ${kind}.order_rows WHERE no = ?`).get(no);
        const { flows } = db.prepare('SELECT COUNT(*) AS flows FROM scratch.nos WHERE kind = ? AND no = ?').get(kind, no);
        throw sharedNumberError(INPUT_LABELS[kind], no, orders, flows);
      }
      insertHit.run(row.seq, kind, row.no, row.oseq, row.fields);
      const judged = judgeOrder(kind, { familyKey: types.get(row.ft).type.family.key, currencyText: row.cur, merchantId: row.merchantId }, JSON.parse(row.fields));
      if (judged.kind === 'none') continue;
      if (!used.has(row.oseq)) used.set(row.oseq, { flows: 0, results: new Set() });
      const item = used.get(row.oseq);
      item.flows += 1;
      item.results.add(judged.kind === 'fx' ? `fx|${channels.get(row.ch).fxChannel}` : judged.kind);
    }
    close();
  }
}

// 4 我的渠道逐行定去向。返回 { verified, none, ruleConflicts }：不写进 results 的行数，与“已核对、但自定义规则结论相反”的行。
function decideFlows(db, { dictionaries, compiled, accounts, insertResult, checkCancel }) {
  const [{ channels, types }] = dictionaries;
  const cellsRow = db.prepare('SELECT cells FROM bank.bank_cells WHERE seq = ?');
  const verdicts = follow(db.prepare('SELECT seq, data FROM scratch.verdicts ORDER BY seq').iterate());
  const hits = follow(db.prepare(`SELECT h.seq, h.no, h.fields, s.flows, s.mixed FROM scratch.hits h LEFT JOIN scratch.shared s ON s.kind = h.kind AND s.no = h.no AND s.oseq = h.oseq
    ORDER BY h.seq, h.no, h.oseq`).iterate());
  const absentRows = db.prepare('SELECT order_no AS orderNo FROM scratch.absent WHERE reference = ? AND dir = ? ORDER BY order_no');
  const accountIndex = buildAccountIndex(accounts);
  const ruleConflicts = { count: 0, samples: [] };
  let verified = 0;
  let none = 0;
  let scanned = 0;
  for (const row of db.prepare(`SELECT seq, ch, ft, dir, cur, recon_id AS reconId, merchant_id AS merchantId, biz_id AS bizId, fx FROM bank.bank WHERE ch IN (SELECT ch FROM temp.scope) ORDER BY seq`).iterate()) {
    if (++scanned % 4096 === 0) checkCancel();
    const { name, type, skip } = types.get(row.ft);
    const [verdict] = verdicts.take(row.seq);
    const matches = hits.take(row.seq);
    let loaded = null;
    const cells = () => { if (!loaded) loaded = JSON.parse(cellsRow.get(row.seq).cells); return loaded; };
    const decided = decideFlow({
      flow: { type, fundType: name, direction: row.dir, fxChannel: row.fx, skip }, owner: channels.get(row.ch), transfer: verdict ? JSON.parse(verdict.data) : undefined,
      evidence: () => (type.family.source === SOURCE.ACCOUNT ? judgeAccounts(accountIndex, [B.payeeCard, B.draweeCard, B.merchantId].map((index) => textOf(cells()[index])))
        : combineOrders(type.family.source, { familyKey: type.family.key, currencyText: row.cur, merchantId: row.merchantId },
          matches.map((match) => ({ no: match.no, fields: JSON.parse(match.fields), flows: match.flows || 1, mixed: Boolean(match.mixed) })))),
      rules: () => (compiled.hasRules ? compiled.match(cells()) : null),
      absent: () => (row.reconId ? absentRows.all(row.reconId, row.dir).map((item) => item.orderNo) : [])
    });
    // 最后一道核对：换汇的流水必须有换汇渠道，没有的只能是待确认、由发起方回填。
    const [finalType, finalFx] = decided.outcome === OUTCOME.CHANGED ? [decided.newType, decided.newFx] : [name, row.fx];
    if (!finalFx && ![OUTCOME.PENDING, OUTCOME.INITIATOR].includes(decided.outcome) && isFx(finalType === name ? type.state : classifyType(finalType).state)) {
      throw new Error(`第 ${locateSeq(row.seq).row} 行是换汇却没有换汇渠道，也没有列入待确认`);
    }
    if (decided.outcome === OUTCOME.VERIFIED) {
      verified += 1;
      if (decided.ruleConflict) { ruleConflicts.count += 1; if (ruleConflicts.samples.length < SAMPLE_LIMIT) ruleConflicts.samples.push(row.bizId); }
    } else if (decided.outcome === OUTCOME.NONE) none += 1;
    else insertResult({ src: 0, seq: row.seq, bizId: row.bizId, type: { name }, fxChannel: row.fx }, 0, decided);
  }
  return { verified, none, ruleConflicts };
}

// 渠道映射一览，与要提醒的几种渠道。
function writeChannels(db, { index, bankChannels, rowsOf }) {
  const insert = db.prepare('INSERT INTO channels (label, fx, owner, rows, note) VALUES (?, ?, ?, ?, ?)');
  const counts = new Map();
  for (const [id, channel] of bankChannels) counts.set(channel.key, { label: channel.label, owner: channel.owner, rows: (counts.get(channel.key)?.rows || 0) + (rowsOf.get(id) || 0) });
  const rank = [OWNER.MINE, OWNER.CONFLICT, OWNER.OTHER, OWNER.NOBODY, OWNER.UNMAPPED];
  const entries = index.entries.map((entry) => ({ ...entry, rows: counts.get(entry.key)?.rows || 0 })).sort((left, right) => rank.indexOf(left.owner) - rank.indexOf(right.owner));
  const withoutRows = [];
  const conflicts = [];
  for (const entry of entries) {
    const notes = [];
    if (entry.owner === OWNER.CONFLICT) notes.push(`映射到 ${entry.fxChannels.length} 个换汇渠道，配置有冲突`);
    if (entry.inScope && !entry.rows) { notes.push('银行对账单里没有这个渠道的流水'); withoutRows.push(entry.label); }
    if (entry.inScope && entry.owner === OWNER.CONFLICT) conflicts.push({ label: entry.label, fxChannels: entry.fxChannels });
    insert.run(entry.label, entry.fxChannels.join('、'), OWNER_LABELS[entry.owner], entry.rows, notes.join('；'));
  }
  for (const fxChannel of index.withoutMapping) insert.run('', fxChannel, OWNER_LABELS[OWNER.MINE], 0, '换汇渠道映射配置里没有清结算渠道映射到它');
  let unmapped = 0;
  for (const item of counts.values()) {
    if (item.owner !== OWNER.UNMAPPED) continue;
    unmapped += item.rows;
    insert.run(item.label, '', OWNER_LABELS[OWNER.UNMAPPED], item.rows, '');
  }
  return { withoutMapping: index.withoutMapping, withoutRows, conflicts, unmapped };
}

// 我的渠道里按设置没有校验的流水：[{ name（FundType）, rows }]，行多的在前。
const skippedTypes = (db, types) => db.prepare('SELECT ft, SUM(n) AS rows FROM bank.bank_counts WHERE ch IN (SELECT ch FROM temp.scope) GROUP BY ft ORDER BY rows DESC, ft').all()
  .filter((row) => types.get(row.ft).skip).map((row) => ({ name: types.get(row.ft).name, rows: row.rows }));

// payload：各输入文件的绝对路径（buyerPath、orderPaths 里的各项可以没有）；mapping、assigned、mine 见 channels.js buildChannelIndex；config；
//   accounts：账户管理里的账户 [{ bankNo, systemNo, status, nature, currency }]；batches：以前的批次 [{ batchPath, batchNo }]，新的在前；
//   buyerFiles：补导过的文件（目录行里记着的）；skipMissingBuyers：缺买入方流水也继续。maxSharedPairs、maxBatchPairs、maxSharedRows 只给测试用。
// 返回 { status: 'success', stats } 或 { status: 'missing-buyers', missing: { count, groups: [{ channel, status, currency, count, amount }] } }。
function runFundNature(payload, { checkCancel }) {
  const { bankPath, buyerPath = null, transferPath, repairPath, orderPaths = {}, mapping, assigned, mine, config: rawConfig, accounts = [], batches = [], buyerFiles = [],
    skipMissingBuyers = false, maxSharedPairs = MAX_SHARED_PAIRS, maxBatchPairs = MAX_BATCH_PAIRS, maxSharedRows = MAX_SHARED_ROWS, resultPath } = payload;
  const compiled = compileConfig(normalizeConfig(rawConfig));
  const index = buildChannelIndex({ mapping, assigned, mine });
  const kinds = ORDER_KINDS.filter((kind) => orderPaths[kind]);
  const scratchPath = path.join(path.dirname(resultPath), `${randomUUID()}.scratch`);
  const db = createFile(resultPath);
  let stats;
  try {
    attach(db, 'bank', bankPath, lostInput(INPUT_LABELS[INPUT_KINDS.BANK]));
    const bankMeta = assertInput(db, INPUT_KINDS.BANK, 'bank');
    if (buyerPath) { attach(db, 'buyer', buyerPath, LOST_BUYER); assertInput(db, INPUT_KINDS.BUYER, 'buyer'); }
    attach(db, 'transfer', transferPath, lostInput(INPUT_LABELS[INPUT_KINDS.TRANSFER]));
    assertInput(db, INPUT_KINDS.TRANSFER, 'transfer');
    attach(db, 'repair', repairPath, lostInput(INPUT_LABELS[INPUT_KINDS.REPAIR]));
    assertMeta(db, { kind: INPUT_KINDS.REPAIR }, 'repair');
    for (const kind of kinds) { attach(db, kind, orderPaths[kind], lostInput(INPUT_LABELS[kind])); assertInput(db, kind, kind); }
    attachScratch(db, 'scratch', scratchPath);
    const dictionaries = [readDictionaries(db, 'bank', index, compiled), ...(buyerPath ? [readDictionaries(db, 'buyer', index, compiled)] : [])];
    const [{ channels, types }] = dictionaries;
    // 每份对账单各渠道的行数在导入时就数好了，用来核对这里有没有漏行。
    const rowsOf = new Map(db.prepare('SELECT ch, SUM(n) AS n FROM bank.bank_counts GROUP BY ch').all().map((row) => [row.ch, row.n]));
    const scope = [...channels].filter(([, channel]) => channel.inScope).map(([id]) => id);
    const total = scope.reduce((sum, id) => sum + (rowsOf.get(id) || 0), 0);
    db.exec(`${DDL.RESULTS}; ${SCRATCH_DDL}; CREATE TEMP TABLE scope (ch INTEGER PRIMARY KEY); CREATE TEMP TABLE order_types (ft INTEGER PRIMARY KEY, kind TEXT NOT NULL); BEGIN`);
    const insertScope = db.prepare('INSERT INTO temp.scope (ch) VALUES (?)');
    for (const id of scope) insertScope.run(id);
    // 用得到、却没有导入的订单表由服务在运行前拦下（service.js）；这里再核对一次，不能当成“没找到订单”放过去。
    const missingKind = ORDER_KINDS.find((kind) => !kinds.includes(kind) && [...types].some(([id, item]) => item.type.family && item.type.family.source === kind && !item.skip
      && db.prepare('SELECT 1 FROM bank.bank_counts WHERE ft = ? AND ch IN (SELECT ch FROM temp.scope) LIMIT 1').get(id)));
    if (missingKind) throw new Error(`缺少「${INPUT_LABELS[missingKind]}」`);

    const resultRow = db.prepare(`INSERT INTO results (src, seq, biz_id, scope, outcome, reason, old_type, old_fx, new_type, new_fx, basis) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertResult = (flow, scopeOf, { outcome, reason, newType, newFx, basis }) => resultRow.run(flow.src, flow.seq, flow.bizId, scopeOf, outcome, reason, flow.type.name, flow.fxChannel, newType, newFx, basis);

    const transfers = prepareOrders(db, index);
    checkCancel();
    collectFlows(db, { hasBuyer: Boolean(buyerPath), maxSharedPairs, maxSharedRows });
    groupOrders(db, transfers.orders);
    checkBatches(db, maxBatchPairs);
    collectPriorClaims(db, batches);
    matchFlows(db, { index, dictionaries, insertResult, checkCancel });
    const missing = summarizeMissing(db);
    if (missing.count && !skipMissingBuyers) return { status: 'missing-buyers', missing };
    matchOrders(db, { kinds, dictionaries, maxSharedPairs, maxSharedRows, checkCancel });
    const { verified, none, ruleConflicts } = decideFlows(db, { dictionaries, compiled, accounts, insertResult, checkCancel });
    const channelNotes = writeChannels(db, { index, bankChannels: channels, rowsOf });
    // runId：这一次运行的标识，回导调整、结果确认复制文件时原样带着。bankFiles / buyerFiles：换了输入以后仍能由行号查到出自哪个文件。
    writeMeta(db, { format: FORMAT, kind: 'run', runId: randomUUID(), bankFiles: bankMeta.files || '[]', buyerFiles: JSON.stringify(buyerFiles),
      // ruleset：按哪一版口径跑的；priorBatches：归属核对用到了哪些以前的批次。口径换了、其中有批次被删掉的，这份结果就不能再用了（service.js currentRun）。
      base: JSON.stringify({ ruleset: RULESET, total, verified, none, transfers, channels: channelNotes, ruleConflicts, skipped: skippedTypes(db, types),
        priorBatches: db.prepare('SELECT DISTINCT batch_no AS batchNo FROM scratch.prior_claims ORDER BY batch_no').all().map((row) => row.batchNo) }) });
    stats = summarizeResults(db);
    db.exec('COMMIT; CREATE INDEX results_outcome ON results (outcome, src, seq)');
  } finally {
    db.close();
    fs.rmSync(scratchPath, { force: true });
  }
  fsyncFile(resultPath);
  return { status: 'success', stats };
}

module.exports = { MAX_SHARED_PAIRS, MAX_SHARED_ROWS, runFundNature };
