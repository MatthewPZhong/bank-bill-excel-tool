'use strict';

// v3.2.35「存在Pending账单」的编排、回执摘要与记录页服务（spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §3–§5）
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildAutomationSummary, buildLogLines, buildNoticeLines, buildPendingBillConfig, createStatementPendingBills, isPendingBillEnabled, planIdentityUpdates
} = require('../../../src/main-process/statement-pending-bill');
const { EXPORT_HEADERS, createStatementPendingBillRecords } = require('../../../src/main-process/statement-pending-bill-records');
const { getStatementSessionEntries, mergeMappedDetailRows } = require('../../../src/main-process/statement-session');
const { buildLogicValueFeatureCandidate } = require('../../../src/backend/file-service/logic-value');
const { splitEntriesByLocation } = require('../../../src/main-process/statement-location-split');
const { ensureStatementPendingBillSupport } = require('../../../src/backend/database/migrations');
const { createStatementPendingBillRepository } = require('../../../src/backend/database/statement-pending-bill-repository');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');

const ACCOUNT = '6222020000001234';
const RULES = {
  pending: [{ seq: 1, conditions: [{ field: '状态', op: '等于', value: 'pending' }] }],
  clear: [],
  reverse: [{ seq: 1, conditions: [{ field: '状态', op: '等于', value: 'cancel' }] }]
};
const CONFIG = { identityFields: ['流水号'], rules: RULES };
const notice = (kind, overrides = {}) => ({
  kind, templateId: 3, merchantId: ACCOUNT, currency: 'USD', billDate: '2026-12-18', reversalDate: '', creditAmount: '100.5', debitAmount: '',
  identityLabel: 'TX-SECRET', pendingStateText: 'pending', finalStateText: '', reviewReason: '', fileIndex: 0, fileName: `${ACCOUNT}.xlsx`,
  sourceRowNumber: 5, ...overrides
});
const openRecord = (overrides = {}) => ({ billDate: '2026-12-18', reviewReason: '', ...overrides });

test('下发设置：没有勾选为 null；余额不是由发生额计算、设置不完整时拒绝，报错不带模板名', () => {
  const template = { id: 3, name: `${ACCOUNT}-US`, pendingBillConfig: CONFIG, featureFilters: [] };
  const on = [{ templateField: '存在Pending账单', mappedField: '是' }];
  assert.deepEqual([isPendingBillEnabled(on), isPendingBillEnabled([{ templateField: '存在Pending账单', mappedField: '' }]), isPendingBillEnabled(null)], [true, false, false]);
  assert.equal(buildPendingBillConfig(template, [], { balanceCalculated: false }), null);
  assert.equal(buildPendingBillConfig(template, on, { balanceCalculated: true }).templateId, 3);
  const rejected = (input, options, pattern) => assert.throws(() => buildPendingBillConfig(input, on, options), (error) => (
    error.code === 'PENDING_BILL_CONFIG_INVALID' && pattern.test(error.message) && !error.message.includes(ACCOUNT)
  ));
  rejected(template, { balanceCalculated: false }, /通过发生额计算/);
  rejected({ ...template, pendingBillConfig: null }, { balanceCalculated: true }, /设置不完整/);
});

test('回执：有未消除或需核对的记录为 warning，写笔数、日期与原因；只冲销或只留底为 ok；不写账号与识别值', () => {
  assert.deepEqual(buildAutomationSummary({ notices: [], outstanding: [] }), { status: 'ok', message: '' });
  const pending = buildAutomationSummary({ notices: [], outstanding: [openRecord({ billDate: '2026-12-19' }), openRecord(), openRecord()] });
  assert.deepEqual(pending, { status: 'warning', message: '存在 pending 记录：3 笔仍为过渡态（账单日期 2026-12-18、2026-12-19），已照常计入账单，等待终态' });
  const review = buildAutomationSummary({ notices: [], outstanding: [openRecord({ reviewReason: 'amount-mismatch' })] });
  assert.match(review.message, /1 笔需人工核对（账单日期 2026-12-18）：收支金额、账户或币种与记录不一致/);
  assert.equal(review.status, 'warning');
  const reversed = buildAutomationSummary({ notices: [notice('reversed', { reversalDate: '2026-12-20' }), notice('excluded')], outstanding: [] });
  assert.deepEqual(reversed, { status: 'ok', message: '已生成 1 笔反向明细（计入 2026-12-20）；1 笔取消类账单未计入账单（账单日期 2026-12-18）' });
  assert.equal(buildAutomationSummary({ notices: [notice('reversal-missing', { reversalDate: '2026-12-20' })], outstanding: [] }).status, 'warning');
  // 与已有记录对不上而没有计入的行：记录已标记处理时也要提醒；已在之前计入、状态不认识的写进说明
  const omitted = buildAutomationSummary({ notices: [notice('review', { reviewReason: 'amount-mismatch', omitted: true })], outstanding: [] });
  assert.deepEqual(omitted, { status: 'warning', message: '存在 pending 记录：1 行与已有记录对不上，未计入本次账单，请核对' });
  assert.deepEqual(buildAutomationSummary({ notices: [notice('already-billed')], outstanding: [], unmatched: [{ count: 2 }] }),
    { status: 'ok', message: '1 行已在之前的日期计入，未重复出账；2 行的状态不在判定规则里，已按普通账单处理' });
  // 已是取消类终态、还不能冲销的不写成仍为过渡态
  //   按记录判断：之后的文件里没有这一笔时原因也不变
  assert.match(buildAutomationSummary({ notices: [], outstanding: [openRecord(), openRecord({ finalBatchDate: '2026-12-18' })] }).message,
    /2 笔未消除（账单日期 2026-12-18），已照常计入账单，其中 1 笔已变为取消类终态、等之后的账单再冲销/);
  [pending, review, reversed, omitted].forEach(({ message }) => assert.doesNotMatch(message, /1234|SECRET|100\.5/));
});

test('弹窗逐笔列出完整信息；日志只留账号末 4 位，不写识别值、金额与文件名', () => {
  const plan = { notices: [notice('reversed', { reversalDate: '2026-12-20', finalStateText: 'cancel' })], unmatched: [{ fileIndex: 0, fileName: 'a.xlsx', count: 2 }],
    traces: [{ fileIndex: 1, sourceRowNumber: 9, merchantId: ACCOUNT, currency: 'USD', billDate: '2026-12-18' }] };
  assert.deepEqual(buildNoticeLines(plan), [
    `2026-12-18，账户：${ACCOUNT}（USD），识别值：TX-SECRET，收入 100.5，已变为「cancel」，已生成反向明细，计入 2026-12-20`,
    'a.xlsx：2 行的状态不在判定规则里，已按普通账单处理'
  ]);
  const lineOf = (kind, overrides) => buildNoticeLines({ notices: [notice(kind, overrides)], unmatched: [] })[0];
  assert.match(lineOf('review', { reviewReason: 'changed-after-clear', omitted: true }), /可能不是同一笔；文件里的这一行未计入本次账单$/);
  assert.match(lineOf('review', { reviewReason: 'state-unmatched', finalStateText: 'failed' }), /不在判定规则里（「failed」），请在【设置】中补充规则$/);
  assert.match(lineOf('already-billed'), /已在 2026-12-18 的账单计入，文件里的这一行不重复出账$/);
  const log = buildLogLines(plan).join('\n');
  assert.match(log, /模板编号 3，第 1 个文件 第 5 行，账户号：\*+1234（USD），账单日期：2026-12-18，生成反向明细（冲销日 2026-12-20）/);
  assert.match(log, /第 2 个文件 第 9 行，账户号：\*+1234（USD），账单日期：2026-12-18，同一笔已由记录或同批另一行处理，该行未计入本次账单/);
  assert.doesNotMatch(log, /6222|SECRET|100\.5|xlsx/);
});

test('改识别字段：重算每条记录；算不出、为空或重复时拒绝保存', () => {
  const stored = (id, source) => ({ id, identityKey: `["${source.流水号}"]`, merchantId: ACCOUNT, currency: 'USD', billDate: '2026-12-18', pendingSource: source });
  const records = [stored(1, { 流水号: 'A', 参考号: 'R1' }), stored(2, { 流水号: 'B', 参考号: 'R2' })];
  assert.deepEqual(planIdentityUpdates({ records, config: CONFIG }), []);
  assert.deepEqual(planIdentityUpdates({ records, config: { ...CONFIG, identityFields: ['参考号', '流水号'] } }),
    [{ id: 1, identityKey: '["R1","A"]', identityLabel: 'R1 + A' }, { id: 2, identityKey: '["R2","B"]', identityLabel: 'R2 + B' }]);
  const rejected = (list, fields) => assert.throws(() => planIdentityUpdates({ records: list, config: { ...CONFIG, identityFields: fields } }),
    (error) => error.code === 'PENDING_BILL_IDENTITY_CONFLICT' && /已有的 1 笔记录/.test(error.message));
  rejected([records[0], stored(2, { 流水号: 'B', 参考号: 'R1' })], ['参考号']);
  rejected([records[0], stored(2, { 流水号: 'B', 参考号: '' })], ['参考号']);
  rejected([records[0], stored(2, { 流水号: 'B' })], ['参考号']);
  assert.deepEqual(planIdentityUpdates({ records, config: null }), []);
});

test('改识别字段：过渡态、终态两份明细都要算得出且相同，否则拒绝；识别值的取法没变时不重算、不拦', () => {
  const byPartial = { ...CONFIG, identityFields: [buildLogicValueFeatureCandidate('1')] };
  const filters = (partialStart, sourceField = '流水号', name = '流水尾段') => [{
    id: '1', name, sourceField, separator: 'partial', length: null, letterPrefixCount: null, digitsOnly: false, sample: '', partialStart
  }];
  const record = (overrides = {}) => ({
    id: 1, identityKey: '["TX5"]', merchantId: ACCOUNT, currency: 'USD', billDate: '2026-12-18',
    pendingSource: { 流水号: 'PND-TX5', 摘要: 'XXold' }, finalSource: { 流水号: 'FIN-TX5', 摘要: '' }, ...overrides
  });
  const plan = (records, partialStart, sourceField, extra = {}) => planIdentityUpdates({ records, config: byPartial, featureFilters: filters(partialStart, sourceField), ...extra });
  const rejected = (run) => assert.throws(run, (error) => error.code === 'PENDING_BILL_IDENTITY_CONFLICT' && /过渡态与终态的识别值不同/.test(error.message));
  assert.deepEqual(plan([record()], 5), []);
  assert.deepEqual(plan([record()], 6).map((item) => item.identityKey), ['["X5"]']);
  // 起始位改到前缀里：两种状态截出的值不同；终态那份为空、缺字段
  rejected(() => plan([record()], 1));
  rejected(() => plan([record()], 3, '摘要'));
  rejected(() => plan([record({ finalSource: { 摘要: 'x' } })], 6));
  // 只有终态明细（首次就是取消）的按它算
  assert.deepEqual(plan([record({ pendingSource: null })], 1).map((item) => item.identityKey), ['["FIN-TX5"]']);
  // 只改了特征值名称、判定规则：已有记录即使算不出也不拦
  const broken = record({ pendingSource: null, finalSource: null });
  const previous = { config: { ...byPartial, rules: {} }, featureFilters: filters(5, '流水号', '旧名称') };
  assert.deepEqual(plan([broken], 5, '流水号', { previous }), []);
  rejected(() => plan([broken], 6, '流水号', { previous }));
  rejected(() => plan([broken], 5, '流水号', { previous: { config: null, featureFilters: [] } }));
});

test('识别字段用部分值特征值：改起始位时按保存的原始明细重算，截到相同或取不到值时拒绝保存', () => {
  const byPartial = { ...CONFIG, identityFields: [buildLogicValueFeatureCandidate('1')] };
  const filters = (partialStart) => [{
    id: '1', name: '流水尾段', sourceField: '流水号', separator: 'partial', length: null, letterPrefixCount: null, digitsOnly: false, sample: '', partialStart
  }];
  const records = ['PND-A1', 'PND-B1'].map((number, index) => ({
    id: index + 1, identityKey: JSON.stringify([number.slice(4)]), merchantId: ACCOUNT, currency: 'USD', billDate: '2026-12-18', pendingSource: { 流水号: number }
  }));
  assert.deepEqual(planIdentityUpdates({ records, config: byPartial, featureFilters: filters(5) }), []);
  assert.deepEqual(planIdentityUpdates({ records, config: byPartial, featureFilters: filters(4) }),
    [{ id: 1, identityKey: '["-A1"]', identityLabel: '-A1' }, { id: 2, identityKey: '["-B1"]', identityLabel: '-B1' }]);
  const rejected = (partialStart, count) => assert.throws(() => planIdentityUpdates({ records, config: byPartial, featureFilters: filters(partialStart) }),
    (error) => error.code === 'PENDING_BILL_IDENTITY_CONFLICT' && error.message.includes(`已有的 ${count} 笔记录`));
  rejected(6, 1);
  rejected(7, 2);
});

function createPendingBills({ logged = true, listOpen = () => [openRecord()] } = {}) {
  const calls = [];
  const repository = {
    listOpen,
    saveBatch: (records) => { calls.push(['save', records.map((item) => item.templateName)]); return [{ id: 1 }]; },
    restore: (before) => { calls.push(['restore', before]); }
  };
  return {
    calls,
    service: createStatementPendingBills({
      getRepository: () => repository, getTemplateName: () => 'DEMO-US', listSiblingTemplateIds: () => [], createBalanceLookup: () => () => false,
      appendActivityLogEntry: (entry) => { calls.push(['log', entry.level]); return logged; }, randomUUID: () => 'batch'
    })
  };
}
const planOf = (notices) => ({ notices, mutations: [{ templateId: 3 }], templateIds: [3], unmatched: [], traces: [] });

test('写入顺序：先写日志再写记录；日志写不进时不写记录、返回 null；需核对的记为 warning', () => {
  const normal = createPendingBills();
  const run = normal.service.commit(planOf([notice('recorded')]));
  assert.deepEqual([normal.calls, run.summary, run.automation.status], [[['log', 'info'], ['save', ['DEMO-US']]], '记录过渡态 1 笔', 'warning']);
  const review = createPendingBills();
  review.service.commit(planOf([notice('review', { reviewReason: 'amount-mismatch' })]));
  assert.deepEqual(review.calls[0], ['log', 'warning']);
  const blocked = createPendingBills({ logged: false });
  assert.equal(blocked.service.commit(planOf([notice('recorded')])), null);
  assert.deepEqual(blocked.calls, [['log', 'info']]);
});

test('记录已写入、返回撤回函数之前出错：立即撤回并抛出原错误', () => {
  const { service, calls } = createPendingBills({ listOpen: () => { throw new Error('读取失败'); } });
  assert.throws(() => service.commit(planOf([notice('recorded')])), /读取失败/);
  assert.deepEqual(calls.map(([name]) => name), ['log', 'save', 'restore']);
});

test('收尾：生成成功时带上提示；没有结果或返回错误时撤回记录', () => {
  const settled = (result) => {
    const { service, calls } = createPendingBills();
    const run = service.commit(planOf([notice('recorded')]));
    return [service.settle(run, result), calls.some(([name]) => name === 'restore')];
  };
  const [ok, okRolledBack] = settled({ status: 'success', message: '已生成' });
  assert.deepEqual([ok.message, ok.pendingBillLines.length, okRolledBack], ['已生成；Pending账单：记录过渡态 1 笔', 1, false]);
  assert.equal(settled({ status: 'warning', message: '余额未写入' })[1], false);
  assert.deepEqual([settled({ status: 'error' })[1], settled(null)[1]], [true, true]);
  const untouched = { status: 'success' };
  assert.equal(createPendingBills().service.settle(null, untouched), untouched);
});

function createRecords({ logged = true, savePath = '/out/a.xlsx', stored = [] } = {}) {
  const calls = [];
  const rows = stored.map((item, index) => ({
    id: index + 1, templateId: 3, status: 'open', resolution: '', billDate: '2026-12-18', merchantId: ACCOUNT, currency: 'USD', creditAmount: '100',
    debitAmount: '', identityLabel: 'TX1', pendingStateText: 'pending', finalStateText: '', reversalDate: '', reviewReason: '',
    recordedAt: '2026-12-18T01:00:00.000Z', resolvedAt: '', pendingSource: { 流水号: 'TX1', 状态: 'pending' }, finalSource: null, ...item
  }));
  const service = createStatementPendingBillRecords({
    getRepository: () => ({
      get: (id) => rows.find((row) => row.id === Number(id)) || null,
      listPage: (query) => { calls.push(['page', query]); return { total: rows.length, rows }; },
      listAll: () => rows,
      markHandled: (id) => { calls.push(['handled', id]); return true; }
    }),
    getTemplateName: () => 'DEMO-US',
    pickSavePath: async (name) => { calls.push(['pick', name]); return savePath; },
    sanitizeFileName: (name) => name,
    writeWorkbookRows: (payload) => { calls.push(['write', payload]); },
    appendActivityLogEntry: (entry) => { calls.push(['log', entry]); return logged; }
  });
  return { service, calls };
}

test('记录页查询：缺少模板时报错；日期不合法时不过滤；状态与说明随记录给出', () => {
  const { service, calls } = createRecords({ stored: [{}, { reviewReason: 'amount-mismatch' }, { status: 'resolved', resolution: 'reversed', reversalDate: '2026-12-20' }] });
  assert.equal(service.list({}).status, 'error');
  assert.equal(createRecords({ stored: [{ finalStateText: '', finalBatchDate: '2026-12-19' }] }).service.list({ templateId: 3 }).rows[0].note, '已变为取消类终态，等之后的账单再生成反向明细');
  const page = service.list({ templateId: 3, date: '不是日期', query: ' TX ' });
  assert.deepEqual([calls[0][1].date, calls[0][1].query, calls[0][1].status], ['', 'TX', 'open']);
  assert.deepEqual(page.rows.map((row) => [row.stateText, row.note]), [
    ['等待终态', ''], ['需核对', '收支金额、账户或币种与记录不一致'], ['已冲销', '已变为终态，已生成反向明细']
  ]);
});

test('记录页查看与导出：过渡态、终态两份明细各成列；取消、没有记录、写不出分别返回', async () => {
  const stored = [{ status: 'resolved', resolution: 'reversed', finalStateText: 'cancel', reversalDate: '2026-12-20', finalSource: { 流水号: 'TX1', 状态: 'cancel', 备注: 'x' } }];
  const { service, calls } = createRecords({ stored });
  assert.deepEqual(service.get({ id: 1 }).fields, ['流水号', '状态', '备注']);
  assert.equal(service.get({ id: 99 }).errorCode, 'PENDING_BILL_RECORD_MISSING');
  assert.equal((await service.exportRecords({ templateId: 3, status: 'resolved' })).rowCount, 1);
  const { rows } = calls.find(([name]) => name === 'write')[1];
  assert.deepEqual(rows[0].slice(EXPORT_HEADERS.length), ['过渡态明细·流水号', '过渡态明细·状态', '终态明细·流水号', '终态明细·状态', '终态明细·备注']);
  assert.deepEqual(rows[1].slice(EXPORT_HEADERS.length), ['TX1', 'pending', 'TX1', 'cancel', 'x']);
  assert.match(calls.find(([name]) => name === 'pick')[1], /^DEMO-US_Pending账单记录_已消除_\d{8}_\d{6}\.xlsx$/);
  assert.deepEqual(await createRecords({ stored, savePath: '' }).service.exportRecords({ templateId: 3 }), { status: 'cancelled' });
  assert.equal((await createRecords().service.exportRecords({ templateId: 3 })).errorCode, 'PENDING_BILL_EXPORT_EMPTY');
});

test('标记已处理：列表打开之后记录有更新时不改，也不写日志', () => {
  const { service, calls } = createRecords({ stored: [{ updatedAt: '2026-12-19T01:00:00.000Z' }] });
  assert.equal(service.list({ templateId: 3 }).rows[0].updatedAt, '2026-12-19T01:00:00.000Z');
  calls.length = 0;
  [{ id: 1, updatedAt: '2026-12-18T01:00:00.000Z' }, { id: 1 }].forEach((payload) => {
    assert.equal(service.markHandled(payload).errorCode, 'PENDING_BILL_RECORD_CHANGED');
  });
  assert.deepEqual(calls, []);
  assert.equal(service.markHandled({ id: 1, updatedAt: '2026-12-19T01:00:00.000Z' }).status, 'success');
});

test('标记已处理：先写日志再改；日志写不进或已不在未消除里时不改；日志不写账号与识别值', () => {
  const normal = createRecords({ stored: [{}] });
  assert.equal(normal.service.markHandled({ id: 1 }).status, 'success');
  assert.deepEqual(normal.calls.map(([name]) => name), ['log', 'handled']);
  assert.doesNotMatch(JSON.stringify(normal.calls[0][1]), /6222|TX1|DEMO/);
  const blocked = createRecords({ stored: [{}], logged: false });
  assert.deepEqual([blocked.service.markHandled({ id: 1 }).errorCode, blocked.calls.length], ['PENDING_BILL_LOG_FAILED', 1]);
  const changed = createRecords({ stored: [{ status: 'resolved', resolution: 'cleared' }] });
  assert.deepEqual([changed.service.markHandled({ id: 1 }).errorCode, changed.calls.length], ['PENDING_BILL_RECORD_CHANGED', 0]);
});

test('笔数很多时：日志逐笔都写，弹窗先列需核对与未计入的，其余说明去处', () => {
  const base = { templateId: 1, merchantId: 'A0001234', currency: 'USD', billDate: '2026-12-18', reversalDate: '', creditAmount: '1', debitAmount: '', identityLabel: 'X', reviewReason: '', fileIndex: 0 };
  const notices = Array.from({ length: 250 }, (_item, index) => ({ ...base, kind: 'still-pending', sourceRowNumber: index + 2 }))
    .concat({ ...base, kind: 'review', reviewReason: 'amount-mismatch', omitted: true, sourceRowNumber: 900, identityLabel: 'LAST' });
  const plan = { notices, unmatched: [], traces: [] };
  const log = buildLogLines(plan);
  assert.equal(log.length, 251);
  assert.match(log[250], /第 900 行.*该行未计入本次账单$/);
  const lines = buildNoticeLines(plan);
  assert.equal(lines.length, 31);
  assert.match(lines[0], /识别值：LAST.*未计入本次账单$/);
  assert.match(lines[30], /共 251 笔.*活动日志/);
  const moved = buildNoticeLines({ notices: [{ ...base, kind: 'cleared', omitted: true, finalStateText: 'paid', sourceRowNumber: 2 }], unmatched: [] });
  assert.match(moved[0], /记录已消除；已在 2026-12-18 的账单计入，文件里的这一行不重复出账$/);
});

test('分几次导入重做同一天：同一笔以最后一次重做的为准，那次没有输出的也不再取之前的；普通行照常全部保留', () => {
  const entry = (batch, decided, rows) => Object.assign([['BillDate', 'Remark'], ...rows.map(([text]) => ['2026-12-20', text])], {
    rowMetas: rows.map(([, token], index) => ({ sourceRowNumber: index + 2, ...(token ? { pendingBillToken: token } : {}) })),
    pendingBill: { processed: true, batch, decided }
  });
  const merged = mergeMappedDetailRows([
    entry('一', ['K1', 'K2', 'K3'], [['普通 1'], ['反向 旧', 'K1'], ['原账单 旧', 'K2'], ['另一币种', 'K3']]),
    entry('二', ['K1', 'K2'], [['普通 1'], ['反向 新', 'K1']]),
    entry('二', ['K1', 'K2'], [['反向 同批另一份', 'K1']])
  ]);
  assert.deepEqual(merged.slice(1).map((row) => row[1]), ['普通 1', '另一币种', '普通 1', '反向 新', '反向 同批另一份']);
  assert.deepEqual(merged.rowMetas.map((meta) => meta.sourceRowNumber), [2, 5, 2, 3, 2]);
});

// 经服务层：条目带生成组，渠道子模板由 listSiblingTemplateIds 给出
const HEADER = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount', 'Status'];
function pendingEntry(rows, { filePath, templateId, scope, bankName = 'B' }) {
  const states = { pending: 'pending', cancel: 'reverse', paid: 'clear' };
  const detailRows = [HEADER.slice(), ...rows.map(([date, , credit, status]) => [date, ACCOUNT, 'USD', credit, '', status])];
  detailRows.rowMetas = rows.map(([, id, , status], index) => ({
    sourceRowNumber: index + 2,
    pendingBill: { state: states[status], matched: [states[status]], parts: [id], unverified: false, stateText: status, source: [id], targets: ['Status'] }
  }));
  detailRows.pendingBill = { headers: ['流水号'], templateId };
  detailRows.singleDateFilter = { bankName, usesBalance: true, batchOnly: true, droppedRows: [] };
  return { filePath, scope, detailRows };
}
function createChannelService(records, siblings) {
  const listed = [];
  const repository = {
    listByTemplates: (ids) => { const unique = new Set(ids.map(Number)); return records.filter((item) => unique.has(item.templateId)); },
    listOpen: (ids) => { listed.push(ids.slice().sort()); return records.filter((item) => ids.includes(item.templateId) && item.status === 'open'); },
    saveBatch: () => [{ id: 1 }],
    restore: () => {}
  };
  return {
    listed,
    service: createStatementPendingBills({
      getRepository: () => repository, getTemplateName: () => 'DEMO', listSiblingTemplateIds: () => siblings, createBalanceLookup: () => () => true,
      appendActivityLogEntry: () => true, randomUUID: () => 'batch'
    })
  };
}
const outputRow = (date, credit, debit) => ({ BillDate: date, MerchantId: ACCOUNT, Currency: 'USD', 'Credit Amount': credit, 'Debit Amount': debit, Status: 'x' });
const storedRecord = (overrides) => ({
  id: 1, uid: 'u1', templateId: 1, identityKey: '["X"]', identityLabel: 'X', merchantId: ACCOUNT, currency: 'USD', billDate: '2026-12-18', creditAmount: '100', debitAmount: '',
  status: 'open', resolution: '', reviewReason: '', billed: true, outputRows: [outputRow('2026-12-18', '100', '')], reversalDate: '', reversalRows: [], reversalAlone: [],
  finalBatchDate: '', ...overrides
});

test('同一渠道一次导入同一子模板的两份文件：没有参与的子模板的反向明细只带上一次', () => {
  const reversed = storedRecord({ status: 'resolved', resolution: 'reversed', reversalDate: '2026-12-20', reversalRows: [outputRow('2026-12-20', '', '100')] });
  const { service } = createChannelService([reversed], [1, 2]);
  const entries = ['/a.xlsx', '/b.xlsx'].map((filePath, index) => pendingEntry([['2026-12-20', `P${index}`, '3', 'paid']], { filePath, templateId: 2, scope: 'channel:9' }));
  const { entries: next, plan } = service.plan(entries, entries);
  assert.deepEqual(next.flatMap((entry) => entry.detailRows.slice(1)).map((row) => [row[3], row[4]]), [['3', ''], ['', '100'], ['3', '']]);
  assert.deepEqual(plan.notices.map((item) => item.kind), ['reversal-repeated']);
});

test('Billflow 回执按整个渠道查未消除的记录：本批没有参与的子模板有 pending 时同样为 warning', () => {
  const { service, listed } = createChannelService([storedRecord({})], [1, 2]);
  const entries = [pendingEntry([['2026-12-20', 'P1', '3', 'paid']], { filePath: '/b.xlsx', templateId: 2, scope: 'channel:9' })];
  const run = service.commit(service.plan(entries, entries, { batchEndDate: '2026-12-20' }).plan, { automation: true });
  assert.deepEqual([listed, run.automation.status], [[[1, 2]], 'warning']);
  assert.match(run.automation.message, /1 笔仍为过渡态（账单日期 2026-12-18）/);
});

test('Billflow 任务里一个生成组只有首次取消的账单：别的组有交易时照常继续并给出这些文件；全部都没有交易、或界面导入时仍拒绝', () => {
  const empty = pendingEntry([['2026-12-20', 'X', '22', 'cancel']], { filePath: '/a.xlsx', templateId: 1, scope: 'template:1' });
  const normal = pendingEntry([['2026-12-20', 'P', '5', 'paid']], { filePath: '/b.xlsx', templateId: 2, scope: 'template:2' });
  const options = { batchEndDate: '2026-12-20' };
  // 冲销日没有余额：首次取消只留底
  const fresh = createStatementPendingBills({
    getRepository: () => ({ listByTemplates: () => [] }), getTemplateName: () => '', listSiblingTemplateIds: () => [], createBalanceLookup: () => () => false,
    appendActivityLogEntry: () => true, randomUUID: () => 'batch'
  });
  const { plan, entries } = fresh.plan([empty, normal], [empty, normal], options);
  assert.deepEqual([plan.emptiedFileGroups, plan.notices.map((item) => item.kind), entries.map((entry) => entry.detailRows.length - 1)], [[[0]], ['excluded'], [0, 1]]);
  const rejected = (run) => assert.throws(run, (error) => error.code === 'PENDING_BILL_NO_ROWS');
  rejected(() => fresh.plan([empty], [empty], options));
  rejected(() => fresh.plan([empty, normal], [empty, normal]));
});

test('不同地区共用模板：拆分账单第一行的占位行归到它自己的地区；那个地区在文件里没有交易时不带上，也不影响按行号的提示', () => {
  const header = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'];
  const entryOf = (rows) => {
    const detailRows = [header].concat(rows.map(([, ...row]) => row));
    detailRows.rowMetas = rows.map(([sourceRowNumber, , , , , , lead]) => ({ sourceRowNumber, pendingBill: { lead: Boolean(lead), placeholder: Boolean(lead) } }));
    detailRows.forEach((row) => { row.length = Math.min(row.length, 5); });
    detailRows.issues = [{ type: 'currency-unmapped', rowNumber: 3 }];
    return { filePath: '/a.xlsx', detailRows };
  };
  const locate = (_merchantId, currency) => ({ USD: 'US', EUR: 'GB' }[currency] || '');
  const split = (rows) => splitEntriesByLocation({ entries: [entryOf(rows)], locations: ['GB', 'US'], locate })
    .map(({ location, entries }) => [location, entries[0].detailRows.slice(1).map((row) => row[2]), entries[0].detailRows.issues.length]);
  const placeholder = [3, '2026-12-18', 'A1', 'USD', '0', '', true];
  const fee = [3, '2026-12-18', 'A1', 'EUR', '', '2'];
  assert.deepEqual(split([[2, '2026-12-18', 'A1', 'USD', '5', ''], placeholder, fee]), [['GB', ['EUR'], 1], ['US', ['USD', 'USD'], 0]]);
  assert.deepEqual(split([[2, '2026-12-18', 'A1', 'EUR', '5', ''], placeholder, fee]), [['GB', ['EUR', 'EUR'], 1]]);
  // 占位行没写币种、查不到地区：随同一源行的其他行走
  const unknown = [3, '2026-12-18', 'A1', '', '0', '', true];
  assert.deepEqual(split([[2, '2026-12-18', 'A1', 'USD', '5', ''], unknown, fee]), [['GB', ['', 'EUR'], 1], ['US', ['USD'], 0]]);
});

test('不同地区共用模板【导出全部】：取消那一笔的导入在原地区只有没勾选的子模板，拆地区后也不再带出之前的', () => {
  const header = ['BillDate', 'MerchantId', 'Currency', 'Credit Amount', 'Debit Amount'];
  const entryOf = (filePath, rows, pendingBill) => ({
    filePath,
    detailRows: Object.assign([header, ...rows.map(([currency, credit]) => ['2026-12-18', 'A1', currency, credit, ''])], {
      rowMetas: rows.map(([, , token], index) => ({ sourceRowNumber: index + 2, ...(token ? { pendingBillToken: token } : {}) })),
      ...(pendingBill ? { pendingBill: { processed: true, ...pendingBill } } : {})
    })
  });
  const first = entryOf('/一.xlsx', [['EUR', '100', 'X'], ['EUR', '1']], { batch: '一', decided: ['X'] });
  // 第二批：勾选的子模板只剩美区交易，欧区的交易在没勾选的子模板里
  const entries = [first, entryOf('/二甲.xlsx', [['USD', '20']], { batch: '二', decided: ['X'] }), entryOf('/二乙.xlsx', [['EUR', '7']])];
  const locate = (_merchantId, currency) => ({ USD: 'US', EUR: 'GB' }[currency] || '');
  const groups = splitEntriesByLocation({ entries, locations: ['GB', 'US'], locate });
  const credits = Object.fromEntries(groups.map((group) => [group.location, mergeMappedDetailRows(group.entries.map((entry) => entry.detailRows)).slice(1).map((row) => row[3])]));
  assert.deepEqual(credits, { GB: ['1', '7'], US: ['20'] });
  // 会话仍保存原条目，原条目不改；行号与行一一对应
  assert.equal(groups[0].entries[0].splitSource, first);
  assert.equal(first.detailRows.length, 3);
  assert.deepEqual(groups[0].entries[0].detailRows.rowMetas.map((meta) => meta.sourceRowNumber), [3]);
});

test('【导出全部】取会话条目时先去掉已被取代的行：之后子模板移出渠道、分到别的组也不会再带出；最近一次导入的取法不变', () => {
  const entryOf = (id, rows, pendingBill) => ({
    id, filePath: `/${id}.xlsx`,
    detailRows: Object.assign([['BillDate', 'Credit Amount'], ...rows.map(([credit]) => ['2026-12-18', credit])], {
      rowMetas: rows.map(([, token], index) => ({ sourceRowNumber: index + 2, ...(token ? { pendingBillToken: token } : {}) })),
      pendingBill: { processed: true, ...pendingBill }
    })
  });
  const session = {
    fileEntries: [
      entryOf('甲', [['100', 'X'], ['2']], { batch: '一', decided: ['X'] }), entryOf('丙', [['100', 'X']], { batch: '一', decided: ['X'] }), entryOf('乙', [['5']], { batch: '二', decided: ['X'] })
    ],
    batches: [{ id: 'b1', entryIds: ['甲'] }],
    currentBatchId: 'b1'
  };
  const credits = (scope) => getStatementSessionEntries(session, scope).map((entry) => entry.detailRows.slice(1).map((row) => row[1]));
  assert.deepEqual(credits('all'), [['2'], [], ['5']]);
  assert.deepEqual(getStatementSessionEntries(session, 'all').map((entry) => Boolean(entry.detailRows.pendingBillReplaced)), [true, true, false]);
  assert.deepEqual([credits('current'), session.fileEntries[0].detailRows.length], [[['100', '2']], 3]);
});

test('处理时一并核对「重复账单过滤」会去掉的行：原始内容相同、识别值不同的两笔拒绝，不写记录', () => {
  const { service } = createChannelService([], []);
  const entry = pendingEntry([['2026-12-20', 'X', '3', 'pending'], ['2026-12-20', 'Y', '3', 'pending']], { filePath: '/a.xlsx', templateId: 1, scope: 'template:1' });
  entry.detailRows.rowMetas.forEach((meta) => { meta.sourceRowKey = 'K'; });
  assert.throws(() => service.plan([entry], [entry]), (error) => (
    error.code === 'PENDING_BILL_ROWS_INVALID' && /第 2、3 行：原始内容与另一行完全相同.*关闭「重复账单过滤」/.test(error.detailLines.join())
  ));
});

// 真实的记录库；balances 为余额管理里的 银行@日期
function createHeldWorld() {
  const db = new DatabaseSync(':memory:');
  ensureStatementPendingBillSupport(db);
  const repository = createStatementPendingBillRepository(db);
  const balances = new Set(['测试银行@2026-12-18', '另一家银行@2026-12-18']);
  const service = createStatementPendingBills({
    getRepository: () => repository, getTemplateName: () => 'DEMO', listSiblingTemplateIds: () => [],
    createBalanceLookup: () => ({ bankName, billDate }) => balances.has(`${bankName}@${billDate}`), appendActivityLogEntry: () => true, randomUUID
  });
  // groups：一次导入里的各个生成组 [{ rows, written, templateId, bankName, filePath }]；written：余额有没有写进去
  const importGroups = (groups, { status = groups.every((group) => group.written !== false) ? 'success' : 'manual-balance-required' } = {}) => {
    const items = groups.map((group) => ({ written: true, templateId: 1, bankName: '测试银行', filePath: '/a.xlsx', ...group }));
    const entries = items.map((item) => pendingEntry(item.rows, { ...item, scope: `template:${item.templateId}` }));
    service.startImport();
    const planned = service.plan(entries, entries);
    const run = service.commit(planned.plan);
    items.forEach(({ rows, bankName, written }, index) => {
      service.noteBalance({ bankName, detailRows: planned.entries[index].detailRows, written });
      if (written) rows.forEach(([date]) => balances.add(`${bankName}@${date}`));
    });
    return { result: service.settle(run, { status, message: '' }), detailRows: planned.entries.map((entry) => entry.detailRows) };
  };
  const importRows = (rows, options = {}) => {
    const { result, detailRows: [detailRows] } = importGroups([{ rows, ...options }]);
    return { result, detailRows, output: detailRows.slice(1).map((row) => [row[0], row[3], row[4]]) };
  };
  const confirm = (detailRows, bankName = '测试银行') => service.noteBalance({ bankName, detailRows, written: true });
  const records = () => repository.listAll().map((item) => [item.identityLabel, item.status, item.resolution, item.reviewReason, item.reversalDate]);
  return { importGroups, importRows, confirm, records };
}
const [HELD_1, HELD_2] = [['2026-12-18', 'X', '100', 'pending'], [['2026-12-18', 'X', '100', 'cancel'], ['2026-12-19', 'Y', '20', 'paid']]];

test('那天原有余额、这次没有写入：记录先不保存；不确认就继续导入时按无法确认处理，不自动冲销', () => {
  const world = createHeldWorld();
  const first = world.importRows([HELD_1], { written: false });
  assert.deepEqual([first.output.length, world.records()], [1, []]);
  assert.match(first.result.message, /1 笔的记录等余额写入后再保存/);
  const next = world.importRows(HELD_2);
  assert.deepEqual([next.output, world.records()], [[['2026-12-19', '20', '']], [['X', 'open', '', 'not-recorded', '']]]);
});

test('确认并写入余额后补存记录，之后照常冲销；余额写入的不是那一天时不补存', () => {
  const world = createHeldWorld();
  const first = world.importRows([HELD_1], { written: false });
  world.confirm([first.detailRows[0], ['2026-12-20', ...first.detailRows[1].slice(1)]]);
  assert.deepEqual(world.records(), []);
  world.confirm(first.detailRows);
  assert.deepEqual(world.records(), [['X', 'open', '', '', '']]);
  world.confirm(first.detailRows);
  assert.equal(world.records().length, 1);
  assert.deepEqual([world.importRows(HELD_2).output.length, world.records()], [2, [['X', 'resolved', 'reversed', '', '2026-12-19']]]);
});

test('已有记录的一笔：余额没写入时恢复原来的记录，账里仍是原来的内容，之后仍能冲销', () => {
  const world = createHeldWorld();
  world.importRows([HELD_1]);
  const redo = world.importRows([['2026-12-18', 'X', '100', 'cancel'], ['2026-12-18', 'Z', '1', 'paid']], { written: false });
  assert.deepEqual([redo.output.length, world.records()], [1, [['X', 'open', '', '', '']]]);
  world.importRows(HELD_2);
  assert.deepEqual(world.records(), [['X', 'resolved', 'reversed', '', '2026-12-19']]);
  // 记录在这期间已变过：余额再写入时不拿旧的变更盖掉
  world.confirm(redo.detailRows);
  assert.deepEqual(world.records(), [['X', 'resolved', 'reversed', '', '2026-12-19']]);
});

test('那天原来没有余额、或同批别的日期已写入：照常保存；又导入同一天后，之前暂缓的作废', () => {
  const world = createHeldWorld();
  world.importRows([['2026-12-19', 'X', '100', 'pending']], { written: false });
  assert.deepEqual(world.records(), [['X', 'open', '', '', '']]);
  const again = createHeldWorld();
  const first = again.importRows([HELD_1], { written: false });
  again.importRows([['2026-12-18', 'Z', '1', 'paid']]);
  again.confirm(first.detailRows);
  assert.deepEqual(again.records(), []);
});

test('暂缓后换一个文件名重做同一天：仍认得是同一笔，【导出全部】只带出最后一次的；已取消的不再带出', () => {
  const exported = (imports) => mergeMappedDetailRows(imports.map((item) => item.detailRows)).slice(1).map((row) => [row[0], row[3], row[5]]);
  const world = createHeldWorld();
  const imports = [world.importRows([HELD_1], { written: false }), world.importRows([HELD_1], { written: false, filePath: '/b.xlsx' })];
  assert.deepEqual([exported(imports), world.records()], [[['2026-12-18', '100', 'pending']], []]);
  imports.push(world.importRows([HELD_1], { filePath: '/c.xlsx' }));
  assert.deepEqual([exported(imports), world.records()], [[['2026-12-18', '100', 'pending']], [['X', 'open', '', '', '']]]);
  const cancelled = createHeldWorld();
  const redone = [cancelled.importRows([HELD_1], { written: false }),
    cancelled.importRows([['2026-12-18', 'X', '100', 'cancel'], ['2026-12-18', 'Z', '1', 'paid']], { filePath: '/b.xlsx' })];
  assert.deepEqual(exported(redone), [['2026-12-18', '1', 'paid']]);
});

test('两家银行的账户号、币种、日期都相同：余额各算各的，一家写入不影响另一家暂缓的记录', () => {
  const other = { templateId: 2, bankName: '另一家银行', filePath: '/b.xlsx' };
  // 先后导入：另一家的余额写入、或另一家重新导入同一天，都不动这一家暂缓的
  const world = createHeldWorld();
  const first = world.importRows([HELD_1], { written: false });
  world.confirm(first.detailRows, '另一家银行');
  assert.deepEqual(world.records(), []);
  world.importRows([['2026-12-18', 'Z', '1', 'paid']], other);
  world.confirm(first.detailRows);
  assert.deepEqual(world.records(), [['X', 'open', '', '', '']]);
  // 同一次导入：只有另一家写入了余额，这一家的仍先不保存，写入后再补存
  const together = createHeldWorld();
  const batch = together.importGroups([{ rows: [HELD_1], written: false }, { rows: [['2026-12-18', 'W', '9', 'pending']], ...other }]);
  assert.match(batch.result.message, /1 笔的记录等余额写入后再保存/);
  assert.deepEqual(together.records(), [['W', 'open', '', '', '']]);
  together.confirm(batch.detailRows[0]);
  assert.deepEqual(together.records().map(([label]) => label).sort(), ['W', 'X']);
});
