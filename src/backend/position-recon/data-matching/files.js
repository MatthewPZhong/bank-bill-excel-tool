'use strict';

// 平盘对账数据匹配的数据文件（侧库 DDL 的唯一真相；主库只存目录，见 database/position-recon-repository.js）。写法与生命周期同
// position-recon/files.js：staging 里写好、fsync 后改名到位，之后只读。
//   runs/<uuid>.sqlite     当前待确认的运行结果；31 列、46 列原值在①②两步的批次里，这里不抄
//   batches/<uuid>.sqlite  一个已确认批次：结构同运行结果，另抄一份原值（order_cells、flow_cells），以后①②的批次删了也不影响
// 有 auto、active 两列的表：auto 为 1 的是自动配出来的，之后不再改内容；回导调整只把作废的记成 active 0，另加 auto 为 0 的行，
// 再次回导先还原再整份套用。现在算数的是 active 为 1 的。
const { FORMAT_VERSION, attach, readMeta, assertMeta, invalidFile } = require('../files');
const { FEATURE_NAME: WRITEOFF_NAME } = require('../definitions');
const { FEATURE_NAME: FUND_NAME } = require('../fund-nature/definitions');
const { FORMAT: FUND_FORMAT } = require('../fund-nature/files');
const { REASON } = require('./definitions');

const FORMAT = 'match-1';
// 匹配口径的版本，变了就加一，记在统计的 ruleset 里：软件升级以前跑出来、还没有确认的结果不再用，要重新运行；已确认的批次不受影响。
// 2：与网关单比金额只认加手续费之后的（v3.2.36 的没有这一项）。
const RULESET = 2;

// 挂接第①、②步的批次 { path, batchNo }，挂接名 wo、fund。两步的批次各编各的号，丢了要说清是哪一步的。
const lostStep = (name, batchNo) => `「${name}」批次 ${batchNo} 的数据文件已丢失，请到那个功能重新运行、确认，再重新运行本功能`;
function attachStep(db, schema, name, format, { path, batchNo }) {
  attach(db, schema, path, lostStep(name, batchNo));
  if (readMeta(db, schema).format !== format) throw invalidFile(`「${name}」批次 ${batchNo} 是另一个版本的软件确认的，格式不同，请到那个功能重新运行、确认，再重新运行本功能`);
  assertMeta(db, { kind: 'batch', batchNo }, schema, format);
}
function attachSteps(db, { orderBatch, flowBatch }) {
  attachStep(db, 'wo', WRITEOFF_NAME, FORMAT_VERSION, orderBatch);
  attachStep(db, 'fund', FUND_NAME, FUND_FORMAT, flowBatch);
}

// 一行流水的编号：来源（0 本次对账单、1 补导的买入方对账单）与行号合成一个整数。
const FLOW_SRC_STRIDE = 2 ** 40;
const flowIdOf = (src, seq) => src * FLOW_SRC_STRIDE + seq;
const locateFlow = (id) => ({ src: Math.floor(id / FLOW_SRC_STRIDE), seq: id % FLOW_SRC_STRIDE });

const META = 'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID';
// channels      所选渠道，一个不漏。sides：核对哪几边（JSON）；note：不核对的原因；own：用的是不是渠道专属配置；profile：这次用的那一套配置（JSON）；counts：各归类的行数（JSON）
// orders        第①步批次里所选渠道的全部平盘单。kind 归类（definitions.js KIND），same_as：重复的行算在哪一行上；*_cur 归一币种、*_raw 原写法、
//               *_amt 比较用的金额（空、0、负数、认不出为 NULL）；各日期是日序号，认不出为 NULL；main_id 原主对账ID（「/」写成空）；
//               bad、bad_note：不能自动配的原因；*_status、writeoff_hit 照抄第①步匹配表；grp：自动配在一起、写同一个主对账ID 的几张是一组，没有配上的为 NULL
// flows         第②步批次带来的全部流水，id 见 flowIdOf。ch 为 0：待确认的流水，换汇渠道不是所选的；amt 发生额，fee 含手续费（没有手续费的等于 amt，不能用的为空文本）；
//               note：没有网关单的原因（UNLINKED）
// auto_id、auto_hit 是自动结果，final_id、hit 叠加了人工调整；没有配上的为空文本
// pairs         平盘单的一边对一行流水。four：比了四个值（1）还是一边（0）；gap：相差几天，认不出为 NULL；many：日期范围内另有同样的平盘单或流水；
//               identity：经哪张网关单配上的（links 的 key；几张单按合计配的写法见 identities.js；没有网关单的为空）；rule：用的是第几组字段规则
// order_gaps    没有配上的平盘单的一边；reason 为 manual-diff 的是已经写了主对账ID、合计仍有差额的，不算没有配上
//               order_gaps、flow_gaps 的 held：因为以前的批次已配、这次凑不齐才没有配的（原因写的可能是这一行自己的），不算这一行在这个批次里的结论
// links         流水对着的网关单，照抄第②步批次的 match_links
// vetoes        人工取消过的配对（BizId），以后的批次不再自动配成同一对
// shared        互不相干的几张平盘单、不同的订单号写成了同一个主对账ID（自动结果里的）；orders：几个订单号
// totals        渠道汇总：每个渠道、边、币种命中与不平的笔数、金额（流水是发生额）；*_bad：其中金额无效、没有算进合计的笔数
const RESULTS = `${META};
  CREATE TABLE channels (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, method TEXT NOT NULL, checked INTEGER NOT NULL, sides TEXT NOT NULL, note TEXT NOT NULL,
    own INTEGER NOT NULL, profile TEXT NOT NULL, counts TEXT NOT NULL DEFAULT '{}');
  CREATE TABLE orders (seq INTEGER PRIMARY KEY, ch INTEGER NOT NULL, order_no TEXT NOT NULL, biz_id TEXT NOT NULL, kind TEXT NOT NULL, same_as INTEGER,
    sell_cur TEXT NOT NULL, sell_raw TEXT NOT NULL, sell_amt TEXT, buy_cur TEXT NOT NULL, buy_raw TEXT NOT NULL, buy_amt TEXT,
    settle INTEGER, bill INTEGER, trade INTEGER, created INTEGER, sell_value INTEGER, buy_value INTEGER, main_id TEXT NOT NULL, bad TEXT NOT NULL, bad_note TEXT NOT NULL,
    process_status TEXT NOT NULL, writeoff_hit TEXT NOT NULL, confirm_status TEXT NOT NULL, grp INTEGER,
    auto_id TEXT NOT NULL DEFAULT '', auto_hit TEXT NOT NULL DEFAULT '', final_id TEXT NOT NULL DEFAULT '', hit TEXT NOT NULL DEFAULT '');
  CREATE TABLE flows (id INTEGER PRIMARY KEY, ch INTEGER NOT NULL, biz_id TEXT NOT NULL, kind TEXT NOT NULL, type TEXT NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, raw TEXT NOT NULL,
    amt TEXT, fee TEXT NOT NULL, recon_id TEXT NOT NULL, bank TEXT NOT NULL, bank_key TEXT NOT NULL, bill INTEGER, value INTEGER, merged INTEGER NOT NULL, link TEXT NOT NULL,
    note TEXT NOT NULL, main_id TEXT NOT NULL, bad TEXT NOT NULL, bad_note TEXT NOT NULL,
    auto_id TEXT NOT NULL DEFAULT '', auto_hit TEXT NOT NULL DEFAULT '', final_id TEXT NOT NULL DEFAULT '', hit TEXT NOT NULL DEFAULT '');
  CREATE TABLE pairs (oseq INTEGER NOT NULL, side TEXT NOT NULL, flow INTEGER NOT NULL, auto INTEGER NOT NULL, active INTEGER NOT NULL, hit TEXT NOT NULL, source TEXT NOT NULL, four INTEGER NOT NULL,
    gap INTEGER, many INTEGER NOT NULL, identity TEXT NOT NULL, rule INTEGER, note TEXT NOT NULL, PRIMARY KEY (oseq, side, flow, auto)) WITHOUT ROWID;
  CREATE TABLE order_gaps (oseq INTEGER NOT NULL, side TEXT NOT NULL, auto INTEGER NOT NULL, active INTEGER NOT NULL, reason TEXT NOT NULL, note TEXT NOT NULL,
    held INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (oseq, side, auto)) WITHOUT ROWID;
  CREATE TABLE flow_gaps (flow INTEGER NOT NULL, auto INTEGER NOT NULL, active INTEGER NOT NULL, reason TEXT NOT NULL, note TEXT NOT NULL,
    held INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (flow, auto)) WITHOUT ROWID;
  CREATE TABLE links (link TEXT NOT NULL, n INTEGER NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, order_no TEXT NOT NULL, sell_cur TEXT NOT NULL, sell_amt TEXT, buy_cur TEXT NOT NULL,
    buy_amt TEXT, PRIMARY KEY (link, n)) WITHOUT ROWID;
  CREATE TABLE vetoes (order_biz TEXT NOT NULL, flow_biz TEXT NOT NULL, auto INTEGER NOT NULL, active INTEGER NOT NULL, PRIMARY KEY (order_biz, flow_biz, auto)) WITHOUT ROWID;
  CREATE TABLE adjustments (row INTEGER PRIMARY KEY, data TEXT NOT NULL, ref INTEGER NOT NULL, biz_id TEXT NOT NULL, value TEXT NOT NULL, UNIQUE (data, ref));
  CREATE TABLE shared (value TEXT PRIMARY KEY, orders INTEGER NOT NULL) WITHOUT ROWID;
  CREATE TABLE totals (ch INTEGER NOT NULL, side TEXT NOT NULL, cur TEXT NOT NULL, ${['order_hit', 'order_gap', 'flow_hit', 'flow_gap'].map((name) => `${name}s INTEGER NOT NULL, ${name}_amt TEXT NOT NULL, ${name}_bad INTEGER NOT NULL`).join(', ')},
    PRIMARY KEY (ch, side, cur)) WITHOUT ROWID`;
// 取数以后建：按 BizId、单号、主对账ID 找行（归类、以后的批次、回导都要用）。
const INDEXES = `CREATE INDEX orders_biz ON orders (biz_id);
  CREATE INDEX orders_repeated ON orders (biz_id, order_no) WHERE bad = '${REASON.BIZ_ID}';
  CREATE INDEX flows_biz ON flows (biz_id);
  CREATE INDEX flows_recon ON flows (recon_id) WHERE recon_id <> '';
  CREATE INDEX flows_link ON flows (link) WHERE link <> '';
  CREATE INDEX links_key ON links (key)`;
// 配完以后建。
const PAIR_INDEXES = 'CREATE INDEX pairs_flow ON pairs (flow)';
// 写完主对账ID 以后建。
const FINAL_INDEXES = `CREATE INDEX orders_final ON orders (ch, final_id, grp) WHERE final_id <> '';
  CREATE INDEX flows_final ON flows (ch, final_id) WHERE final_id <> ''`;
const CELLS = `CREATE TABLE order_cells (seq INTEGER PRIMARY KEY, cells TEXT NOT NULL);
  CREATE TABLE flow_cells (flow INTEGER PRIMARY KEY, cells TEXT NOT NULL)`;

module.exports = { FORMAT, RULESET, lostStep, attachSteps, flowIdOf, locateFlow, FLOW_SRC_STRIDE, DDL: Object.freeze({ RESULTS, INDEXES, PAIR_INDEXES, FINAL_INDEXES, CELLS }) };
