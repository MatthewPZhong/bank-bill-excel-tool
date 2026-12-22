'use strict';

// 平盘对账·由配对结果与调整生成最终销账行与匹配表状态（🔴 资金口径；spec D15、D16、D18、I5、I11）。
// 运行后（confirmed = false，尚无调整）与结果确认时（confirmed = true）各调用一次，对同一份结果文件重算两张表：
//   final_rows     最终销账的行 = 自动命中的行，按调整覆盖 / 新增 / 取消
//   matching_rows  平盘交易对账单每行的状态：按 业务订单号 = 订单号 关联最终销账行；任一行销账即算命中，命中类型精准优先，
//                  只有人工调整新增的行时命中类型留空。命中：已处理（确认后为已销账）；确认后命中行为已确认，其余未确认。
// 统计里的 sharedLinkIds：被两行以上（即不止一对）共用的关联ID 个数。关联ID 取订单号而订单号有重复、或人工调整填了已用过的值时会出现，
//   差错中心会把这些行当成同一组销账，只提示、不拦截。
const { HIT, HIT_LABELS, PROCESS_STATUS, CONFIRM_STATUS } = require('./definitions');
const { applyAdjustments } = require('./adjustments');

function rebuildResultTables(db, { confirmed }) {
  const rows = db.prepare('SELECT seq, channel, order_no AS orderNo, participated, hit, pair_no AS pairNo, partner_seq AS partnerSeq, '
    + 'writeoff_type AS writeoffType, link_id AS linkId FROM writeoff_rows ORDER BY seq').all();
  const bySeq = new Map(rows.map((row) => [row.seq, row]));
  const outcomes = new Map(rows.filter((row) => row.hit).map((row) => [row.seq, row]));
  const adjustments = db.prepare('SELECT seq, action, writeoff_type AS writeoffType, link_id AS linkId FROM adjustments ORDER BY seq').all();
  const final = applyAdjustments(outcomes, adjustments);

  db.exec('DELETE FROM final_rows; DELETE FROM matching_rows');
  const insertFinal = db.prepare('INSERT INTO final_rows (seq, channel, hit, pair_no, writeoff_type, link_id, adjusted) VALUES (?, ?, ?, ?, ?, ?, ?)');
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
  for (const seq of [...final.keys()].sort((left, right) => left - right)) {
    const item = final.get(seq);
    const source = bySeq.get(seq);
    if (!source) throw Object.assign(new Error('调整指向了不存在的行'), { code: 'POSITION_RECON_DATA_FILE_INVALID' });
    insertFinal.run(seq, source.channel, item.hit, item.pairNo ?? null, item.writeoffType, item.linkId, item.adjusted ? 1 : 0);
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
  const insertMatching = db.prepare('INSERT INTO matching_rows (seq, channel, process_status, hit_label, confirm_status) VALUES (?, ?, ?, ?, ?)');
  let matchingRows = 0;
  let matchingHit = 0;
  for (const row of db.prepare('SELECT seq, channel, order_no AS orderNo FROM statement_rows ORDER BY seq').iterate()) {
    const hits = row.orderNo ? orderHits.get(row.orderNo) : null;
    matchingRows += 1;
    if (!hits) {
      insertMatching.run(row.seq, row.channel, PROCESS_STATUS.PENDING, '', CONFIRM_STATUS.UNCONFIRMED);
      continue;
    }
    matchingHit += 1;
    insertMatching.run(row.seq, row.channel, confirmed ? PROCESS_STATUS.WRITTEN_OFF : PROCESS_STATUS.PROCESSED,
      hits.precise ? HIT_LABELS[HIT.PRECISE] : hits.fuzzy ? HIT_LABELS[HIT.FUZZY] : '',
      confirmed ? CONFIRM_STATUS.CONFIRMED : CONFIRM_STATUS.UNCONFIRMED);
  }
  const perChannel = [...channels.values()].map((stats) => ({ ...stats, missed: stats.participated - stats.writtenOff }));
  const sum = (key) => perChannel.reduce((total, stats) => total + stats[key], 0);
  return { rows: rows.length, participated: sum('participated'), writtenOff: final.size, precise: sum('precise'), fuzzy: sum('fuzzy'),
    manual: sum('manual'), missed: sum('participated') - final.size, adjustments: adjustments.length, matchingRows, matchingHit,
    sharedLinkIds: [...linkCounts.values()].filter((count) => count > 2).length, perChannel };
}

module.exports = { rebuildResultTables };
