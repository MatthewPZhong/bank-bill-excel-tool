'use strict';

// v3.2.35「存在Pending账单」在 main.js 里的接线：按重复表头分段分配大账号、Billflow 合并交付的空组、错误明细带回界面
//   （spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §3.4、§5）。从 main.js 抽取函数执行，其余依赖用真实实现。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');
const { withStatementMainDefaults } = require('../../helpers/statement-main-defaults');
const { normalizeCell } = require('../../../src/backend/file-service/common');
const { hasDetailExportRow } = require('../../../src/backend/file-service');
const { applyPendingBillPlan, planPendingBills } = require('../../../src/backend/file-service/pending-bill-plan');
const { cloneRowsWithMetadata } = require('../../../src/main-process/statement-session');

const source = fs.readFileSync(path.join(__dirname, '../../../src/main.js'), 'utf8');
const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
const functionSource = (name) => {
  const node = ast.body.find((item) => item.type === 'FunctionDeclaration' && item.id.name === name);
  return node ? source.slice(node.start, node.end) : '';
};
const deps = { path, normalizeCell, hasDetailExportRow, cloneRowsWithMetadata };
function load(name) {
  assert.ok(functionSource(name), name);
  const [names, values] = withStatementMainDefaults(name, Object.keys(deps), Object.values(deps), functionSource);
  return Function(...names, `return (${functionSource(name)});`)(...values);
}
['isHeaderOnlyDetailRows', 'identifyAccountBlocks', 'buildFieldIndexMap', 'withoutOverriddenAccountFlags', 'buildBigAccountSelectionRows',
  'applyBigAccountAssignmentsToFileEntries', 'isAllTransactionsSkippedByBackfill', 'listPendingEmptiedFileIndexes', 'isDetailedImportErrorCode'].forEach((name) => { deps[name] = load(name); });

const HEADER = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'];
const STATES = { pending: 'pending', paid: 'clear', cancel: 'reverse' };
// rows：[收入, 识别值, 状态]；headerBreaks 为重复表头所在的行号
function entry(filePath, rows, { headerBreaks = [], enabled = true, rowNumbers = rows.map((_row, index) => index + 2) } = {}) {
  const detailRows = Object.assign([HEADER.slice(), ...rows.map(([credit]) => ['2026-12-18', '', '', credit, ''])], {
    rowMetas: rows.map(([, id, status], index) => ({
      sourceRowNumber: rowNumbers[index],
      ...(enabled ? { pendingBill: {
        state: STATES[status] || '', matched: STATES[status] ? [STATES[status]] : [], parts: [id], unverified: false, stateText: status, source: [id], targets: []
      } } : {})
    })),
    headerBreaks
  });
  if (enabled) {
    detailRows.pendingBill = { headers: ['流水号'], templateId: 1 };
    detailRows.singleDateFilter = { bankName: 'B', usesBalance: true, batchOnly: true, droppedRows: [] };
  }
  return { filePath, matchedTemplateId: 1, scope: 'template:1', detailRows };
}

test('按重复表头分段分配大账号：段首、段尾金额清空的取消行留下并随本段分配账户，同批旧文件里的过渡态不会照常出账', () => {
  for (const segment of [[['5', 'P1', 'paid'], ['', 'X', 'cancel']], [['', 'X', 'cancel'], ['5', 'P1', 'paid']]]) {
    const newer = entry('/新.xlsx', [...segment, ['8', 'P2', 'paid']], { headerBreaks: [4], rowNumbers: [2, 3, 5] });
    const older = entry('/旧.xlsx', [['100', 'X', 'pending']]);
    const rows = deps.buildBigAccountSelectionRows([newer, older]);
    assert.equal(rows.length, 3);
    const assigned = deps.applyBigAccountAssignmentsToFileEntries([newer, older], ['A1', 'A2', 'A1'].map((merchantId, rowIndex) => ({ merchantId, currency: 'USD', rowIndex })))
      .map((item) => ({ ...item, scope: 'template:1' }));
    assert.deepEqual(assigned[0].detailRows.slice(1).map((row) => row[1]), ['A1', 'A1', 'A2']);
    assert.throws(() => planPendingBills({ entries: assigned, hasBalance: () => false }), (error) => (
      error.code === 'PENDING_BILL_ROWS_INVALID' && /收支金额不同/.test(error.message)
    ));
  }
});

test('按重复表头分段：只有状态行的分段也要分配账户；没有识别值的说明行、没有勾选的模板照旧裁掉', () => {
  const blocksOf = (rows, options) => deps.identifyAccountBlocks(entry('/a.xlsx', rows, { headerBreaks: [3], rowNumbers: [2, 4], ...options }).detailRows)
    .map((block) => [block.blockOrdinal, block.startIndex, block.endIndex]);
  const rows = [['', 'X', 'cancel'], ['5', 'P1', 'paid']];
  assert.deepEqual(blocksOf(rows), [[0, 0, 0], [1, 1, 1]]);
  assert.deepEqual(blocksOf(rows, { enabled: false }), [[1, 1, 1]]);
  assert.deepEqual(blocksOf([['', '', 'cancel'], ['5', 'P1', 'paid']]), [[1, 1, 1]]);
  assert.deepEqual(blocksOf([['', '期初', ''], ['5', 'P1', 'paid']]), [[1, 1, 1]]);
  // 识别字段有内容、却取不到识别值的留下，由处理计划拒绝；没有账单日期的是说明行
  const missed = (billDate) => {
    const item = entry('/a.xlsx', [['', '', 'cancel'], ['5', 'P1', 'paid']], { headerBreaks: [3], rowNumbers: [2, 4] });
    item.detailRows.rowMetas[0].pendingBill.identityMissed = true;
    item.detailRows[1][0] = billDate;
    return deps.identifyAccountBlocks(item.detailRows).map((block) => block.startIndex);
  };
  assert.deepEqual([missed('2026-12-18'), missed('')], [[0, 1], [1]]);
});

test('重复表头上方识别账号：上一段金额清空的取消行仍算上一段，其中的对方账号不作下一段的候选', () => {
  const { matchMerchantIds } = require('../../../src/main-process/big-account-recognition');
  const { buildExpectedHeaderCandidates } = require('../../../src/backend/file-service');
  const { isZeroOrBlankAmount } = require('../../../src/backend/file-service/normalizers');
  Object.assign(deps, { matchMerchantIds, buildExpectedHeaderCandidates, isZeroOrBlankAmount });
  ['findHeaderRowNumbersInRawRows', 'buildBigAccountRecognitionBasis', 'finalizeBigAccountRecognitionBasis'].forEach((name) => { deps[name] = load(name); });
  const headers = ['日期', '流水号', '收入', '对方账号', '状态'];
  const candidates = (detailRows) => deps.finalizeBigAccountRecognitionBasis(deps.buildBigAccountRecognitionBasis({
    rawRows: [['ACCA'], headers, ['2026-12-18', 'P1', '5', '', 'paid'], ['2026-12-18', 'X', '', 'ACCC', 'cancel'], ['BANKB'], headers, ['2026-12-18', 'Y', '', '', 'cancel']],
    expectedSourceHeaders: headers,
    accountMappingByBankId: { BANKB: { clearingAccountId: 'ACCB' } },
    bidirectionalSubstring: true
  }), detailRows);
  const detail = (options) => entry('/a.xlsx', [['5', 'P1', 'paid'], ['', 'X', 'cancel'], ['', 'Y', 'cancel']], { headerBreaks: [6], rowNumbers: [3, 4, 7], ...options }).detailRows;
  const basis = candidates(detail());
  assert.deepEqual(basis.headerWindows.map((item) => item.candidateRows.flat().filter(Boolean)), [['ACCA'], ['BANKB']]);
  // 没有勾选的模板：没有金额的行照旧不算交易
  assert.deepEqual(candidates(detail({ enabled: false })).headerWindows[1].candidateRows.flat().includes('ACCC'), true);
});

test('【导出全部】分组：一组的行都已被之后的导入取代时略过；全部都没有时照旧交给生成报错', () => {
  deps.resolveGenerationGroupKey = require('../../../src/main-process/statement-channel-identity').resolveGenerationGroupKey;
  deps.getTemplateMappingConfig = (id) => ({ template: { id }, exportMappings: [], exportTargetFields: [] });
  const group = load('groupStatementEntriesForGeneration');
  const templateIds = (list) => group(list).map((item) => item.templateIds.join());
  const emptied = (templateId, rows = []) => ({ matchedTemplateId: templateId, detailRows: Object.assign([HEADER.slice(), ...rows], { rowMetas: [], pendingBillReplaced: true }) });
  const headerOnly = (templateId) => ({ matchedTemplateId: templateId, detailRows: Object.assign([HEADER.slice()], { rowMetas: [] }) });
  const normal = (templateId) => ({ ...entry('/乙.xlsx', [['5', 'P1', 'paid']]), matchedTemplateId: templateId });
  assert.deepEqual(templateIds([emptied(1), normal(2)]), ['2']);
  // 还剩期初余额说明行的同样略过；还有交易、或收支同时有值（留给生成报错）的不略过
  const rowOf = (credit, debit) => [['', 'A1', 'USD', credit, debit]];
  assert.deepEqual([rowOf('0', ''), rowOf('5', ''), rowOf('5', '5')].map((rows) => templateIds([emptied(1, rows), normal(2)])), [['2'], ['1', '2'], ['1', '2']]);
  assert.deepEqual(templateIds([emptied(1), normal(1), normal(2)]), ['1', '2']);
  assert.deepEqual(templateIds([headerOnly(1), normal(2)]), ['1', '2']);
  assert.deepEqual(templateIds([emptied(1), emptied(2)]), ['1', '2']);
});

test('Billflow 合并交付：只有取消类账单而清空的组不参与生成；另有交易被跨 Sheet 回填跳过的组留下，按回填的口径整批失败', () => {
  const plan = (issues) => {
    const cancelled = entry('/甲.xlsx', [['100', 'X', 'cancel']]);
    cancelled.detailRows.issues = issues;
    const normal = { ...entry('/乙.xlsx', [['5', 'P1', 'paid']]), scope: 'template:2' };
    [cancelled, normal].forEach(({ detailRows }) => { detailRows[1][1] = 'A1'; detailRows[1][2] = 'USD'; });
    const entries = applyPendingBillPlan([cancelled, normal], planPendingBills({ entries: [cancelled, normal], hasBalance: () => false, batchEndDate: '2026-12-18' }));
    return [...deps.listPendingEmptiedFileIndexes({ emptiedFileGroups: [[0]] }, entries)];
  };
  assert.deepEqual(plan([]), [0]);
  assert.deepEqual(plan([{ type: 'cross-sheet-backfill-skipped', rowNumber: 3 }]), []);
  assert.deepEqual([...deps.listPendingEmptiedFileIndexes(null, [])], []);
});

test('Pending 的错误在三个导入入口都带回逐行明细', () => {
  assert.deepEqual(['PENDING_BILL_ROWS_INVALID', 'CURRENCY_BIG_ACCOUNT_MISSING', 'ROW_CURRENCY_NOT_MAINTAINED', 'FILE_READ', undefined].map(deps.isDetailedImportErrorCode),
    [true, true, true, false, false]);
  assert.equal(source.split('isDetailedImportErrorCode(error.code)').length - 1, 3);
});
