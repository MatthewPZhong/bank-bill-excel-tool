'use strict';

// v3.2.31：两张账户映射表的账单币种列（bill_currency，参与匹配）。升级前的库、以及迁移推迟（备份失败等）时没有这一列，
//   读写都要先判断。
const BILL_CURRENCY_TABLES = Object.freeze(['account_mappings', 'statement_channel_account_mappings']);

function hasBillCurrencyColumn(db, table) {
  if (!BILL_CURRENCY_TABLES.includes(table)) throw new TypeError(`不支持的账户映射表：${table}`);
  return db.prepare(`PRAGMA table_info(${table})`).all().some((column) => column.name === 'bill_currency');
}

module.exports = { BILL_CURRENCY_TABLES, hasBillCurrencyColumn };
