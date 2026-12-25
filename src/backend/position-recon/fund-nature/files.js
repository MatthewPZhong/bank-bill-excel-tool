'use strict';

// 平盘资金性质校验的数据文件（侧库 DDL 的唯一真相；主库只存目录，见 database/position-recon-repository.js）。写法与生命周期同
// position-recon/files.js：staging 里写好、fsync 后改名到位，之后只读。
//   inputs/<uuid>.sqlite   一份输入表：银行对账单、买入方对账单（bank*）；网关原始调拨订单（transfers）；网关入账、出账、中台出金（order_rows）
//   runs/<uuid>.sqlite     当前待确认的运行结果
//   batches/<uuid>.sqlite  一个已确认批次：结构同运行结果，另有改动行与未处理行的 46 列（final_cells），不再依赖输入文件
const FORMAT = 'fund-1';

const META = 'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID';
// 银行对账单。ch / ft：渠道地区、FundType 在两个小字典里的编号；dir 见 fund-types.js DIRECTION；cur 是原币种（比较时才归一）；
// amt：发生额（绝对值，规范十进制）；amt_fee：加上 Extra Fee 之后的，没有手续费为 NULL，手续费不能用为空文本（values.js bankColumns）。
// bank_counts：各渠道、各 FundType 的行数。
const BANK = `CREATE TABLE bank_channels (id INTEGER PRIMARY KEY, name TEXT NOT NULL, region TEXT NOT NULL);
  CREATE TABLE bank_types (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE bank_counts (ch INTEGER NOT NULL, ft INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (ch, ft)) WITHOUT ROWID;
  CREATE TABLE bank (seq INTEGER PRIMARY KEY, ch INTEGER NOT NULL, ft INTEGER NOT NULL, dir INTEGER NOT NULL, cur TEXT NOT NULL, amt TEXT,
    amt_fee TEXT, recon_id TEXT NOT NULL, order_no TEXT NOT NULL, customer_ref TEXT NOT NULL, merchant_id TEXT NOT NULL, biz_id TEXT NOT NULL,
    fx TEXT NOT NULL);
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
//   open_flows    由我处理、单号对得上调拨单却没有对上的流水（counted：已经算到某一笔收款上，不能再抵别的缺口）；open_numbers 这些单号是哪几张调拨单的。
//                 人工改过之后，据此登记归属、销掉缺的那一笔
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
  CREATE TABLE open_flows (src INTEGER NOT NULL, seq INTEGER NOT NULL, no TEXT NOT NULL, channel TEXT NOT NULL, amt TEXT, amt_fee TEXT, counted INTEGER NOT NULL, PRIMARY KEY (src, seq)) WITHOUT ROWID;
  CREATE TABLE open_numbers (no TEXT NOT NULL, order_no TEXT NOT NULL, PRIMARY KEY (no, order_no)) WITHOUT ROWID;
  CREATE TABLE transfer_rows (seq INTEGER PRIMARY KEY, out_ref TEXT NOT NULL, in_ref TEXT NOT NULL, pay_bank TEXT NOT NULL, recv_bank TEXT NOT NULL,
    note TEXT NOT NULL, cells TEXT NOT NULL);
  CREATE TABLE missing_buyers (id INTEGER PRIMARY KEY, order_no TEXT NOT NULL, status TEXT NOT NULL, channel TEXT NOT NULL, pay_channel TEXT NOT NULL,
    currency TEXT NOT NULL, amount TEXT NOT NULL, refs TEXT NOT NULL, main_ids TEXT NOT NULL, rule TEXT NOT NULL, note TEXT NOT NULL,
    filled INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE channels (id INTEGER PRIMARY KEY, label TEXT NOT NULL, fx TEXT NOT NULL, owner TEXT NOT NULL, rows INTEGER NOT NULL, note TEXT NOT NULL)`;
const FINAL_CELLS = 'CREATE TABLE final_cells (src INTEGER NOT NULL, seq INTEGER NOT NULL, cells TEXT NOT NULL, PRIMARY KEY (src, seq)) WITHOUT ROWID';

module.exports = { FORMAT, COLUMNS, DDL: Object.freeze({ META, BANK: `${META}; ${BANK}`, BANK_INDEX, TRANSFERS: `${META}; ${TRANSFERS}`, ORDERS: `${META}; ${ORDERS}`, RESULTS, FINAL_CELLS }) };
