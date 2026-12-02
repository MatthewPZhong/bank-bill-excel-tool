'use strict';

// v3.2.25：个性化映射设置「优先识读文件名/sheet名」——导入结果为待选择大账号且带 autoAssign 时，网银账单主面板
//   不弹确认页，以 useRecognizedAssignments 请求完成选择（请求里不带账号）；主进程未采用识别结果时照常弹确认页。

const assert = require('node:assert/strict');
const test = require('node:test');
const { createStatementController } = require('../../src/renderer/controllers/statement');

function stubElement() {
  return {
    dataset: {}, style: {}, value: '', textContent: '', disabled: false, title: '',
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {}, querySelector: () => stubElement(), setAttribute() {}, removeAttribute() {}
  };
}

const SELECTION = Object.freeze({
  status: 'select-big-account', autoAssign: true, contextId: 'ctx-1', templateId: '__FILENAME_MAPPING__',
  rows: [{ index: 0, fileName: '1234567_USD.xlsx' }]
});

async function createController(t, files) {
  const statusCalls = [];
  const opened = [];
  const calls = [];
  const record = (name, handler) => async (...args) => { calls.push([name, ...args]); return handler(...args); };
  const fallbackApi = new Proxy({}, { get: () => async () => ({ status: 'ok', channels: [], conflicts: [] }) });
  const api = new Proxy({}, {
    get: (_target, key) => (key === 'files' ? {
      importFile: record('importFile', files.importFile),
      completeBigAccountSelection: record('completeBigAccountSelection', files.completeBigAccountSelection || (async () => ({ status: 'success', message: '明细账单可导出', detailReady: true }))),
      cancelBigAccountSelection: record('cancelBigAccountSelection', files.cancelBigAccountSelection || (async () => ({ status: 'success' })))
    } : fallbackApi[key])
  });
  const dialog = (name) => (payload) => ({ name, payload });
  const controller = createStatementController({
    api,
    initialInfo: { hasEnum: true },
    panel: { querySelector: () => stubElement() },
    config: { subscribe: () => () => {}, getAccountMappingCount: () => 0, getStatementChannels: () => [], refreshTemplates: async () => {} },
    ui: {
      status: (...args) => statusCalls.push(args),
      modalHost: { closeOwner: () => ({ status: 'closed' }) },
      modalBridge: { openModal: (factory) => { opened.push(factory()); return { status: 'opened' }; } },
      alertNative: () => {},
      createBigAccountSelectionDialog: dialog('big-account-selection'),
      createDuplicateRowsReviewDialog: dialog('duplicate-review'),
      createAlertDialog: (text, options) => ({ name: 'alert', text, options }),
      createManualBalanceSeedDialog: dialog('manual-balance')
    }
  });
  t.after(() => controller.dispose());
  await controller.enter();
  statusCalls.length = 0;
  return { controller, statusCalls, opened, calls };
}

test('autoAssign：不弹确认页，只带 contextId 与 useRecognizedAssignments 完成选择，按导入结果显示', async (t) => {
  const { controller, statusCalls, opened, calls } = await createController(t, { importFile: async () => ({ ...SELECTION }) });
  await controller.commands.importFile();
  assert.deepEqual(calls.filter(([name]) => name !== 'importFile'), [
    ['completeBigAccountSelection', { contextId: 'ctx-1', useRecognizedAssignments: true }]
  ]);
  assert.deepEqual(opened, []);
  assert.deepEqual(statusCalls.at(-1).slice(1, 3), ['明细账单可导出', 'success']);
});

test('没有 autoAssign：照常弹确认页，不请求完成选择', async (t) => {
  const { autoAssign: _autoAssign, ...manual } = SELECTION;
  const { controller, opened, calls } = await createController(t, { importFile: async () => ({ ...manual }) });
  await controller.commands.importFile();
  assert.deepEqual(calls.map(([name]) => name), ['importFile']);
  assert.deepEqual(opened.map((item) => [item.name, item.payload.contextId]), [['big-account-selection', 'ctx-1']]);
});

test('主进程未采用识别结果（选择无效）：回到确认页手动选择，载荷不再带 autoAssign，不释放选择上下文', async (t) => {
  const { controller, opened, calls } = await createController(t, {
    importFile: async () => ({ ...SELECTION }),
    completeBigAccountSelection: async () => ({ status: 'error', errorCode: 'BIG_ACCOUNT_SELECTION_INVALID', message: '未能按文件名 / Sheet 名确定全部大账号' })
  });
  await controller.commands.importFile();
  assert.deepEqual(calls.map(([name]) => name), ['importFile', 'completeBigAccountSelection']);
  assert.deepEqual(opened.map((item) => [item.name, item.payload.contextId, Object.hasOwn(item.payload, 'autoAssign')]),
    [['big-account-selection', 'ctx-1', false]]);
});

test('重复账单提醒、生成失败按导入结果处理', async (t) => {
  const review = await createController(t, {
    importFile: async () => ({ ...SELECTION }),
    completeBigAccountSelection: async () => ({ status: 'duplicate-review', contextId: 'review-1', reviewKind: 'big-account', groups: [] })
  });
  await review.controller.commands.importFile();
  assert.deepEqual(review.opened.map((item) => [item.name, item.payload.contextId]), [['duplicate-review', 'review-1']]);
  assert.equal(review.calls.some(([name]) => name === 'cancelBigAccountSelection'), false);

  const failed = await createController(t, {
    importFile: async () => ({ ...SELECTION }),
    completeBigAccountSelection: async () => ({ status: 'error', errorCode: 'BIG_ACCOUNT_SELECTION_RUNTIME', message: '文件转换错误', errorReportReady: true })
  });
  await failed.controller.commands.importFile();
  assert.deepEqual(failed.opened, []);
  assert.deepEqual(failed.statusCalls.at(-1).slice(1, 3), ['文件转换错误', 'error']);
});

test('未开始生成（任务未获准入等）：释放本次选择，只弹提示，不把状态框改成失败', async (t) => {
  for (const result of [
    { status: 'busy', message: '其他操作进行中，请稍后重试' },
    { status: 'error', preservesSession: true, errorCode: 'DUPLICATE_REVIEW_CONFIG_CHANGED', message: '模板配置已修改，请重新导入文件' },
    { status: 'error', errorCode: 'BIG_ACCOUNT_SELECTION_MISSING', message: '当前没有待处理的大账号选择任务，请重新导入文件' }
  ]) {
    const { controller, statusCalls, opened, calls } = await createController(t, {
      importFile: async () => ({ ...SELECTION }),
      completeBigAccountSelection: async () => ({ ...result })
    });
    await controller.commands.importFile();
    assert.deepEqual(calls.at(-1), ['cancelBigAccountSelection', 'ctx-1'], result.status);
    assert.deepEqual(opened.map((item) => [item.name, item.text]), [['alert', result.message]]);
    assert.equal(statusCalls.some(([, , tone]) => tone === 'error'), false);
  }
});

test('完成选择的 IPC 本身抛错：能释放选择即按未开始提示；释放不到时提示核对生成结果', async (t) => {
  const released = await createController(t, {
    importFile: async () => ({ ...SELECTION }),
    completeBigAccountSelection: async () => { throw new Error('恢复占用中'); }
  });
  await released.controller.commands.importFile();
  assert.deepEqual(released.opened.map((item) => [item.name, item.text]), [['alert', '恢复占用中']]);
  assert.equal(released.statusCalls.some(([, , tone]) => tone === 'error'), false);

  const unknown = await createController(t, {
    importFile: async () => ({ ...SELECTION }),
    completeBigAccountSelection: async () => { throw new Error('终态写入失败'); },
    cancelBigAccountSelection: async () => ({ status: 'not-active' })
  });
  await unknown.controller.commands.importFile();
  assert.deepEqual(unknown.opened, []);
  const [, message, tone] = unknown.statusCalls.at(-1);
  assert.equal(tone, 'error');
  assert.match(message, /终态写入失败；无法确认本次是否已生成/);
});
