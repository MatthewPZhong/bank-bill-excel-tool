'use strict';

// 平盘资金性质校验的数据文件（侧库 DDL 的唯一真相；主库只存目录，见 database/position-recon-repository.js）。写法与生命周期同
// position-recon/files.js：staging 里写好、fsync 后改名到位，之后只读。
//   inputs/<uuid>.sqlite   一份输入表：银行对账单、买入方对账单（bank*）；网关原始调拨订单（transfers）；网关入账、出账、中台出金（order_rows）
//   runs/<uuid>.sqlite     当前待确认的运行结果
//   batches/<uuid>.sqlite  一个已确认批次：结构同运行结果，另有换汇的、待确认的与改动过的流水的 46 列（final_cells）和第③步要用的两张表，不再依赖输入文件
const { INPUT_KINDS, INPUT_LABELS } = require('./definitions');
const { readMeta, invalidFile, assertMeta } = require('../files');

// fund-2：对账单另存日期与是否已合并，订单另存两边的金额，批次里留下第③步要用的流水（match_flows、match_links）。旧文件要重新导入。
const FORMAT = 'fund-2';
// 核对口径（连同只给运行结果自己用的表）的版本，变了就加一，记在统计的 ruleset 里：软件升级以前跑出来、还没有确认的结果不再用，要重新运行；已确认的批次不受影响。
// 2：调拨比金额只认加手续费之后的，另登记单号对得上的每一张单归哪个换汇渠道（v3.2.36 的没有这一项）。
const RULESET = 2;
// 买入方对账单每次补导都与已有的合并：已有的数据文件丢了，要先删掉才能接着补导。
const LOST_BUYER = `「${INPUT_LABELS[INPUT_KINDS.BUYER]}」的数据文件已丢失，请先到【配置/数据管理】的「导入文件」里删除它，再重新补导`;

// 挂接上的一份输入表：种类要对；格式不是这一版的，是软件升级前导入的，缺现在要用的列。
function assertInput(db, kind, schema = 'main') {
  const { format } = readMeta(db, schema);
  if (format !== FORMAT) throw invalidFile(`「${INPUT_LABELS[kind]}」是软件升级前导入的，缺少现在要用的列，请${kind === INPUT_KINDS.BUYER ? '先到【配置/数据管理】的「导入文件」里删除它，再重新补导' : '重新导入'}`);
  return assertMeta(db, { kind }, schema, FORMAT);
}

const META = 'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID';
// 银行对账单。ch / ft：渠道地区、FundType 在两个小字典里的编号；dir 见 fund-types.js DIRECTION；cur 是原币种（比较时才归一）；
// amt：发生额（绝对值，规范十进制）；amt_fee：加上 Extra Fee 之后的，没有手续费为 NULL，手续费不能用为空文本（values.js bankColumns）。
// bill_date、value_date：日序号（cells.js dayOf），认不出为 NULL；merged：合并状态是已合并。bank_counts：各渠道、各 FundType、各换汇渠道的行数。
const BANK = `CREATE TABLE bank_channels (id INTEGER PRIMARY KEY, name TEXT NOT NULL, region TEXT NOT NULL);
  CREATE TABLE bank_types (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE bank_counts (ch INTEGER NOT NULL, ft INTEGER NOT NULL, fx TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (ch, ft, fx)) WITHOUT ROWID;
  CREATE TABLE bank (seq INTEGER PRIMARY KEY, ch INTEGER NOT NULL, ft INTEGER NOT NULL, dir INTEGER NOT NULL, cur TEXT NOT NULL, amt TEXT,
    amt_fee TEXT, recon_id TEXT NOT NULL, order_no TEXT NOT NULL, customer_ref TEXT NOT NULL, merchant_id TEXT NOT NULL, biz_id TEXT NOT NULL,
    fx TEXT NOT NULL, bill_date INTEGER, value_date INTEGER, merged INTEGER NOT NULL);
  CREATE TABLE bank_cells (seq INTEGER PRIMARY KEY, cells TEXT NOT NULL)`;
const BANK_INDEX = 'CREATE INDEX bank_biz_id ON bank (biz_id)';
// 网关原始调拨订单。data：transferColumns 的检索列（JSON），content 是内容摘要（除三列外都相同的两行摘要相同）。
const TRANSFERS = 'CREATE TABLE transfers (seq INTEGER PRIMARY KEY, order_no TEXT NOT NULL, content TEXT NOT NULL, data TEXT NOT NULL, cells TEXT NOT NULL)';
// 网关入账、出账、中台出金：按单号聚簇，只存判定用得到的列（orders.js orderColumns 的 fields，JSON）。单号为空的行不存，只计数。
const ORDERS = 'CREATE TABLE order_rows (no TEXT NOT NULL, seq INTEGER NOT NULL, fields TEXT NOT NULL, PRIMARY KEY (no, seq)) WITHOUT ROWID';

// 运行结果。src：0 本次对账单、1 补导的买入方对账单；scope：0 我的范围内、1 范围外由我回填。
//   results       有结论要写、要列出来的流水（已改、由发起方回填、待确认、未命中）；已核对、不判定的只计数
//   adjustments   人工调整，每行自带调整后的结果；final_rows 是两者叠加
//   claims        流水归了哪几张调拨单（没改动的也记），供以后的批次核对
//   open_flows    由我处理、单号对得上调拨单的流水（unit：算到了哪一组收款上，没有为 0；by_me：可能是它的单全都由我发起，不能标“由发起方回填”；
//                 grp：已合并的子账单，同一笔的编号相同，不是的为 0）；
//                 open_bills 这一笔一共几行、整笔的合计：有的行不由我处理，不在 open_flows 里；bill_claims 这一笔归了哪几张单：设为不校验的行没有自己的 claims；
//                 open_numbers 这些单号是哪几张调拨单、哪个方向、什么币种的（shared：是多对1 的 Reference，几张单合用一行）。人工改过之后，据此登记归属、重算缺的收款
//   receipts      已经到了的收款，由我发起的、和别人发起而单号与我的单相同的，一笔一行，按 unit 分组。人工认定流水不是它的，重新算缺（result-tables.js settleReceipts）；
//                 rule.asked 为假的不问缺不缺，unit 为 0 的是其中还没有收款、单号对得上哪一行流水的。unit_flows 算作它们的流水各是多少钱（已合并的按整笔），认重复到账用：
//                 其中有的行不由我处理，不在 open_flows 里；只有一笔收款、金额又与它相同的不记
//   moved_claims  人工从一张单换到另一张单的收款，换到了哪一张；几张单各自都对得上、人工认定是其中哪几张的，也记在这里（spec I42）；确认时改登记到那几张
//   order_sides   单号对得上流水的调拨单。fx 是它的流水该填哪个换汇渠道（transfers.js 的 fills）；付款、收款两边的币种与金额给第③步用，本身有问题的单没有（NULL）
//   transfer_rows 调拨平盘对账单；channels 渠道映射
//   missing_buyers 缺买入方流水，一笔一行。rule：哪些流水能算它的（JSON，见 transfers.js allotFilled）；filled：人工填好了，不再算缺
const COLUMNS = 'src, seq, biz_id, scope, outcome, reason, old_type, old_fx, new_type, new_fx, basis';
const RESULT_COLUMNS = `src INTEGER NOT NULL, seq INTEGER NOT NULL, biz_id TEXT NOT NULL, scope INTEGER NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL,
    old_type TEXT NOT NULL, old_fx TEXT NOT NULL, new_type TEXT NOT NULL, new_fx TEXT NOT NULL, basis TEXT NOT NULL, PRIMARY KEY (src, seq)`;
const RESULTS = `${META};
  CREATE TABLE results (${RESULT_COLUMNS}) WITHOUT ROWID;
  CREATE TABLE adjustments (${RESULT_COLUMNS}) WITHOUT ROWID;
  CREATE VIEW final_rows AS
    SELECT ${COLUMNS}, 0 AS adjusted FROM results r WHERE NOT EXISTS (SELECT 1 FROM adjustments a WHERE a.src = r.src AND a.seq = r.seq)
    UNION ALL SELECT ${COLUMNS}, 1 AS adjusted FROM adjustments;
  CREATE TABLE claims (biz_id TEXT NOT NULL, order_no TEXT NOT NULL, dir INTEGER NOT NULL, PRIMARY KEY (biz_id, order_no, dir)) WITHOUT ROWID;
  CREATE TABLE open_flows (src INTEGER NOT NULL, seq INTEGER NOT NULL, no TEXT NOT NULL, channel TEXT NOT NULL, dir INTEGER NOT NULL, cur TEXT NOT NULL, amt TEXT, amt_fee TEXT,
    unit INTEGER NOT NULL, by_me INTEGER NOT NULL, grp INTEGER NOT NULL, PRIMARY KEY (src, seq)) WITHOUT ROWID;
  CREATE TABLE open_bills (grp INTEGER PRIMARY KEY, size INTEGER NOT NULL, amt TEXT NOT NULL, amt_fee TEXT);
  CREATE TABLE bill_claims (grp INTEGER NOT NULL, order_no TEXT NOT NULL, dir INTEGER NOT NULL, PRIMARY KEY (grp, order_no, dir)) WITHOUT ROWID;
  CREATE TABLE open_numbers (no TEXT NOT NULL, dir INTEGER NOT NULL, order_no TEXT NOT NULL, cur TEXT NOT NULL, shared INTEGER NOT NULL, PRIMARY KEY (no, dir, order_no, cur)) WITHOUT ROWID;
  CREATE TABLE order_sides (order_no TEXT PRIMARY KEY, fx TEXT, out_cur TEXT, out_amt TEXT, in_cur TEXT, in_amt TEXT) WITHOUT ROWID;
  CREATE TABLE transfer_rows (seq INTEGER PRIMARY KEY, out_ref TEXT NOT NULL, in_ref TEXT NOT NULL, pay_bank TEXT NOT NULL, recv_bank TEXT NOT NULL,
    note TEXT NOT NULL, cells TEXT NOT NULL);
  CREATE TABLE receipts (unit INTEGER NOT NULL, n INTEGER NOT NULL, order_no TEXT NOT NULL, channel TEXT NOT NULL, pay_channel TEXT NOT NULL, currency TEXT NOT NULL, amount TEXT NOT NULL,
    rule TEXT NOT NULL, PRIMARY KEY (unit, n)) WITHOUT ROWID;
  CREATE TABLE unit_flows (unit INTEGER NOT NULL, n INTEGER NOT NULL, amt TEXT NOT NULL, amt_fee TEXT, PRIMARY KEY (unit, n)) WITHOUT ROWID;
  CREATE TABLE moved_claims (biz_id TEXT NOT NULL, order_no TEXT NOT NULL, PRIMARY KEY (biz_id, order_no)) WITHOUT ROWID;
  CREATE TABLE missing_buyers (id INTEGER PRIMARY KEY, order_no TEXT NOT NULL, status TEXT NOT NULL, channel TEXT NOT NULL, pay_channel TEXT NOT NULL,
    currency TEXT NOT NULL, amount TEXT NOT NULL, refs TEXT NOT NULL, main_ids TEXT NOT NULL, rule TEXT NOT NULL, note TEXT NOT NULL,
    filled INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE channels (id INTEGER PRIMARY KEY, label TEXT NOT NULL, fx TEXT NOT NULL, owner TEXT NOT NULL, rows INTEGER NOT NULL, note TEXT NOT NULL)`;
const FINAL_CELLS = 'CREATE TABLE final_cells (src INTEGER NOT NULL, seq INTEGER NOT NULL, cells TEXT NOT NULL, PRIMARY KEY (src, seq)) WITHOUT ROWID';
// 第③步「平盘对账数据匹配」要用的流水（spec I45），确认时写。match_flows：最后是换汇值、换汇渠道属于我的，另有仍待确认的（pending 1，fx、type 是建议值，没有建议的是原值）。
//   type / old_type 确认后与原来的 FundType；partial：已合并的子账单里，同一笔不齐的：1 别的行也在这里，只是在别的换汇渠道或还没确认，2 有行不在这里，或同单号里有行认不出；channel 银行渠道-地区，bank_key 比较用的写法；
//   link 对着哪几张网关单（match_links），没有的为空，原因在 note（data-matching/definitions.js UNLINKED）。其余各列同 bank。
// match_links：一个 link 一张单一行，同样的几张单只存一份。key 是这张单的标识（种类、单号与用到的各列内容）；两边的币种归一后存，金额为空、0 或认不出的为 NULL。
const MATCH = `CREATE TABLE match_flows (src INTEGER NOT NULL, seq INTEGER NOT NULL, biz_id TEXT NOT NULL, fx TEXT NOT NULL, pending INTEGER NOT NULL, reason TEXT NOT NULL, type TEXT NOT NULL,
    old_type TEXT NOT NULL, dir INTEGER NOT NULL, cur TEXT NOT NULL, amt TEXT, amt_fee TEXT, recon_id TEXT NOT NULL, bill_date INTEGER, value_date INTEGER, merged INTEGER NOT NULL,
    partial INTEGER NOT NULL, channel TEXT NOT NULL, bank_key TEXT NOT NULL, link TEXT NOT NULL, note TEXT NOT NULL, PRIMARY KEY (src, seq)) WITHOUT ROWID;
  CREATE TABLE match_links (link TEXT NOT NULL, n INTEGER NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, order_no TEXT NOT NULL, sell_cur TEXT NOT NULL, sell_amt TEXT,
    buy_cur TEXT NOT NULL, buy_amt TEXT, PRIMARY KEY (link, n)) WITHOUT ROWID`;

module.exports = { FORMAT, RULESET, LOST_BUYER, assertInput, COLUMNS, DDL: Object.freeze({ META, BANK: `${META}; ${BANK}`, BANK_INDEX, TRANSFERS: `${META}; ${TRANSFERS}`, ORDERS: `${META}; ${ORDERS}`, RESULTS, FINAL_CELLS, MATCH }) };
