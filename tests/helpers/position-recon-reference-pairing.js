'use strict';

// 平盘订单销账处理·配对的对照实现（只给测试用）：改成按分区落盘处理之前的整组做法，逐字保留。
// 新做法（src/backend/position-recon/pairing.js 的 pairBucket 与 run-task.js 的落盘分区）须与它逐行得出同样的结果，
// 见 tests/unit/backend/position-recon/pairing-equivalence.test.js。口径变了要两边一起改。
const { W, PAIRABLE_ORDER_TYPES, WRITEOFF_HEADERS, HIT } = require('../../src/backend/position-recon/definitions');
const { compileProfile, extractFeature, compareText } = require('../../src/backend/position-recon/match-rules');

const keyOf = (...parts) => JSON.stringify(parts);

// 自定义规则的一个条件在 a（本行）、b（对方行）之间是否成立。
function conditionHolds(a, b, condition) {
  if (condition.mode === 'currency') return compareText(a.fields[condition.fieldIndex].toUpperCase(), '等于', b.fields[condition.otherIndex].toUpperCase());
  if (condition.mode === 'amount') {
    const left = a.amounts[condition.fieldIndex];
    return left !== null && left === b.amounts[condition.otherIndex];
  }
  return compareText(a.fields[condition.fieldIndex], condition.operator, b.fields[condition.otherIndex]);
}

function pushTo(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}

// rows：buildRowView 的输出，按 seq 升序。config：normalizeConfig 的输出。
// 返回 { outcomes: Map(seq → { hit, rule, pairNo, partnerSeq, writeoffType, linkId }), stats }。
function referencePairRows(rows, { config }) {
  const groups = new Map();
  let participated = 0;
  for (const row of rows) {
    if (!row.participated) continue;
    participated += 1;
    if (!PAIRABLE_ORDER_TYPES.includes(row.orderType) || !row.channel || row.balanceKey === null) continue;
    pushTo(groups, keyOf(row.channel, row.orderType), row);
  }
  const pairs = [];
  for (const members of groups.values()) {
    const { channel, orderType } = members[0];
    const profile = compileProfile(config, channel);
    const backfill = profile.backfill[orderType];
    const linkIndex = WRITEOFF_HEADERS.indexOf(backfill.linkIdField);
    const byOrderNo = new Map();
    const byBalance = new Map();
    for (const row of members) {
      if (row.fields[W.orderNo]) pushTo(byOrderNo, row.fields[W.orderNo], row);
      pushTo(byBalance, row.balanceKey, row);
    }
    const hit = new Set();
    const linkIdOf = (a, b) => (a.seq < b.seq ? a : b).fields[linkIndex];
    const usable = (a, b) => b !== a && !hit.has(b.seq) && linkIdOf(a, b) !== '';
    const balancedWith = (a) => (byBalance.get(a.counterKey) || []).filter((b) => usable(a, b));
    const commit = (a, b, hitType, rule) => {
      hit.add(a.seq); hit.add(b.seq);
      pairs.push({ first: a.seq < b.seq ? a : b, second: a.seq < b.seq ? b : a, hit: hitType, rule,
        writeoffType: backfill.writeoffType, linkId: linkIdOf(a, b) });
    };
    const eachUnhit = (work) => { for (const row of members) if (!hit.has(row.seq)) work(row); };

    eachUnhit((a) => {
      const origin = a.fields[W.originNo];
      if (!origin) return;
      const partner = (byOrderNo.get(origin) || []).find((b) => usable(a, b) && b.balanceKey === a.counterKey);
      if (partner) commit(a, partner, HIT.PRECISE, 'origin');
    });
    if (profile.feature) {
      const { featureValue, sourceIndex, targetIndex, operator } = profile.feature;
      eachUnhit((a) => {
        const value = extractFeature(a.fields[sourceIndex], featureValue);
        if (!value) return;
        const partner = balancedWith(a).find((b) => compareText(b.fields[targetIndex], operator, value));
        if (partner) commit(a, partner, HIT.PRECISE, 'feature');
      });
    }
    if (profile.customGroups.length) {
      eachUnhit((a) => {
        const partner = balancedWith(a).find((b) => profile.customGroups.some((conditions) => conditions
          .every((condition) => conditionHolds(a, b, condition))));
        if (partner) commit(a, partner, HIT.PRECISE, 'custom');
      });
    }
    const tolerance = profile.dateTolerance;
    eachUnhit((a) => {
      let best = null;
      let bestGap = Infinity;
      for (const b of balancedWith(a)) {
        const gap = a.day === null || b.day === null ? null : Math.abs(a.day - b.day);
        if (tolerance !== null && (gap === null || gap > tolerance)) continue;
        const rank = gap === null ? Number.MAX_SAFE_INTEGER : gap;
        if (best === null || rank < bestGap) { best = b; bestGap = rank; }
      }
      if (best) commit(a, best, HIT.FUZZY, 'fuzzy');
    });
  }
  pairs.sort((left, right) => left.first.seq - right.first.seq);
  const outcomes = new Map();
  let precise = 0;
  let fuzzy = 0;
  pairs.forEach((pair, index) => {
    const base = { hit: pair.hit, rule: pair.rule, pairNo: index + 1, writeoffType: pair.writeoffType, linkId: pair.linkId };
    outcomes.set(pair.first.seq, { ...base, partnerSeq: pair.second.seq });
    outcomes.set(pair.second.seq, { ...base, partnerSeq: pair.first.seq });
    if (pair.hit === HIT.PRECISE) precise += 2; else fuzzy += 2;
  });
  return { outcomes, stats: { rows: rows.length, participated, precise, fuzzy, missed: participated - precise - fuzzy, pairs: pairs.length } };
}


module.exports = { referencePairRows };

// 最终销账行、匹配表状态与统计的对照实现：改成整表 SQL 生成之前的逐行做法，只算不写。
// db：结果文件（writeoff_rows、adjustments、statement_rows 已写好）。返回 { final: Map(seq → 行), matching: Map(seq → 状态), stats }。
const { STATEMENT_HEADERS, HIT_LABELS, PROCESS_STATUS, CONFIRM_STATUS } = require('../../src/backend/position-recon/definitions');
const { textOf } = require('../../src/backend/position-recon/cells');
const { applyAdjustments } = require('../../src/backend/position-recon/adjustments');
const { buildRowView } = require('../../src/backend/position-recon/pairing');

function referenceResultTables(db, { confirmed }) {
  const rows = db.prepare('SELECT seq, channel, biz_key AS bizKey, order_no AS orderNo, participated, hit, pair_no AS pairNo, partner_seq AS partnerSeq, '
    + 'writeoff_type AS writeoffType, link_id AS linkId FROM writeoff_rows ORDER BY seq').all();
  const bySeq = new Map(rows.map((row) => [row.seq, row]));
  const outcomes = new Map(rows.filter((row) => row.hit).map((row) => [row.seq, row]));
  const adjustments = db.prepare('SELECT seq, action, writeoff_type AS writeoffType, link_id AS linkId FROM adjustments ORDER BY seq').all();
  const final = applyAdjustments(outcomes, adjustments);
  const channels = new Map();
  const channelStats = (channel) => {
    if (!channels.has(channel)) channels.set(channel, { channel, rows: 0, participated: 0, precise: 0, fuzzy: 0, manual: 0, writtenOff: 0 });
    return channels.get(channel);
  };
  for (const row of rows) {
    const stats = channelStats(row.channel);
    stats.rows += 1;
    stats.participated += row.participated;
  }
  const orderHits = new Map();
  const linkCounts = new Map();
  const finalRows = new Map();
  for (const seq of [...final.keys()].sort((left, right) => left - right)) {
    const item = final.get(seq);
    const source = bySeq.get(seq);
    finalRows.set(seq, { seq, channel: source.channel, orderNo: source.orderNo, hit: item.hit, pairNo: item.pairNo ?? null, writeoffType: item.writeoffType,
      linkId: item.linkId, adjusted: item.adjusted ? 1 : 0 });
    const stats = channelStats(source.channel);
    stats.writtenOff += 1;
    stats[item.hit] += 1;
    linkCounts.set(item.linkId, (linkCounts.get(item.linkId) || 0) + 1);
    if (source.orderNo) {
      const hits = orderHits.get(source.orderNo) || { precise: false, fuzzy: false };
      if (item.hit === HIT.PRECISE) hits.precise = true;
      else if (item.hit === HIT.FUZZY) hits.fuzzy = true;
      orderHits.set(source.orderNo, hits);
    }
  }
  // 该看的行：这个订单号里业务主键与平盘单 BizId 相同的那几行，没有的看这个订单号的全部行。都处理过了、又没有一行是这次销掉的，才是以前已处理。
  const orderRows = Map.groupBy(rows.filter((row) => row.orderNo), (row) => row.orderNo);
  const bizIdIndex = STATEMENT_HEADERS.indexOf('BizId');
  const handledBefore = (orderNo, bizId) => {
    const all = orderRows.get(orderNo) || [];
    const own = all.filter((row) => row.bizKey === bizId);
    const looked = own.length ? own : all;
    return looked.length > 0 && looked.every((row) => finalRows.has(row.seq) || !row.participated) && !looked.some((row) => finalRows.has(row.seq));
  };
  const matching = new Map();
  // 确认状态按整批算：确认后每一行都是已确认，与有没有销账无关。
  const confirmStatus = confirmed ? CONFIRM_STATUS.CONFIRMED : CONFIRM_STATUS.UNCONFIRMED;
  let matchingRows = 0;
  let matchingHit = 0;
  let matchingProcessed = 0;
  for (const row of db.prepare('SELECT seq, channel, order_no AS orderNo, cells FROM statement_rows ORDER BY seq').iterate()) {
    const hits = row.orderNo ? orderHits.get(row.orderNo) : null;
    matchingRows += 1;
    if (row.orderNo && handledBefore(row.orderNo, textOf(JSON.parse(row.cells)[bizIdIndex]))) {
      matchingProcessed += 1;
      matching.set(row.seq, { seq: row.seq, channel: row.channel, processStatus: PROCESS_STATUS.PRIOR, hitLabel: '', confirmStatus });
      continue;
    }
    if (!hits) {
      matching.set(row.seq, { seq: row.seq, channel: row.channel, processStatus: PROCESS_STATUS.PENDING, hitLabel: '', confirmStatus });
      continue;
    }
    matchingHit += 1;
    matching.set(row.seq, { seq: row.seq, channel: row.channel, processStatus: confirmed ? PROCESS_STATUS.WRITTEN_OFF : PROCESS_STATUS.PROCESSED,
      hitLabel: hits.precise ? HIT_LABELS[HIT.PRECISE] : hits.fuzzy ? HIT_LABELS[HIT.FUZZY] : '',
      confirmStatus });
  }
  let unbalancedLinkIds = 0;
  if (adjustments.length) {
    const groups = new Map();
    for (const [seq, item] of final) { const list = groups.get(item.linkId); if (list) list.push(seq); else groups.set(item.linkId, [seq]); }
    const cellsOf = db.prepare('SELECT cells FROM writeoff_rows WHERE seq = ?');
    const view = (seq) => buildRowView({ seq, cells: JSON.parse(cellsOf.get(seq).cells) });
    for (const seqs of groups.values()) {
      if (seqs.length > 2) continue;
      const [first, second] = seqs.map((seq) => outcomes.get(seq));
      if (seqs.length === 2 && seqs.every((seq) => !final.get(seq).adjusted) && first && second && first.partnerSeq === seqs[1]) continue;
      if (seqs.length === 1) { unbalancedLinkIds += 1; continue; }
      const [a, b] = seqs.map(view);
      if (a.balanceKey === null || a.balanceKey !== b.counterKey || a.channel !== b.channel || !a.orderType || a.orderType !== b.orderType) unbalancedLinkIds += 1;
    }
  }
  const perChannel = [...channels.values()].map((stats) => ({ ...stats, missed: stats.participated - stats.writtenOff }));
  const sum = (key) => perChannel.reduce((total, stats) => total + stats[key], 0);
  return { final: finalRows, matching, stats: { rows: rows.length, participated: sum('participated'), writtenOff: final.size, precise: sum('precise'), fuzzy: sum('fuzzy'),
    manual: sum('manual'), missed: sum('participated') - final.size, adjustments: adjustments.length, matchingRows, matchingHit, matchingProcessed,
    sharedLinkIds: [...linkCounts.values()].filter((count) => count > 2).length, unbalancedLinkIds, perChannel } };
}
module.exports.referenceResultTables = referenceResultTables;
