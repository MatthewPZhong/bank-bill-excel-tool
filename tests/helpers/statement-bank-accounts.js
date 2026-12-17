'use strict';

// v3.2.31：网银账单的大账号取自「设置 → 账户管理」的账户表。测试与集成脚本用它写入账户表快照。
const HEADERS = ['银行/通道简称', '开户地', '银行账号', '币种', '账户性质', '账户状态', '是否参与对账'];

// accounts：[{ bankName, location, merchantId, currency | currencies, nature = '客资', status = '正常', recon = '是' }]
function replaceStatementBankAccounts(database, accounts, { headers = HEADERS } = {}) {
  const rows = accounts.flatMap((account) => (account.currencies || [account.currency]).map((currency) => ({
    '银行/通道简称': account.bankName,
    开户地: account.location,
    银行账号: account.merchantId,
    币种: currency,
    账户性质: account.nature || '客资',
    账户状态: account.status || '正常',
    是否参与对账: account.recon || '是'
  }))).map((record, index) => ({
    excelRowNumber: index + 2,
    channel: record['银行/通道简称'],
    values: headers.map((header) => record[header] ?? '')
  }));
  const current = database.readBankAccountSnapshot();
  return database.replaceBankAccountSnapshot({
    expectedSnapshotNo: current ? current.snapshotNo : 0,
    fileName: '清结算系统银行账户信息表.xlsx',
    fileExtension: 'xlsx',
    sizeBytes: 1,
    sha256: '0'.repeat(64),
    sheetName: 'Sheet1',
    headers,
    channelHeader: '银行/通道简称',
    importedAt: '2026-12-16T00:00:00.000Z',
    rows
  });
}

// 把各模板已存的大账号（template_big_accounts）写成账户表：存量场景（原「自己输入」模板）照旧可用。
//   银行、地区取模板输出名称的前两段；没有地区段的名称补 '-XX' 后无法匹配，调用方须用「银行-地区」形式的名称。
function syncStatementBankAccountsFromTemplates(database, extraAccounts = []) {
  const rows = database.db.prepare(`
    SELECT COALESCE(c.name, t.name) AS name, ba.merchant_id AS merchantId, ba.currency, ba.account_nature AS nature
    FROM template_big_accounts ba JOIN templates t ON t.id = ba.template_id
    LEFT JOIN statement_channels c ON c.id = t.channel_id ORDER BY t.id, ba.row_index, ba.id
  `).all();
  const accounts = rows.map((row) => {
    const [bankName, location = ''] = String(row.name).split('-');
    return { bankName, location, merchantId: row.merchantId, currency: row.currency, nature: row.nature === 'own' ? '自有' : '客资' };
  }).concat(extraAccounts);
  return accounts.length ? replaceStatementBankAccounts(database, accounts) : null;
}

module.exports = { HEADERS, replaceStatementBankAccounts, syncStatementBankAccountsFromTemplates };
