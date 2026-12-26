'use strict';

// 平盘对账·由配对结果与调整生成最终销账行与匹配表状态（🔴 资金口径；spec D15、D16、D18、I5、I11）。
// 运行后（confirmed = false，尚无调整）、回导调整后与结果确认时（confirmed = true）各调用一次，对同一份结果文件重算两张表：
//   final_rows     最终销账的行 = 自动命中的行，按调整覆盖 / 新增 / 取消（口径同 adjustments.js applyAdjustments）：
//                  调整里“两项都填”的行按所填值销账——原本命中的保留原命中类型与配对序号，原本未命中的记为人工调整；
//                  “两项都空”的行不销账；adjusted 只在结果确实被调整改了（新增、改了销账类型或关联ID）时为 1。
//   matching_rows  平盘交易对账单每行的状态：按 业务订单号 = 订单号 关联最终销账行；任一行销账即算命中，命中类型精准优先，
//                  只有人工调整新增的行时命中类型留空。命中：已处理（确认后为已销账），未命中：未处理。
//                  以前已处理（v3.2.36 起，此前写成未处理；已有批次文件不改写）：该看的行全都不参与这次销账，即「处理结果」本来就
//                  不是未处理。该看的行：这个订单号里有业务主键与平盘单 BizId 相同的，只看那几行；没有的看这个订单号的全部行。
//                  只处理了一部分的照旧按命中、未命中写（changes/v3.2.36/feat/position-data-matching/spec.md I10）。
//                  确认状态说的是整批结果有没有确认过，与这一行有没有销账无关：确认前全部未确认，确认后全部已确认
//                  （v3.2.36 起；此前确认后未销账的行仍为未确认，已有批次文件不改写）。
// 统计里的 matchingHit：匹配表里这次销账命中的行数；matchingProcessed：以前已处理的行数（v3.2.36 以前的批次没有这一项）。
// 统计里的 sharedLinkIds：被两行以上（即不止一对）共用的关联ID 个数。关联ID 取订单号而订单号有重复、或人工调整填了已用过的值时会出现，
//   差错中心会把这些行当成同一组销账，只提示、不拦截。
// 统计里的 unbalancedLinkIds：人工调整之后，一个关联ID 下只剩一行、或两行不是同一渠道同一订单类型里买卖相反互抵（D7、D8）的个数（调整可以把任意两行填成一组，
//   也可以只取消一对里的一行）。自动配对原封不动的一对不用再算；三行以上的归 sharedLinkIds。同样只提示、不拦截。
// 一份结果可以有上千万行：两张表都用 SQL 整表生成（按行号顺序写），不把行放进内存；需要逐组看的只有调整牵涉到的关联ID。
const { S, HIT, HIT_LABELS, PROCESS_STATUS, CONFIRM_STATUS } = require('./definitions');
const { buildRowView } = require('./pairing');
const { readMeta } = require('./files');

// 平盘交易对账单一行的 BizId，在 SQL 里取比较用文本，与 cells.js textOf 同一口径（业务主键就是按它存的）：{ v, f, t } 取 t，文本取自身，
// 再去掉首尾空白——去的是 JS trim() 认的那些字符（? 处传 BLANKS；SQLite 的 trim 默认只去空格，不换行空格等会留下）。
// 🔴 不要改成用 db.function 回调 JS：每次回调收到的整行内容要到整条语句执行完才释放，几十万行就占满后台线程的内存。
const BLANKS = Array.from({ length: 0x10000 }, (_, code) => String.fromCharCode(code)).filter((char) => char.trim() === '').join('');
const STATEMENT_BIZ_ID = `trim(COALESCE(json_extract(s.cells, '$[${S.bizId}].t'), json_extract(s.cells, '$[${S.bizId}]')), ?)`;

// 各渠道的行数与待销账行数（按渠道在表内首次出现的先后）。运行时已算好存在 meta 里；没有时现算。
function channelCountsOf(db) {
  const stored = readMeta(db).channelCounts;
  if (stored) return JSON.parse(stored);
  return db.prepare('SELECT channel, COUNT(*) AS rows, SUM(participated) AS participated FROM writeoff_rows GROUP BY channel ORDER BY MIN(seq)').all()
    .map((row) => [row.channel, row.rows, row.participated]);
}

// 调整牵涉到的关联ID 里，有多少个下面的行不是互抵的一对。
function countUnbalanced(db) {
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS touched_links (link_id TEXT PRIMARY KEY) WITHOUT ROWID;
    DELETE FROM temp.touched_links;
    INSERT OR IGNORE INTO temp.touched_links SELECT link_id FROM adjustments WHERE action = 'set';
    INSERT OR IGNORE INTO temp.touched_links SELECT w.link_id FROM adjustments a JOIN writeoff_rows w ON w.seq = a.seq WHERE w.hit <> ''`);
  // 其余关联ID 下的行都没被调整碰过、它们的配对伙伴也没有：仍是自动配出的原样一对（或不止一对，归 sharedLinkIds）。
  const autoOf = db.prepare('SELECT hit, partner_seq AS partnerSeq, cells FROM writeoff_rows WHERE seq = ?');
  let unbalanced = 0;
  let group = null;
  const close = () => {
    if (!group || group.count > 2) return;
    if (group.count === 1) { unbalanced += 1; return; }
    const [first, second] = group.rows.map((row) => ({ ...row, auto: autoOf.get(row.seq) }));
    // 自动配出来、两行都没动过的一对：本来就是互抵的。
    if (!first.adjusted && !second.adjusted && first.auto.hit && second.auto.hit && first.auto.partnerSeq === second.seq) return;
    const [a, b] = [first, second].map((row) => buildRowView({ seq: row.seq, cells: JSON.parse(row.auto.cells) }));
    // 订单类型都是空的不算“同一订单类型”。
    if (a.balanceKey === null || a.balanceKey !== b.counterKey || a.channel !== b.channel || !a.orderType || a.orderType !== b.orderType) unbalanced += 1;
  };
  for (const row of db.prepare(`SELECT link_id AS linkId, seq, adjusted FROM final_rows WHERE link_id IN (SELECT link_id FROM temp.touched_links)
    ORDER BY link_id, seq`).iterate()) {
    if (!group || group.linkId !== row.linkId) { close(); group = { linkId: row.linkId, count: 0, rows: [] }; }
    group.count += 1;
    if (group.rows.length < 2) group.rows.push({ seq: row.seq, adjusted: row.adjusted });
  }
  close();
  return unbalanced;
}

function rebuildResultTables(db, { confirmed }) {
  const adjustments = db.prepare('SELECT COUNT(*) AS total FROM adjustments').get().total;
  if (adjustments && db.prepare("SELECT 1 FROM adjustments a WHERE a.action = 'set' AND NOT EXISTS (SELECT 1 FROM writeoff_rows w WHERE w.seq = a.seq) LIMIT 1").get()) {
    throw Object.assign(new Error('调整指向了不存在的行'), { code: 'POSITION_RECON_DATA_FILE_INVALID' });
  }
  db.exec('DELETE FROM final_rows; DELETE FROM matching_rows');
  db.prepare(`INSERT INTO final_rows (seq, channel, order_no, hit, pair_no, writeoff_type, link_id, adjusted)
    SELECT w.seq, w.channel, w.order_no,
      CASE WHEN a.seq IS NOT NULL AND w.hit = '' THEN ? ELSE w.hit END,
      w.pair_no,
      CASE WHEN a.seq IS NULL THEN w.writeoff_type ELSE a.writeoff_type END,
      CASE WHEN a.seq IS NULL THEN w.link_id ELSE a.link_id END,
      CASE WHEN a.seq IS NULL THEN 0 WHEN w.hit = '' OR w.writeoff_type <> a.writeoff_type OR w.link_id <> a.link_id THEN 1 ELSE 0 END
    FROM writeoff_rows w LEFT JOIN adjustments a ON a.seq = w.seq
    WHERE (a.seq IS NULL AND w.hit <> '') OR a.action = 'set'
    ORDER BY w.seq`).run(HIT.MANUAL);

  const channels = new Map(channelCountsOf(db).map(([channel, rows, participated]) => [channel,
    { channel, rows, participated, precise: 0, fuzzy: 0, manual: 0, writtenOff: 0 }]));
  for (const row of db.prepare('SELECT channel, hit, COUNT(*) AS total FROM final_rows GROUP BY channel, hit').iterate()) {
    const stats = channels.get(row.channel);
    stats[row.hit] += row.total;
    stats.writtenOff += row.total;
  }

  // 每个订单号：hit 有没有这次销账的行，precise、fuzzy 其中有没有精准、模糊命中的（人工调整新增的行两者都不是）；
  // prior 以前就处理过的行：2 全部都是，1 只有一部分是，0 没有。
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS order_states (order_no TEXT PRIMARY KEY, hit INTEGER NOT NULL, precise INTEGER NOT NULL, fuzzy INTEGER NOT NULL,
      prior INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS prior_keys (order_no TEXT NOT NULL, biz_key TEXT NOT NULL, PRIMARY KEY (order_no, biz_key)) WITHOUT ROWID;
    DELETE FROM temp.order_states;
    DELETE FROM temp.prior_keys`);
  db.prepare(`INSERT INTO temp.order_states (order_no, hit, precise, fuzzy, prior)
    SELECT w.order_no, MAX(f.seq IS NOT NULL), MAX(f.hit IS ?), MAX(f.hit IS ?), CASE WHEN MAX(w.participated) = 0 THEN 2 ELSE MIN(w.participated) = 0 END
    FROM writeoff_rows w LEFT JOIN final_rows f ON f.seq = w.seq
    WHERE w.order_no <> '' GROUP BY w.order_no HAVING MAX(f.seq IS NOT NULL) = 1 OR MIN(w.participated) = 0
    ORDER BY w.order_no`).run(HIT.PRECISE, HIT.FUZZY);
  // 只有一部分以前处理过的订单号，要看平盘单的 BizId 是不是正好对着以前处理过的那几行：把那几行的业务主键记下来。
  db.exec(`INSERT INTO temp.prior_keys (order_no, biz_key)
    SELECT order_no, biz_key FROM writeoff_rows WHERE order_no IN (SELECT order_no FROM temp.order_states WHERE prior = 1)
    GROUP BY order_no, biz_key HAVING MAX(participated) = 0
    ORDER BY order_no, biz_key`);
  const hitStatus = confirmed ? PROCESS_STATUS.WRITTEN_OFF : PROCESS_STATUS.PROCESSED;
  db.prepare(`INSERT INTO matching_rows (seq, channel, process_status, hit_label, confirm_status)
    SELECT seq, channel,
      CASE WHEN prior THEN ? WHEN hit THEN ? ELSE ? END,
      CASE WHEN prior THEN '' WHEN precise THEN ? WHEN fuzzy THEN ? ELSE '' END,
      ?
    FROM (SELECT s.seq, s.channel, o.hit, o.precise, o.fuzzy, CASE o.prior WHEN 2 THEN 1
        WHEN 1 THEN EXISTS (SELECT 1 FROM temp.prior_keys k WHERE k.order_no = s.order_no AND k.biz_key = ${STATEMENT_BIZ_ID}) ELSE 0 END AS prior
      FROM statement_rows s LEFT JOIN temp.order_states o ON o.order_no = s.order_no)
    ORDER BY seq`).run(PROCESS_STATUS.PRIOR, hitStatus, PROCESS_STATUS.PENDING, HIT_LABELS[HIT.PRECISE], HIT_LABELS[HIT.FUZZY],
    confirmed ? CONFIRM_STATUS.CONFIRMED : CONFIRM_STATUS.UNCONFIRMED, BLANKS);
  const matching = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(process_status = ?), 0) AS hit, COALESCE(SUM(process_status = ?), 0) AS processed
    FROM matching_rows`).get(hitStatus, PROCESS_STATUS.PRIOR);
  db.exec('DELETE FROM temp.order_states; DELETE FROM temp.prior_keys');

  const sharedLinkIds = db.prepare('SELECT COUNT(*) AS total FROM (SELECT 1 FROM final_rows GROUP BY link_id HAVING COUNT(*) > 2)').get().total;
  const unbalancedLinkIds = adjustments ? countUnbalanced(db) : 0;
  const perChannel = [...channels.values()].map((stats) => ({ ...stats, missed: stats.participated - stats.writtenOff }));
  const sum = (key) => perChannel.reduce((total, stats) => total + stats[key], 0);
  return { rows: sum('rows'), participated: sum('participated'), writtenOff: sum('writtenOff'), precise: sum('precise'), fuzzy: sum('fuzzy'),
    manual: sum('manual'), missed: sum('participated') - sum('writtenOff'), adjustments, matchingRows: matching.total, matchingHit: matching.hit,
    matchingProcessed: matching.processed, sharedLinkIds, unbalancedLinkIds, perChannel };
}

module.exports = { rebuildResultTables };
