'use strict';

// 平盘对账数据匹配·不平说明的核对（只给测试用，spec §4.10）：说明里点到的事都要是真的。不经过被测的查找，直接看结果里的各行自己算。
// checkNotes(run, seen) 返回不实的说明；seen 记下核对过 NOTE_KINDS 里的哪几种：说明的文字改了、这里没有跟着改的，用例靠它发现。seen 另有 miss 的，一句都没有核对的说明交给它。
// 只核对金额与点名；日期差几天、字段规则指到哪几张、同一笔只认一行、渠道分开这几类说法不在这里核。
const { REASON_LABELS } = require('../../src/backend/position-recon/data-matching/definitions');

const NOTE_KINDS = [
  '币种金额相同：网关单的', '币种金额相同：流水自己的', '待确认的：网关单的', '待确认的：流水自己的', '最接近的流水或网关单', '这一边相同、另一边不同', '共用流水：有一张没有平盘单', '共用流水：合计也没有平盘单', '没有这样的流水',
  '几张网关单合起来才相同的流水', '另一边币种不同', '另一边是几张的合计', '只有这一边相同的流水', '共用流水：几张的合计', '共用流水：其中一张', '共用流水：另一边币种不同', '流水配给了别的', '币种金额相同的流水', '没有这样的平盘单',
  '与网关单对不上：手续费认不出', '网关单没有另一边、这一边又不等', '网关单没有金额', '网关单没有金额：其中一笔只差手续费', '与网关单差在手续费上', '其中一笔只差手续费', '与网关单差多少：有手续费', '与网关单差多少', '平盘单配给了别的', '网关单已有金额相等的流水', '币种金额相同的平盘单',
  '最接近的平盘单', '平盘单这一边相同、另一边不同', '候选的几张平盘单', '币种金额相同：还有别的', '待确认的：还有别的', '另一边由调拨单配着'
];
const REST = '还有别的没有列出';
const TRANSFER = 'transfer:';
const LABELS = { sell: '卖出', buy: '买入' };
const otherSide = (side) => (side === 'sell' ? 'buy' : 'sell');
const round = (value) => Math.round(value * 100) / 100;

function checkNotes({ query }, seen = new Set()) {
  const flows = query('SELECT biz_id AS biz, ch, kind, side, cur, amt, fee, link, merged, recon_id AS recon, bank_key AS bank FROM flows');
  const orders = query("SELECT biz_id AS biz, order_no AS no, ch, sell_cur, sell_amt, buy_cur, buy_amt FROM orders WHERE kind = 'matching'");
  const pairs = query('SELECT o.biz_id AS "order", o.order_no AS no, p.side, f.biz_id AS flow FROM pairs p JOIN orders o ON o.seq = p.oseq JOIN flows f ON f.id = p.flow WHERE p.active = 1');
  const links = Map.groupBy(query('SELECT * FROM links'), ({ link }) => link);
  const paired = new Set(pairs.map(({ flow: biz }) => biz));
  const moneyOf = (row, side) => [row[`${side}_cur`], row[`${side}_amt`]];
  const isSame = ([cur, amt], [otherCur, otherAmt]) => cur === otherCur && amt === otherAmt;
  // 一个金额与平盘单这一边相同的意思：不知道币种的、只知道币种的也算。
  const isLikely = ([cur, amt], [otherCur, otherAmt]) => cur === '' || (cur === otherCur && (amt === null || amt === otherAmt));
  const ownOf = (item) => [item.cur, item.fee || item.amt];
  const total = (list) => String(round(list.reduce((sum, value) => sum + Number(value), 0)));
  const gatesOf = (item) => links.get(item.link) || [];
  // 流水的网关单里金额等于它（含手续费）的那几张，没有的是全部。
  const mineOf = (item) => { const same = gatesOf(item).filter((gate) => isSame(moneyOf(gate, item.side), [item.cur, item.fee])); return same.length ? same : gatesOf(item); };
  // 几张网关单合起来的一边：币种不同的合不成（MIXED），有一张没有这一边的不知道，有一张没有金额的只知道币种。
  const [MIXED, UNKNOWN] = [['~', '~'], ['', null]];
  const sumOf = (gates, side) => {
    const curs = [...new Set(gates.map((gate) => gate[`${side}_cur`]))];
    if (curs.filter(Boolean).length > 1) return MIXED;
    if (curs.length !== 1 || curs[0] === '') return UNKNOWN;
    return [curs[0], gates.some((gate) => gate[`${side}_amt`] === null) ? null : total(gates.map((gate) => gate[`${side}_amt`]))];
  };
  const flowNotes = query('SELECT f.biz_id AS biz, f.ch, f.side, f.amt, f.fee, f.link, g.reason, g.note FROM flow_gaps g JOIN flows f ON f.id = g.flow WHERE g.active = 1');
  // 一笔流水：单独一行；合并账单（边、币种、ReconciliationId、银行渠道都相同的几行）的整笔；归笔时与网关单对不上的几行（写着同一句、行数也对得上）合起来的。
  const unitOf = (rows) => ({
    rows, side: rows[0].side, cur: rows[0].cur, own: total(rows.map((row) => row.fee || row.amt)), amt: total(rows.map((row) => row.amt)), fee: rows.some((row) => row.fee === '') ? '' : total(rows.map((row) => row.fee)),
    gates: [...new Map(rows.flatMap(gatesOf).map((gate) => [gate.key, gate])).values()]
  });
  const valid = flows.filter((row) => row.cur !== '' && row.amt !== null && row.side !== '');
  const bills = [...Map.groupBy(valid.filter((row) => row.merged && row.recon !== ''), (row) => JSON.stringify([row.side, row.cur, row.recon, row.bank])).values()].filter((rows) => rows.length > 1).map(unitOf);
  const billOf = new Map(bills.flatMap((unit) => unit.rows.map((row) => [row.biz, unit])));
  const byBiz = new Map(flows.map((row) => [row.biz, row]));
  const teams = [...Map.groupBy(flowNotes.filter(({ reason }) => reason === 'gateway-mismatch'), ({ ch, side, note }) => JSON.stringify([ch, side, note])).values()]
    .filter((rows) => rows.length > 1 && rows.length === Number(rows[0].note.match(/，(\d+) 行流水合计/)?.[1])).map((rows) => unitOf(rows.map(({ biz }) => byBiz.get(biz))));
  const wholeOf = (item) => billOf.get(item.biz) || unitOf([item]);
  const units = [...valid.filter((row) => !billOf.has(row.biz)).map((row) => unitOf([row])), ...bills, ...teams];
  // 这一笔的另一边：含手续费的金额等于哪几张网关单就是那几张的，没有的看发生额等于哪几张；都不等的，只有一张就是它，几张的合起来。
  const facing = (unit, gates = unit.gates) => {
    const at = (amt) => gates.filter((gate) => isSame(moneyOf(gate, unit.side), [unit.cur, amt]));
    const near = [at(unit.fee), gates.length === 1 ? gates : at(unit.amt)].find((list) => list.length);
    return near ? near.map((gate) => moneyOf(gate, otherSide(unit.side))) : [gates.length ? sumOf(gates, otherSide(unit.side)) : UNKNOWN];
  };
  // 没有归成一笔的流水：写着下面这些原因。它们不算网关单那一边已经有的流水。
  const LOOSE = new Set(['gateway-mismatch', 'gateway-ambiguous', 'type-direction', 'fee-invalid', 'merged-incomplete', 'channel-split']);
  const looseFlows = new Set(flowNotes.filter(({ reason, note }) => LOOSE.has(reason) && !/另一边的金额，分不出是哪张网关单/.test(note)).map(({ biz }) => biz)); // 归成了一笔、只是分不出另一边的不算
  const reasonAt = new Map(flowNotes.map(({ biz, reason }) => [biz, reason]));
  // 合并账单还没有配上的（第②步待确认的也算）按整笔说，只有不能自动配、又分在几个换汇渠道的，也可以说这个渠道里的全部几行；配走的、以前的批次已配的、第①步处理过的，可以说其中几行。
  const apart = bills.flatMap(({ rows }) => { const lists = [...Map.groupBy(rows, ({ ch }) => ch).values()]; return lists.length > 1 ? lists.filter((list) => list.every(({ biz }) => looseFlows.has(biz))) : []; }).map(unitOf);
  const settled = bills.flatMap(({ rows }) => {
    const done = rows.filter(({ biz, kind }) => kind !== 'pending' && (kind !== 'matching' || paired.has(biz) || reasonAt.get(biz) === 'prior-batch'));
    return [...done.map((row) => [row]), ...[...Map.groupBy(done, ({ biz, ch, kind }) => `${ch} ${kind} ${paired.has(biz)}`).values()].filter((list) => list.length > 1)];
  }).map(unitOf);
  // 这张网关单的一边对得上这个金额：那一边有流水的按那几笔实际的（一笔、几笔合起来；一行付了几张单的按这张单自己的），没有的按网关单上的。
  const paidOf = (gate, side) => units.filter((unit) => !teams.includes(unit) && unit.side === side && unit.gates.some(({ key }) => key === gate.key) && unit.rows.some(({ biz, kind }) => kind === 'matching' && !looseFlows.has(biz)));
  const isAt = (gate, side, wanted) => {
    const own = moneyOf(gate, side);
    const paid = paidOf(gate, side);
    if (!paid.length) return own[0] === '' || (own[0] === wanted[0] && (own[1] === null || own[1] === wanted[1]));
    const alone = paid.filter((unit) => unit.gates.length === 1);
    return [...paid.map((unit) => [unit.cur, unit.own]), ...(alone.length ? [[alone[0].cur, total(alone.map((unit) => unit.own))]] : []), ...(alone.length < paid.length ? [own] : [])].some((money) => isSame(money, wanted));
  };
  const fits = (gate, row, side) => isAt(gate, otherSide(side), moneyOf(row, otherSide(side)));
  // 几笔合起来才是这张（这几张）网关单的，一笔自己的金额不能拿去说。
  const isPart = (item) => {
    const [gates, own] = [gatesOf(item), ownOf(item)];
    return gates.length > 0 && ![...gates.map((gate) => moneyOf(gate, item.side)), sumOf(gates, item.side)].some((money) => isSame(money, own)) && new Set(gates.flatMap((gate) => paidOf(gate, item.side))).size > 1;
  };
  // 不能说没有：自己的金额与平盘单这一边相同、又没有配上的一笔。第②步待确认的另外点名。没有归成一笔的才逐行看：归成了的，几行也许要合起来才是一笔，由 isMatch 看。
  const isLoose = (item, row, isNamed) => item.ch === row.ch && (looseFlows.has(item.biz) || (item.kind === 'pending' && !isNamed));
  const isHere = (unit, row, side, isNamed) => unit.side === side && isSame([unit.cur, unit.own], moneyOf(row, side)) && !unit.rows.some(({ biz }) => paired.has(biz)) && unit.rows.some((item) => isLoose(item, row, isNamed));
  // 自己的金额不同，它（合并账单看整笔）对着的一张网关单四个值（知道的）与平盘单相同的，也不能说没有；含手续费的金额就等于其中几张的，只看那几张。
  // 同一笔合并账单里，这个渠道待确认的一行也对着那张网关单的，已经由它点名了。
  const isOnGate = (item, row, side, isNamed) => {
    if (item.side !== side || !isLoose(item, row, isNamed)) return false;
    const whole = wholeOf(item);
    const same = whole.gates.filter((gate) => isSame(moneyOf(gate, side), [whole.cur, whole.fee]));
    const named = new Set(isNamed ? whole.rows.filter(({ ch, kind }) => ch === row.ch && kind === 'pending').flatMap((mine) => gatesOf(mine).map(({ key }) => key)) : []);
    return (same.length ? same : whole.gates).some((gate) => !named.has(gate.key) && isSame(moneyOf(gate, side), moneyOf(row, side)) && isLikely(moneyOf(gate, otherSide(side)), moneyOf(row, otherSide(side))));
  };
  // 哪张网关单的金额都不等于它的，几张合起来与平盘单的这一边相同、另一边知道的也相同的，也算到了。
  // 合并账单各行对着的网关单不同的，整笔对着的那几张、这一行自己的那几张都可以合；归在共用流水的一组里的，看整组的几张，这一笔正好是它那几张的合计时也看它那几张。
  const isSumOf = (item, gates, row, side) => item.ch === row.ch && item.side === side && item.cur === row[`${side}_cur`] && gates.length > 1 && !wholeOf(item).gates.some((gate) => isSame(moneyOf(gate, side), [item.cur, wholeOf(item).fee])) && isSame(sumOf(gates, side), moneyOf(row, side));
  const isLike = (gates, row, side) => sumOf(gates, otherSide(side)).every((value, at) => !value || value === moneyOf(row, otherSide(side))[at]);
  const noteAt = new Map(flowNotes.map(({ biz, note }) => [biz, note]));
  const isSettled = ({ biz }) => !looseFlows.has(biz) && !(noteAt.get(biz) || '').includes('共用流水'); // 已经归给某一张单了，不能再拿去说几张合起来的
  const groupOf = (item) => { const said = noteAt.get(item.biz); return flowNotes.filter((mine) => mine.side === item.side && mine.note === said).flatMap((mine) => wholeOf(byBiz.get(mine.biz)).gates); };
  const sumsFor = (item) => {
    const whole = wholeOf(item);
    if (looseFlows.has(item.biz)) return [whole.gates, gatesOf(item)];
    return [[...new Map(groupOf(item).map((gate) => [gate.key, gate])).values()], ...(isSame(sumOf(whole.gates, item.side), [item.cur, whole.fee]) ? [whole.gates] : [])];
  };
  const isSum = (item, row, side) => item.kind === 'matching' && !isSettled(item) && item.cur !== '' && item.amt !== null && sumsFor(item).some((gates) => isSumOf(item, gates, row, side) && isLike(gates, row, side));
  const isAlone = (item) => (billOf.has(item.biz) ? apart.some(({ rows }) => rows.length === 1 && rows[0].biz === item.biz) : looseFlows.has(item.biz) || !isPart(item)); // 可以拿这一行自己的金额来说
  const isMatch = (item, row, side) => item.ch === row.ch && item.kind === 'matching' && item.side === side && item.cur !== '' && item.amt !== null && isAlone(item) && isSame(ownOf(item), moneyOf(row, side)) && (item.link === '' || mineOf(item).some((gate) => fits(gate, row, side)));
  const namesOf = (text) => text.replace(/ 等 \d+ 个$/, '').split('、').map((name) => name.replace(/^(流水|平盘单) /, ''));
  const isPaired = (no, names) => names.every((name) => pairs.some((pair) => (pair.no || pair.order) === no && pair.flow === name)); // 两边都配了的，点名时写在一起

  const wrong = [];
  const check = (isTrue, text) => { if (!isTrue) wrong.push(text); };
  let marks = 0;
  const mark = (kind) => { if (!NOTE_KINDS.includes(kind)) throw new Error(`NOTE_KINDS 里没有「${kind}」`); marks += 1; seen.add(kind); };

  // —— 点名 ——
  // 说明里写的「USD 100」；空着的写成（币种为空）（金额为空），只知道币种的只写币种。
  const moneyIn = (text) => { const [cur, amt] = text.split(' '); return [cur === '（币种为空）' ? '' : cur, amt === undefined || amt === '（金额为空）' ? null : amt]; };
  // 「F1 等 2 行、F3 等 4 个」拆成一个个名字；写不全的 isCut。
  const listOf = (text) => ({ isCut: / 等( \d+ 个)?$|，还有别的$/.test(text.replace(/ 等 \d+ 行$/, '')), names: text.trim().replace(/，还有别的$/, '').replace(/ 等( \d+ 个)?$/, '').split('、').map((name) => { const [, biz, count] = name.match(/^(?:流水 )?(\S+?)(?: 等 (\d+) 行)?$/) || [null, name]; return { biz, count: Number(count || 1) }; }) });
  // 点名的一笔（F1、F1 等 2 行）可以是哪几笔：这一行自己，合并账单的整笔、可以单独说的几行，与网关单对不上的几行，合成一笔、正好付清几张网关单的几行。
  const allGates = [...new Map([...links.values()].flat().map((gate) => [gate.key, gate])).values()];
  const joinedOf = (side) => {
    const seenUnits = new Set();
    return allGates.flatMap((gate) => {
      // 由共同的网关单连着的几笔，任意几笔合起来正好等于其中一张、或它们对着的几张的合计。
      const group = [];
      const visit = (unit) => { if (seenUnits.has(unit.rows[0].biz)) return; seenUnits.add(unit.rows[0].biz); group.push(unit); unit.gates.forEach((mine) => paidOf(mine, side).forEach(visit)); };
      paidOf(gate, side).forEach(visit);
      const picks = group.length > 8 ? [group] : Array.from({ length: 2 ** group.length }, (_item, mask) => group.filter((_unit, at) => mask & (1 << at)));
      return picks.filter((list) => list.length > 1).map((list) => unitOf(list.flatMap(({ rows }) => rows))).filter((unit) => [...unit.gates.map((mine) => moneyOf(mine, side)), sumOf(unit.gates, side)].some((money) => isSame(money, [unit.cur, unit.fee])));
    });
  };
  const joined = ['sell', 'buy'].flatMap(joinedOf);
  const groups = [...units, ...apart, ...settled, ...joined];
  const groupsAt = ({ biz, count }) => groups.filter((unit) => unit.rows.length === count && unit.rows.some((row) => row.biz === biz));
  // 一笔的另一边：合并账单按整笔取，点名的只是其中几行也一样。那一边已经有流水的，也可以是那几笔实际的金额。
  const paidAt = (gates, side) => gates.flatMap((gate) => { const paid = paidOf(gate, side); const alone = paid.filter((unit) => unit.gates.length === 1); return [...paid.map((unit) => [unit.cur, unit.own]), ...(alone.length > 1 ? [[alone[0].cur, total(alone.map((unit) => unit.own))]] : [])]; });
  // 几张网关单合起来的一边，已经有流水的按实际的算；多出来的那一行（可能重复）不算。
  const repeats = new Set(flowNotes.filter(({ reason }) => reason === 'repeat').map(({ biz }) => biz));
  const actualSum = (gates, side) => {
    const list = gates.map((gate) => { const alone = paidOf(gate, side).filter((unit) => unit.gates.length === 1 && !unit.rows.some(({ biz }) => repeats.has(biz))); return alone.length ? [alone[0].cur, total(alone.map((unit) => unit.own))] : moneyOf(gate, side); });
    return list.every(([cur, amt]) => cur === list[0][0] && amt !== null) ? [list[0][0], total(list.map(([, amt]) => amt))] : UNKNOWN;
  };
  const facesAt = (unit) => {
    const whole = wholeOf(unit.rows[0]);
    return [...(unit.rows.length > whole.rows.length ? facing(unit) : [...facing(whole), ...unit.rows.flatMap((mine) => facing(whole, gatesOf(mine)))]), ...paidAt(unit.gates, otherSide(unit.side)), ...(unit.gates.length > 1 ? [actualSum(unit.gates, otherSide(unit.side))] : [])];
  };
  const KINDS = { '第①步已经销账': 'written-off', '第①步的全量表里以前已经处理过': 'processed' };
  const gateNamed = (gates, nos, isCut) => gates.filter((gate) => isCut || nos.some(({ biz }) => biz === gate.order_no));
  // 「币种金额相同的有（网关单 A，它的）流水 F1，不能自动配：…」：每一行都没有配上、原因就是它那一行写的、四个值（知道的）与平盘单相同。
  function checkSame(text, row, side, part) {
    const [, gateText, flowText, why, label] = part.match(/^(?:网关单 ([^；，]+?)，它的)?流水 ([^；，]+?(?:，还有别的)?)，(不能自动配：([^；]+)|第①步[^；]+)$/) || [];
    if (!why) return check(false, `${text} ⇒ 不认得的写法：${part}`);
    mark(gateText ? '币种金额相同：网关单的' : '币种金额相同：流水自己的');
    const [own, other] = [moneyOf(row, side), moneyOf(row, otherSide(side))];
    const isTotal = Boolean(gateText?.endsWith('的合计'));
    const nos = gateText && listOf(gateText.replace(/ ?的合计$/, ''));
    const isRight = (name) => {
      const item = byBiz.get(name.biz);
      if (!item || paired.has(item.biz) || item.ch !== row.ch || item.side !== side || (label ? REASON_LABELS[reasonAt.get(item.biz)] !== label : KINDS[why] !== item.kind)) return false;
      if (!gateText) return groupsAt(name).some((unit) => isSame([unit.cur, unit.own], own) && facesAt(unit).some((money) => isLikely(money, other)));
      const lists = [wholeOf(item).gates, gatesOf(item)];
      if (isTotal) return lists.some((gates) => gates.length > 1 && gateNamed(gates, nos.names, nos.isCut).length === gates.length && isSame(sumOf(gates, side), own) && isLikely(sumOf(gates, otherSide(side)), other));
      return gateNamed(lists[0], nos.names, nos.isCut).some((gate) => isSame(moneyOf(gate, side), own) && isLikely(moneyOf(gate, otherSide(side)), other));
    };
    return check(listOf(flowText).names.every(isRight), `${text} ⇒ 说得不对：${part}`);
  }
  // 上面几句以后写了「还有别的没有列出」：真的另有不能自动配的、或第①步处理过的一行（待确认的那一句后面，另有待确认的一行），与平盘单这一边相同而没有点名。
  function checkRest(text, row, side, parts, isPending) {
    mark(isPending ? '待确认的：还有别的' : '币种金额相同：还有别的');
    const named = new Set(parts.flatMap((part) => [...part.matchAll(isPending ? /流水 ([^；，]+?)(?:，对着的| ?与它相同)/g : /流水 ([^；，]+)，/g)]).flatMap(([, names]) => listOf(names.replace(/（[^）]*）/g, '')).names).map(({ biz }) => biz));
    const own = moneyOf(row, side);
    const isAlso = (item) => item.ch === row.ch && item.side === side && !paired.has(item.biz) && !named.has(item.biz) && (isPending ? item.kind === 'pending' : Object.values(KINDS).includes(item.kind) || reasonAt.has(item.biz))
      && groups.some((unit) => unit.rows.includes(item) && !unit.rows.some(({ biz }) => named.has(biz)) && (isSame([unit.cur, unit.own], own) || unit.gates.some((gate) => isSame(moneyOf(gate, side), own))));
    return check(flows.some(isAlso), `${text} ⇒ 其实都列出来了`);
  }
  // 平盘单的另一边由调拨单配着的（holders 是那几张的键），这一边点名的币种金额相同的流水只能是没有网关单的，或这几张调拨单自己的。
  function checkHeld(text, holders, line) {
    const [, names] = /(?:^|：)币种金额相同的流水 (.+?) ?配给了/.exec(line) || /^流水 (\S+?)(?: 等 \d+ 行)? ?的币种金额相同，/.exec(line) || /^(?:币种金额相同的有)?(?:网关单 [^；，]+?，它的)?流水 ([^；，]+?)，(?:不能自动配：|第①步)/.exec(line) || /^第②步还没确认资金性质的流水 (.+?)(?:，对着的| ?与它相同)/.exec(line) || [];
    if (!names) return;
    mark('另一边由调拨单配着');
    check(listOf(names.replace(/（[^）]*）/g, '')).names.every(({ biz }) => { const gates = gatesOf(byBiz.get(biz)); return !gates.length || gates.some(({ key }) => holders.has(key)); }), `${text} ⇒ 是别的网关单的：${names}`);
  }
  // 「第②步还没确认资金性质的流水 F1 与它相同」「…流水 F1（USD 50），对着的网关单 A 与它相同」。
  function checkWaiting(text, row, side, part) {
    const linked = part.match(/^第②步还没确认资金性质的流水 (.+?)，对着的网关单 (.+?) ?与它相同$/);
    const [own, other] = [moneyOf(row, side), moneyOf(row, otherSide(side))];
    const isWaiting = (item) => item && item.kind === 'pending' && item.ch === row.ch && item.side === side;
    if (linked) {
      mark('待确认的：网关单的');
      const nos = listOf(linked[2]);
      return check(linked[1].replace(/ 等( \d+ 个)?$/, '').split('、').every((name) => {
        const [, biz, cur, amt] = name.match(/^(\S+?)(?: 等 \d+ 行)?（(\S+) (\S+)）$/) || [];
        const item = byBiz.get(biz);
        return isWaiting(item) && [unitOf([item]), ...groups].some((unit) => unit.rows.includes(item) && isSame([unit.cur, unit.own], [cur, amt])) && gateNamed(wholeOf(item).gates, nos.names, nos.isCut).some((gate) => isSame(moneyOf(gate, side), own) && isLikely(moneyOf(gate, otherSide(side)), other));
      }), `${text} ⇒ 说得不对：${part}`);
    }
    mark('待确认的：流水自己的');
    const [, names] = part.match(/^第②步还没确认资金性质的流水 (.+?) ?与它相同$/) || [];
    return check(Boolean(names) && listOf(names).names.every((name) => isWaiting(byBiz.get(name.biz)) && groupsAt(name).some((unit) => isSame([unit.cur, unit.own], own) && facesAt(unit).some((money) => isLikely(money, other)))), `${text} ⇒ 说得不对：${part}`);
  }
  // 手续费：这一笔自己的，同一张网关单里这一边同币种的别的流水的，整组合起来的。
  const feeOf = (unit) => (unit.fee === '' ? null : total([unit.fee, -Number(unit.amt)]));
  const feesNear = (unit) => { const keys = new Set(unit.gates.map(({ key }) => key)); const near = valid.filter((mine) => mine.side === unit.side && mine.cur === unit.cur && gatesOf(mine).some(({ key }) => keys.has(key))); return new Set([unit, ...near.map((mine) => unitOf([mine])), unitOf(near.length ? near : unit.rows)].map(feeOf).filter((fee) => fee !== null && fee !== '0').map((fee) => String(Math.abs(Number(fee))))); };
  const gapOf = (left, right) => String(round(Math.abs(Number(left) - Number(right))));
  const thingOf = (name) => {
    const shared = name.match(/^网关单 (\S+?)（流水 (\S+?)(?: 等 \d+ 行)? ?由几张单共用）$/);
    if (shared) return { gate: shared[1], item: byBiz.get(shared[2]) };
    const sum = name.match(/^网关单 (.+?) ?的合计$/);
    if (sum) return { sum: listOf(sum[1]) };
    const [, flowName] = name.match(/^流水 (.+)$/) || [];
    return { flow: flowName && listOf(flowName).names[0] };
  };
  // 写着这几个单号的几张网关单；同一个单号不止一张的，各种取法都算。
  const gatesOfNames = (nos) => nos.reduce((lists, no) => lists.flatMap((list) => allGates.filter((gate) => gate.order_no === no).map((gate) => [...list, gate])), [[]]);
  // 点名的（流水、网关单、几张网关单的合计）这一边正好是 money；另一边由 isOther 看。
  function isThing(name, row, side, money, isOther) {
    const { gate, item, sum, flow } = thingOf(name);
    if (gate) return Boolean(item) && item.ch === row.ch && item.side === side && !paired.has(item.biz) && groupOf(item).concat(wholeOf(item).gates).some((mine) => mine.order_no === gate && isAt(mine, side, money) && isOther([moneyOf(mine, otherSide(side)), ...paidAt([mine], otherSide(side))]));
    if (sum) return sum.isCut || gatesOfNames(sum.names.map(({ biz }) => biz)).some((gates) => [sumOf(gates, side), actualSum(gates, side)].some((own) => isSame(own, money)) && isOther([sumOf(gates, otherSide(side)), actualSum(gates, otherSide(side))]));
    return Boolean(flow) && groupsAt(flow).some((unit) => unit.side === side && unit.rows.every((mine) => mine.ch === row.ch && !paired.has(mine.biz)) && isSame([unit.cur, unit.own], money) && isOther(facesAt(unit)));
  }
  // 平盘单那头「最接近的是…」「…相同，但它对着的…是…」；流水那头「平盘单 N1 …」。
  function checkNear(text, row, side, part) {
    const near = part.match(/^最接近的是(.+?)：(卖出|买入) (\S+) (\S+)，与 (\S+) (\S+) 差 ([\d.]+)(，正好是手续费)?$/);
    if (near) {
      mark('最接近的流水或网关单');
      const [, name, label, cur, amt, ownCur, ownAmt, gap, isFee] = near;
      check(label === LABELS[side] && isSame([ownCur, ownAmt], moneyOf(row, side)) && cur === ownCur && gap !== '0' && gapOf(amt, ownAmt) === gap && isThing(name, row, side, [cur, amt], (list) => list.some((money) => isLikely(money, moneyOf(row, otherSide(side))))), `${text} ⇒ 说得不对：${part}`);
      const { flow, item } = thingOf(name);
      const fees = [...(flow ? groupsAt(flow) : item ? [wholeOf(item)] : [])].map(feesNear);
      if (fees.length) check(isFee ? fees.some((set) => set.has(gap)) : !groupsAt(flow || { biz: item.biz, count: 1 }).some((unit) => unit.gates.length < 2 && isSame([unit.cur, unit.own], [cur, amt]) && feeOf(unit) !== null && String(Math.abs(Number(feeOf(unit)))) === gap), `${text} ⇒ 是不是手续费不对：${part}`);
      return;
    }
    const half = part.match(/^(.+?) ?的(卖出|买入)相同，但它对着的(卖出|买入)是 (.+)$/);
    if (!half) return;
    mark('这一边相同、另一边不同');
    const others = half[4].split(' 或 ').map(moneyIn);
    check(half[2] === LABELS[side] && half[3] === LABELS[otherSide(side)] && others.every((money) => !isSame(money, moneyOf(row, otherSide(side)))) && isThing(half[1], row, side, moneyOf(row, side), (list) => others.every((money) => list.some((mine) => isSame(mine, money)))), `${text} ⇒ 说得不对：${part}`);
  }
  // 一笔流水与一张平盘单四个值（知道的）都相同。
  const isAlike = (unit, row) => unit.rows.every(({ ch }) => ch === row.ch) && isSame([unit.cur, unit.own], moneyOf(row, unit.side)) && facesAt(unit).some((money) => isLikely(money, moneyOf(row, otherSide(unit.side))));
  // 共用流水、整组没有配上的：点名的那张单确实没有四个值相同的平盘单，合计也是。
  function checkGroup(text, ch, part) {
    const group = part.match(/(?:^|但 |（)(?:网关单 )?([^；，（：]+?) ?共用流水，要整组都配上：(.+)$/);
    if (!group) return;
    const has = (sell, buy) => orders.some((row) => row.ch === ch && isSame(moneyOf(row, 'sell'), sell) && isSame(moneyOf(row, 'buy'), buy));
    const nos = listOf(group[1]);
    const [, no, ...four] = group[2].match(/^(\S+) 没有卖出 (\S+) (\S+?)、买入 (\S+) (\S+) 的平盘单/) || [];
    if (no) {
      mark('共用流水：有一张没有平盘单');
      check((nos.isCut || nos.names.some(({ biz }) => biz === no)) && !has(four.slice(0, 2), four.slice(2)) && allGates.some((gate) => gate.order_no === no && isAt(gate, 'sell', four.slice(0, 2)) && isAt(gate, 'buy', four.slice(2))), `${text} ⇒ 说得不对：${no}`);
    }
    const [, ...all] = group[2].match(/；也没有合计卖出 (\S+) (\S+?)、买入 (\S+) (\S+) 的平盘单/) || [];
    if (all.length) {
      mark('共用流水：合计也没有平盘单');
      check(!has(all.slice(0, 2), all.slice(2)), `${text} ⇒ 说得不对：合计`);
    }
  }
  const isClean = (note) => !/undefined|null|NaN|\[object|[\u4e00-\u9fff] +[\u4e00-\u9fff]/.test(note);
  for (const { biz, side, reason, note } of query('SELECT o.biz_id AS biz, g.side, g.reason, g.note FROM order_gaps g JOIN orders o ON o.seq = g.oseq WHERE g.active = 1')) {
    const text = `平盘单 ${biz} ${side} ${reason}：${note}`;
    const before = marks;
    const row = orders.find((item) => item.biz === biz);
    check((note !== '' || reason === 'invalid') && isClean(note), text);
    if (/^没有(卖出|买入) \S+ \S+（/.test(note)) { mark('没有这样的流水'); check(!valid.some((item) => (isMatch(item, row, side) || isSum(item, row, side) || isOnGate(item, row, side, note.includes('；第②步'))) && !paired.has(item.biz)) && ![...units, ...apart].some((unit) => isHere(unit, row, side, note.includes('；第②步'))), `${text} ⇒ 有没配上的`); }
    const summed = note.match(/^币种金额相同的有网关单 (\S+?)(?: 等 (\d+) 个)?(?: 的|的)合计，它的流水 (\S+?)(?: 等 \d+ 个)?，/);
    if (summed) {
      mark('几张网关单合起来才相同的流水');
      const [nos, count] = [summed[1].split('、'), Number(summed[2] || 0)];
      check(summed[3].split('、').every((name) => { const item = flows.find((entry) => entry.biz === name); return !paired.has(name) && item.kind === 'matching' && [wholeOf(item).gates, gatesOf(item)].some((gates) => { const own = new Set(gates.map(({ order_no: no }) => no)); return isSumOf(item, gates, row, side) && isLike(gates, row, side) && nos.every((no) => own.has(no)) && (count || nos.length) === own.size; }); }), `${text} ⇒ 说得不对`);
    }
    // 只有这一边相同的：点名的那一笔（或它那张网关单、几张的合计）这一边相同，写出来的另一边也要是它的，而且真的不同。
    const half = note.match(/^(卖出|买入)相同的有(?:网关单 ([^；]+?)，它的)?流水 (\S+?)(?: 等 (\d+) 行)?，.+，(网关单上|几张网关单)的(?:卖出|买入)(?:(币种不同)|是 (\S+)，(?:有的)?没有金额|(合计)?是 (\S+) (\S+?))(?:；|$)/);
    if (half) {
      mark(half[6] ? '另一边币种不同' : half[5] === '几张网关单' ? '另一边是几张的合计' : '只有这一边相同的流水');
      const [item, count, others] = [byBiz.get(half[3]), Number(half[4] || 1), half[6] ? MIXED : half[7] ? [half[7], null] : half.slice(9, 11)];
      const isTotal = Boolean(half[2]?.endsWith('的合计'));
      const named = (half[2] ? [unitOf([item])] : [...units, ...apart, ...settled]).filter((unit) => unit.rows.length === count && unit.rows.includes(item));
      const whole = wholeOf(item);
      const sides = (unit) => (isTotal ? [whole.gates, gatesOf(item)].map((gates) => [sumOf(gates, side), [sumOf(gates, otherSide(side))]]) : half[2] ? whole.gates.filter((gate) => gate.order_no === half[2]).map((gate) => [moneyOf(gate, side), [moneyOf(gate, otherSide(side))]])
        : [[[unit.cur, unit.own], unit.rows.length > whole.rows.length ? facing(unit) : [...facing(whole), ...unit.rows.flatMap((mine) => facing(whole, gatesOf(mine)))]]]);
      check(item.side === side && item.ch === row.ch && !paired.has(item.biz) && !isSame(others, moneyOf(row, otherSide(side))) && named.flatMap(sides).some(([own, list]) => isSame(own, moneyOf(row, side)) && list.some((money) => isSame(money, others))), `${text} ⇒ 说得不对`);
    }
    // 共用流水、整组没有配上的：点名的那一行对着写出来的那张单（或那几张的合计），四个值与平盘单相同；写着几张的买入币种不同的，这一边的合计真的相同、另一边真的合不成。
    const gatesNamed = (nos) => { const names = nos.split('、'); const found = [...links.values()].flat().filter((gate) => names.includes(gate.order_no)); return [...new Map(found.map((gate) => [gate.key, gate])).values()]; };
    const inBlock = note.match(/^对得上的有流水 (\S+?)(?: 等 \d+ 行)?（网关单 ([^）]+?)( ?的合计)?），但 .+?共用流水，要整组都配上：/);
    if (inBlock) {
      mark(inBlock[3] ? '共用流水：几张的合计' : '共用流水：其中一张');
      const [item, gates] = [byBiz.get(inBlock[1]), gatesNamed(inBlock[2])];
      const own = new Set(groupOf(item).map(({ key }) => key)); // 整组写着同一句
      check(!paired.has(item.biz) && item.ch === row.ch && item.side === side && (/ 等 \d+ 个$/.test(inBlock[2]) || (gates.length > 0 && (inBlock[3] ? isSame(sumOf(gates, side), moneyOf(row, side)) : own.has(gates[0].key) && isAt(gates[0], side, moneyOf(row, side)) && fits(gates[0], row, side)))), `${text} ⇒ 说得不对`);
    }
    const mixed = note.match(/^网关单 (\S+?)(?: 等 \d+ 个)?的合计的(?:卖出|买入)相同，但几张网关单的(?:卖出|买入)币种不同/) || note.match(/^网关单 (\S+?) 的合计的(?:卖出|买入)相同，但几张网关单的(?:卖出|买入)币种不同/);
    if (mixed) {
      mark('共用流水：另一边币种不同');
      const gates = gatesNamed(mixed[1]);
      if (!/ 等 \d+ 个/.test(note.split('的合计')[0])) check(gates.length > 1 && isSame(sumOf(gates, side), moneyOf(row, side)) && sumOf(gates, otherSide(side)) === MIXED, `${text} ⇒ 说得不对`);
    }
    const given = note.match(/^币种金额相同的流水 (.+?) ?配给了平盘单 (\S+)$/);
    if (given) { mark('流水配给了别的'); check(isPaired(given[2], namesOf(given[1])), `${text} ⇒ 没有配给它`); }
    // 一句句看：「；」隔开的几句各说各的；共用流水的那一句里还有「；」，留给 checkGroup 整句看。
    const held = pairs.filter((pair) => pair.order === biz && pair.side === otherSide(side)).flatMap((pair) => gatesOf(byBiz.get(pair.flow))).map(({ key }) => key).filter((key) => key.startsWith(TRANSFER));
    const lines = (/共用流水，/.test(note) ? note.slice(0, note.search(/(?:；|^)[^；]*共用流水，/)) : note).split('；');
    const at = lines.findIndex((line) => line.startsWith('币种金额相同的有') && !line.startsWith('币种金额相同的有平盘单'));
    lines.forEach((line, index) => {
      if (held.length && !/^字段规则第/.test(note)) checkHeld(text, new Set(held), line);
      const isAfterPending = line === REST && (lines[index - 1] || '').startsWith('第②步还没确认');
      if (line.startsWith('第②步还没确认')) checkWaiting(text, row, side, line);
      else if (isAfterPending) checkRest(text, row, side, lines.filter((item) => item.startsWith('第②步还没确认')), true);
      else if (at >= 0 && index >= at && line === REST) checkRest(text, row, side, lines.slice(at, index), false);
      else if (at >= 0 && index >= at) checkSame(text, row, side, line.replace(/^币种金额相同的有/, ''));
      else checkNear(text, row, side, line.replace(/^字段规则第 \S+ 组有流水 .+?指到它：/, ''));
      // 「流水 F1 的币种金额相同，晚 20 天…」：没配成另有原因，四个值是相同的。
      const [, alike, count] = line.match(/(?:^|：)流水 (\S+?)(?: 等 (\d+) 行)? ?的币种金额相同，/) || [];
      if (alike) { mark('币种金额相同的流水'); check(groupsAt({ biz: alike, count: Number(count || 1) }).some((unit) => unit.side === side && isAlike(unit, row)), `${text} ⇒ 其实不同`); }
      const rest = alike && /只比得了一边，(候选的几张平盘单另一边各不相同，分不出是哪张|还有别的流水也对得上，分不出该配给哪一笔)$/.exec(line);
      if (rest) {
        const same = orders.filter((mine) => mine.ch === row.ch && isSame(moneyOf(mine, side), moneyOf(row, side)));
        const rivals = flows.filter((mine) => mine.ch === row.ch && mine.side === side && mine.cur === row[`${side}_cur`]);
        check(rest[1].startsWith('候选') ? new Set(same.map((mine) => moneyOf(mine, otherSide(side)).join(' '))).size > 1 : rivals.length > 1, `${text} ⇒ 说得不对`);
      }
    });
    checkGroup(text, row.ch, note);
    if (marks === before) seen.miss?.('平盘单', reason, note);
  }
  for (const { biz, side, reason, note } of flowNotes) {
    const text = `流水 ${biz} ${reason}：${note}`;
    const before = marks;
    const item = flows.find((row) => row.biz === biz);
    check((note !== '' || reason === 'invalid') && isClean(note), text);
    const several = note.match(/^没有网关单能给出另一边的金额，只比得了(?:卖出|买入)；(.+?) ?(的另一边各不相同，流水又不够每张都配上|还有别的流水也对得上，分不出该配给哪一笔)$/);
    if (several) {
      mark('候选的几张平盘单');
      const isMixed = several[2].startsWith('的另一边');
      const names = namesOf(several[1]);
      const others = names.flatMap((no) => orders.filter((row) => row.ch === item.ch && row.no === no).map((row) => moneyOf(row, otherSide(side)).join(' ')));
      const all = orders.filter((row) => row.ch === item.ch && names.some((no) => orders.some((mine) => mine.ch === item.ch && mine.no === no && isSame(moneyOf(mine, side), moneyOf(row, side))))).map((row) => moneyOf(row, otherSide(side)).join(' '));
      check(others.length >= names.length && (/ 等 \d+ 个$/.test(several[1]) ? new Set(isMixed ? all : others).size > 1 === isMixed : isMixed === new Set(others).size > 1), `${text} ⇒ 说得不对`);
    }
    const none = note.match(/^没有(卖出|买入) (\S+) (\S+?)(?:、(?:卖出|买入) (.+?))? 的平盘单$/);
    if (none) {
      mark('没有这样的平盘单');
      const others = none[4] ? none[4].split(' 或 ').map((money) => money.split(' ')) : [];
      check(!orders.some((row) => row.ch === item.ch && isSame(moneyOf(row, side), [none[2], none[3]]) && (!others.length || others.some(([cur, amt]) => row[`${otherSide(side)}_cur`] === cur && (!amt || row[`${otherSide(side)}_amt`] === amt)))), `${text} ⇒ 其实有`);
    }
    // 与网关单对不上的：写着同一句的那几行、点名的那几张单，合计、差额、是不是差在手续费上，都要算得回来。
    const apart = reason === 'gateway-mismatch' && note.match(/^网关单 (.+?)(?:(?: 共 (\d+) 张| 等 (\d+) 张)，合计)? (\S+) (\S+)，(\d+) 行流水合计 (\S+) (\S+?)(?:（已加手续费，发生额 (\S+?)）)?，差 (-?[\d.]+)(，差的是手续费)?(?:；流水 (\S+?)(?: 等 (\d+) 行)? ?的发生额等于网关单 (\S+)，差的是手续费)?$/);
    // 有一行手续费认不出的，只写发生额的合计；没有金额可比的、几张单都另有流水的，不写差多少。别的写法一概不认，免得漏了核对。
    const vague = reason === 'gateway-mismatch' && note.match(/^网关单 .+? (\S+) (\S+)，(\d+) 行流水发生额合计 (\S+) (\S+)，其中 (\d+) 行的 Extra Fee 认不出，或加上后为负，合计不了(，差的是手续费)?(?:；流水 (\S+?)(?: 等 (\d+) 行)? ?的发生额等于网关单 (\S+)，差的是手续费)?$/);
    if (vague) {
      const [, cur, wanted, count, flowCur, gross, broken, isFee, feeOnly, feeRows, feeGate] = vague;
      mark('与网关单对不上：手续费认不出');
      const same = flowNotes.filter((row) => row.note === note && row.side === side && row.ch === item.ch);
      check(Boolean(isFee) === (cur === flowCur && gross === wanted) && Number(broken) > 0 && Number(broken) <= Number(count), `${text} ⇒ 是不是手续费不对`);
      if (same.length === Number(count)) check(total(same.map((row) => row.amt)) === gross && same.filter((row) => row.fee === '').length === Number(broken), `${text} ⇒ 几行加起来不对`);
      const unit = feeOnly && wholeOf(byBiz.get(feeOnly));
      if (feeOnly) check(!isFee && unit.rows.length === Number(feeRows || 1) && unit.gates.some((gate) => gate.order_no === feeGate && isSame(moneyOf(gate, side), [unit.cur, unit.amt]) && unit.fee !== unit.amt), `${text} ⇒ 点名的那一笔不对`);
    }
    // 一笔（单独一行、合并账单的整笔）与一张网关单发生额相等，只差手续费。
    const isFeeOnly = (unit, gate) => isSame(moneyOf(gate, side), [unit.cur, unit.amt]) && unit.fee !== '' && unit.fee !== unit.amt;
    const unknown = reason === 'gateway-mismatch' && !apart && !vague;
    if (unknown) {
      const [, count, cur, paid, plain] = note.match(/，(\d+) 行流水合计 (\S+) ([\d.-]+)(?:（已加手续费，发生额 (\S+?)）)?/) || [];
      const same = flowNotes.filter((row) => row.note === note && row.side === side && row.ch === item.ch);
      // 「网关单 A 没有买入金额，卖出金额 CHF 40 又与流水合计 CHF 42（已加手续费，发生额 40）不等，差的是手续费」
      const [, wantedCur, wanted, flowCur, sum, gross, isFee] = note.match(/没有(?:卖出|买入)金额，(?:卖出|买入)金额 (\S+) (\S+) 又与流水合计 (\S+) ([\d.-]+)(?:（已加手续费，发生额 (\S+?)）)? ?不等(，差的是手续费)?$/) || [];
      if (sum) { mark('网关单没有另一边、这一边又不等'); check(flowCur === item.cur && !isSame([wantedCur, wanted], [flowCur, sum]) && gross !== sum && Boolean(isFee) === (wantedCur === flowCur && gross === wanted) && total(same.map((row) => row.fee)) === sum && total(same.map((row) => row.amt)) === (gross ?? sum), `${text} ⇒ 说得不对`); }
      if (count) { mark('网关单没有金额'); check(cur === item.cur && plain !== paid && (same.length !== Number(count) || (total(same.map((row) => row.fee)) === paid && total(same.map((row) => row.amt)) === (plain ?? paid))), `${text} ⇒ 几行加起来不对`); }
      // 有网关单没有金额、或币种不同而比不了合计的：其中一笔只差手续费的照样要点名；没有点名的，确实一笔都没有。
      const [, isBare, named, rows, no] = note.match(/(核对不了)(?:；流水 (\S+?)(?: 等 (\d+) 行)? ?的发生额等于网关单 (\S+)，差的是手续费)?$/) || [];
      const unit = named && wholeOf(byBiz.get(named));
      if (named) { mark('网关单没有金额：其中一笔只差手续费'); check(unit.rows.length === Number(rows || 1) && unit.gates.some((gate) => gate.order_no === no && isSame(moneyOf(gate, side), [unit.cur, unit.amt]) && unit.fee !== unit.amt), `${text} ⇒ 点名的那一笔不对`); }
      // 只看说明里点到的那几张：同一组里别的单已经归了别的流水。
      const [, listed, isMany] = note.match(/^网关单 (.+?)( 等 \d+ 张)? ?(?:有的)?没有/) || [];
      if (isBare && !named && listed && !isMany && same.length === Number(note.match(/，(\d+) 行流水/)?.[1])) check(!same.some((mine) => gatesOf(mine).some((gate) => listed.split('、').includes(gate.order_no) && isFeeOnly(wholeOf(byBiz.get(mine.biz)), gate))), `${text} ⇒ 有一笔只差手续费，没有写`);
    }
    if (unknown) check(/^网关单 .+?(没有(卖出|买入)金额|有的没有(卖出|买入)金额，或币种不同)，.*核对不了(；流水 .+的发生额等于网关单 \S+，差的是手续费)?$|^网关单 \S+ 没有(卖出|买入)金额，(卖出|买入)金额 .+ 又与流水|^对着的网关单 .+都已有金额相等的流水$|^网关单 .+? (\S+) \S+，\d+ 行流水合计 (?!\5 )\S+ \S+(（已加手续费，发生额 \S+）)?$/.test(note), `${text} ⇒ 不认得的写法`);
    if (apart) {
      const [, nos, few, many, cur, wanted, count, flowCur, paid, plain, gap, isFee, feeOnly, feeRows, feeGate] = apart;
      mark(isFee ? '与网关单差在手续费上' : feeOnly ? '其中一笔只差手续费' : plain ? '与网关单差多少：有手续费' : '与网关单差多少');
      const [names, orderCount] = [nos.split('、'), few || many];
      const same = flowNotes.filter((row) => row.note === note && row.side === side && row.ch === item.ch);
      const own = new Map(same.flatMap(gatesOf).map((gate) => [gate.order_no, gate]));
      check(cur === flowCur && cur === item.cur && same.length <= Number(count) && (orderCount ? Number(orderCount) > 1 : names.length === 1), `${text} ⇒ 币种或个数不对`);
      check(total([paid, gap]) === wanted && gap !== '0', `${text} ⇒ 差额不对`);
      check(plain !== paid && Boolean(isFee) === (plain === wanted), `${text} ⇒ 是不是手续费不对`);
      // 有的行写的是它自己不能自动配的原因，凑不齐的就不逐行加。
      if (same.length === Number(count)) check(total(same.map((row) => row.fee)) === paid && total(same.map((row) => row.amt)) === (plain ?? paid), `${text} ⇒ 几行加起来不对`);
      // 其中一笔（单独一行、合并账单的整笔）只差手续费的要点名；没有点名的，确实一笔都没有。
      const pieceAt = (name) => wholeOf(byBiz.get(name));
      if (feeOnly) check(!isFee && pieceAt(feeOnly).rows.length === Number(feeRows || 1) && pieceAt(feeOnly).gates.some((gate) => gate.order_no === feeGate && isFeeOnly(pieceAt(feeOnly), gate)), `${text} ⇒ 点名的那一笔不对`);
      else if (!isFee && !many) check(!same.some((mine) => gatesOf(mine).some((gate) => names.includes(gate.order_no) && isFeeOnly(pieceAt(mine.biz), gate))), `${text} ⇒ 有一笔只差手续费，没有写`);
      if (names.length === Number(orderCount || 1) && names.every((no) => own.has(no))) check(total(names.map((no) => own.get(no)[`${side}_amt`])) === wanted, `${text} ⇒ 几张单加起来不对`);
    }
    const taken = note.match(/平盘单 (\S+) 的币种金额相同，已经配给流水 ([^。；]+?)$/);
    if (taken) { mark('平盘单配给了别的'); check(isPaired(taken[1], namesOf(taken[2])), `${text} ⇒ 没有配给它`); }
    checkGroup(text, item.ch, note);
    // 多出来的一行：点名的那一笔对着这张网关单，金额就等于它。
    const [, filled, filler, fillerRows] = note.match(/^网关单 (\S+) 已有金额相等的流水 (\S+?)(?: 等 (\d+) 行)?，这一行多出来$/) || [];
    if (filled) { mark('网关单已有金额相等的流水'); check([unitOf([byBiz.get(filler)]), ...groups].some((unit) => unit.rows.length === Number(fillerRows || 1) && unit.rows.includes(byBiz.get(filler)) && unit.side === side && unit.gates.some((gate) => gate.order_no === filled && isSame(moneyOf(gate, side), [unit.cur, unit.fee]))), `${text} ⇒ 金额不等`); }
    // 流水那头点名的平盘单：差多少、另一边差在哪里；「平盘单 N1 的币种金额相同，晚 20 天…」四个值是相同的。
    const mine = groups.filter((unit) => unit.rows.includes(item));
    const [, alike] = note.match(/^(?:另一边配给了平盘单 \S+。)?平盘单 (\S+) 的币种金额相同，/) || [];
    if (alike) { mark('币种金额相同的平盘单'); check(orders.some((row) => row.no === alike && mine.some((unit) => isAlike(unit, row))), `${text} ⇒ 其实不同`); }
    const near = note.match(/^最接近的是平盘单 (\S+)：(卖出|买入) (\S+) (\S+)，与 (\S+) (\S+) 差 ([\d.]+)(，正好是手续费)?/);
    if (near) {
      mark('最接近的平盘单');
      const [, no, label, cur, amt, ownCur, ownAmt, gap, isFee] = near;
      const units = mine.filter((unit) => isSame([unit.cur, unit.own], [ownCur, ownAmt]));
      check(label === LABELS[side] && cur === ownCur && gap !== '0' && gapOf(amt, ownAmt) === gap && units.length > 0 && orders.some((row) => row.ch === item.ch && row.no === no && isSame(moneyOf(row, side), [cur, amt]) && units.some((unit) => facesAt(unit).some((money) => isLikely(money, moneyOf(row, otherSide(side)))))), `${text} ⇒ 说得不对`);
      check(isFee ? units.some((unit) => feesNear(unit).has(gap)) : !units.some((unit) => feeOf(unit) !== null && String(Math.abs(Number(feeOf(unit)))) === gap), `${text} ⇒ 是不是手续费不对`);
    }
    const half = note.match(/^平盘单 (\S+) 的(卖出|买入)相同，但(卖出|买入)是 (\S+) (\S+?)，这笔流水对着的是 ([^；。]+)/);
    if (half) {
      mark('平盘单这一边相同、另一边不同');
      const others = half[6].split(' 或 ').map(moneyIn);
      check(half[2] === LABELS[side] && orders.some((row) => row.ch === item.ch && row.no === half[1] && isSame(moneyOf(row, otherSide(side)), moneyIn(`${half[4]} ${half[5]}`)) && mine.some((unit) => isSame([unit.cur, unit.own], moneyOf(row, side)) && others.every((money) => !isSame(money, moneyIn(`${half[4]} ${half[5]}`)) && facesAt(unit).some((face) => isSame(face, money))))), `${text} ⇒ 说得不对`);
    }
    if (marks === before) seen.miss?.('流水', reason, note);
  }
  return wrong;
}

module.exports = { NOTE_KINDS, checkNotes };
