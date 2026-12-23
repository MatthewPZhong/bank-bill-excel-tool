'use strict';

// v3.2.35「存在Pending账单」的编排、回执摘要与记录页服务（spec：changes/v3.2.35/feat/statement-pending-bill/spec.md §3–§5）
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildAutomationSummary, buildLogLines, buildNoticeLines, buildPendingBillConfig, createStatementPendingBills, isPendingBillEnabled, planIdentityUpdates
} = require('../../../src/main-process/statement-pending-bill');
const { EXPORT_HEADERS, createStatementPendingBillRecords } = require('../../../src/main-process/statement-pending-bill-records');
const { mergeMappedDetailRows } = require('../../../src/main-process/statement-session');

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
  assert.match(buildAutomationSummary({ notices: [notice('reversal-deferred')], outstanding: [openRecord(), openRecord()] }).message,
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

test('分几次导入重做同一天：记录里的原账单、反向明细合并时同一笔只计最后一次导入的，普通行照常全部保留', () => {
  const entry = (rows, metas) => Object.assign([['BillDate', 'Remark'], ...rows], { rowMetas: metas });
  const original = { pendingBillRecord: 'original', pendingBillRecordKey: 'K1' };
  const merged = mergeMappedDetailRows([
    entry([['2026-12-20', '普通 1'], ['2026-12-20', '反向 旧'], ['2026-12-18', '原账单 旧']],
      [{ sourceRowNumber: 2 }, { pendingBillRecord: 'reversal', pendingBillRecordKey: 'K1' }, original]),
    entry([['2026-12-20', '普通 1'], ['2026-12-20', '反向 新'], ['2026-12-18', '原账单 1'], ['2026-12-18', '原账单 2']],
      [{ sourceRowNumber: 2 }, { pendingBillRecord: 'reversal', pendingBillRecordKey: 'K1' }, { sourceRowNumber: 3, pendingBillRecordKey: 'K1' }, original])
  ]);
  assert.deepEqual(merged.slice(1).map((row) => row[1]), ['普通 1', '普通 1', '反向 新', '原账单 1', '原账单 2']);
  assert.equal(merged.rowMetas.length, merged.length - 1);
  assert.deepEqual(merged.rowMetas.map((meta) => meta.sourceRowNumber || 0), [2, 2, 0, 3, 0]);
});
