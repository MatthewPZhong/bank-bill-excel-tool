'use strict';

const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

// 真实设置/公共确认工厂；仅使用可控 API，不删除真实数据。
module.exports = async ({ js, load, reset, assert, test, layout: layoutDriver }) => {
  const root = path.resolve(__dirname, '../../..');
  const renderer = fs.readFileSync(path.join(root, 'src/renderer.js'), 'utf8');
  // 只提取生产转义函数，不启动应用壳或加载用户数据。
  const escapeHtmlNode = acorn.parse(renderer, { ecmaVersion: 'latest' }).body
    .find(node => node.type === 'FunctionDeclaration' && node.id.name === 'escapeHtml');
  assert.ok(escapeHtmlNode, '生产 escapeHtml 函数应存在');
  const escapeHtmlSource = renderer.slice(escapeHtmlNode.start, escapeHtmlNode.end);
  const dialogStyles = ['styles-gemini.css', 'styles-gemini-extra.css', 'styles-dark-mode.css']
    .map(name => fs.readFileSync(path.join(root, 'src', name), 'utf8')).join('\n');
  async function setup({ useOverride = false, selectBatch = true, withLinked = false, layout = null } = {}) {
    await reset('<div id="modalRoot"></div>', layout ? { layout } : {});
    await js(escapeHtmlSource + '\n;void 0;');
    await load('src/renderer/dialogs/toolbox.js');
    await load('src/renderer-dialogs.js');
    await load('src/renderer/dialogs/linked-table-retention.js');
    await load('src/renderer/dialogs/app-settings.js');
    await js(`
      window.__settingsTest = { subscriptions: 0, disposals: 0, prepares: [], deletes: [], lists: 0, stats: 0, settings: 0 };
      window.desktopApi = {};
      window.fixtureSettingsApi = {};
      window.fixtureHost = window.__rendererModalHost;
      window.fixtureBridge = window.__rendererModalBridge;
      window.fixtureDialogs = window.__createTestRendererDialogs({ modalBridge: fixtureBridge, state: {}, elements: {}, desktopApi: window.desktopApi, appConstants: {} });
      window.__linkedTest = { gets: 0, writes: [], resolvers: [], deferred: false };
      window.fixtureLinkedApi = window.__linkedTableRetentionDialogs
        .createLinkedTableRetentionDialogs({ ui: { escapeHtml } }).createLinkedTableRetentionPreviewApi();
      const originalLinkedGet = fixtureLinkedApi.getRetentionSettings;
      const originalLinkedSet = fixtureLinkedApi.setRetentionDays;
      fixtureLinkedApi.getRetentionSettings = async () => { __linkedTest.gets++; return originalLinkedGet(); };
      fixtureLinkedApi.setRetentionDays = (payload) => {
        __linkedTest.writes.push(payload);
        if (!__linkedTest.deferred) return originalLinkedSet(payload);
        return new Promise(resolve => __linkedTest.resolvers.push((result) => resolve(result || originalLinkedSet(payload))));
      };
      window.fixtureLinkedDialogs = window.__linkedTableRetentionDialogs.createLinkedTableRetentionDialogs({
        api: { linkedTable: fixtureLinkedApi }, ui: { escapeHtml }
      });
      window.fixtureSettings = window.__appSettingsDialogs.createAppSettingsDialogs({
        api: fixtureSettingsApi, modalBridge: fixtureBridge,
        modules: { bankStatementProcess: {id:'bank-statement-process',name:'资金对账'}, vccFinancialOp:{id:'vcc-financial-op',name:'VCC'},
          positionReconciliation: {id:'position-reconciliation-process',name:'平盘对账数据处理'} },
        ui: { escapeHtml, createConfirmDialog: fixtureDialogs.createConfirmDialog,
          getDarkModeController: () => null, mountAppearanceSettings: () => null,
          applyAppUpdateActionResult() {}, applyAppUpdateStatus() {}, getAppUpdateStatus:()=>({}),
          refreshOpenAppUpdateDialog() {}, restartAndInstallAppUpdate() {},
          ${withLinked ? 'mountLinkedTableRetention: (container, options) => fixtureLinkedDialogs.mountLinkedTableRetention(container, options),' : ''} }
      });
      window.fixtureApi = fixtureSettings.createArchiveCenterPreviewApi();
      fixtureSettingsApi.archiveCenter = fixtureApi;
      const originalList = fixtureApi.listBatches;
      fixtureApi.listBatches = async (...args) => { __settingsTest.lists++; return originalList(...args); };
      for (const [name,counter] of [['getSettings','settings'],['getStats','stats']]) {
        const original = fixtureApi[name];
        fixtureApi[name] = async (...args) => { __settingsTest[counter]++; return original.apply(fixtureApi,args); };
      }
      for (const name of ['onStorageMigrationProgress','onEntryMaintenanceCompleted','onEntryMaintenanceFailed']) {
        fixtureApi[name] = (listener) => {
          __settingsTest.subscriptions++;
          if (name === 'onStorageMigrationProgress') window.__emitStorageProgress = listener;
          return () => __settingsTest.disposals++;
        };
      }
      fixtureApi.prepareDeleteBatch = async id => { __settingsTest.prepares.push(id); return {ok:true,status:'success',confirmationToken:'exact-token',summary:{fileCount:2}}; };
      fixtureApi.deleteBatch = (id, token) => { __settingsTest.deletes.push([id, token]); return new Promise(resolve => window.resolveDelete = resolve); };
      window.settingsOverlay = null;
      window.settingsHandle = fixtureBridge.openModal(() => {
        settingsOverlay = fixtureSettings.createAppUpdateSettingsDialog(${useOverride ? '{archiveCenterApi:fixtureApi}' : ''});
        return settingsOverlay;
      }).handle;
      settingsOverlay.querySelector('[data-tab="archive"]').click();
    `);
    await js(`new Promise(resolve => setTimeout(resolve, 20))`);
    if (selectBatch) await js(`settingsOverlay.querySelector('[data-batch-id="902"]').click()`);
    await js(`new Promise(resolve => setTimeout(resolve, 10))`);
  }

  // v3.2.18：保留期限在「数据管理」页；v3.2.27 起存档位置在【变更地址】弹窗。
  async function openDataTab() {
    await js(`settingsOverlay.querySelector('[data-tab="data"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
  }

  await test('正式默认设置依赖无需 override 即可读取存档列表、统计和保留期', async () => {
    await setup({selectBatch:false});
    assert.equal(await js('__settingsTest.lists'),1);
    assert.equal(await js('__settingsTest.stats>0'),true);
    assert.doesNotMatch(await js(`settingsOverlay.querySelector('[data-role="archive-feedback"]').textContent`),/Cannot access|加载失败/);
    assert.equal(await js(`!!settingsOverlay.querySelector('[data-batch-id="902"]')`),true);
    assert.equal(await js(`!!settingsOverlay.querySelector('[data-action="open-archive-settings"]')`), false);
    await openDataTab();
    assert.equal(await js(`settingsOverlay.querySelector('[data-pane="data"]').hidden`), false);
    assert.equal(await js(`settingsOverlay.querySelector('[data-role="archive-retention-days"]').disabled`),false);
    assert.equal(await js('__settingsTest.settings>0'),true);
    assert.equal(await js(`settingsOverlay.querySelector('[data-role="linked-retention-section"]').hidden`), true);
    assert.deepEqual(await js('__testErrors'),[]);
  });
  const storageDialog = `document.getElementById('modalRoot').lastElementChild`;
  async function openStorageDialog() {
    await js(`settingsOverlay.querySelector('[data-action="open-archive-storage-dialog"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
  }
  async function spyStorageCalls() {
    await js(`
      window.__storageCalls = [];
      const originalSelect = fixtureApi.selectStorageLocation;
      const originalChange = fixtureApi.changeStorageLocation;
      const originalDiscard = fixtureApi.discardStorageSelection;
      fixtureApi.discardStorageSelection = async (token) => { __storageCalls.push(['discard', token]); return originalDiscard.call(fixtureApi, token); };
      fixtureApi.selectStorageLocation = async () => {
        const result = await originalSelect.call(fixtureApi);
        __storageCalls.push(['select', result.selectionToken]);
        return result;
      };
      fixtureApi.changeStorageLocation = async (token) => { __storageCalls.push(['change', token]); return originalChange.call(fixtureApi, token); };
      void 0;`);
  }

  await test('【变更地址】弹窗：现存地址只读，【取消】不写；【变更】选目录后【保存】以所选路径迁移并关闭', async () => {
    await setup({selectBatch:false});
    await spyStorageCalls();
    await openStorageDialog();
    assert.equal(await js(`${storageDialog}.querySelector('#archiveStorageDialogTitle').textContent`), '变更存档地址');
    assert.match(await js(`${storageDialog}.querySelector('[data-role="archive-storage-current"]').textContent`), /存档中心$/);
    assert.equal(await js(`${storageDialog}.querySelector('[data-role="archive-storage-current"]').getAttribute('aria-readonly')`), 'true');
    assert.equal(await js(`${storageDialog}.querySelector('[data-role="archive-storage-target"]').textContent`), '');
    assert.equal(await js(`${storageDialog}.querySelector('[data-role="archive-storage-target"]').getAttribute('aria-readonly')`), 'true');
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="select-archive-storage"]').disabled`), false);
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="save"]').disabled`), true);
    await js(`${storageDialog}.querySelector('[data-action="cancel"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js(`!!document.querySelector('[data-role="archive-storage-current"]')`), false);
    assert.equal(await js('settingsHandle.isTop()'), true);
    assert.deepEqual(await js('__storageCalls'), []);

    await openStorageDialog();
    await js(`${storageDialog}.querySelector('[data-action="select-archive-storage"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    const picked = await js(`${storageDialog}.querySelector('[data-role="archive-storage-target"]').textContent`);
    assert.match(picked, /新存档位置/);
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="save"]').disabled`), false);
    await js(`${storageDialog}.querySelector('[data-action="save"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,20))');
    // 【保存】只提交【变更】拿到的凭证，不回传地址栏里的路径。
    const calls = await js('__storageCalls');
    assert.equal(calls.length, 2);
    assert.equal(calls[0][0], 'select');
    assert.deepEqual(calls[1], ['change', calls[0][1]]);
    assert.equal(await js(`!!document.querySelector('[data-role="archive-storage-current"]')`), false);
    assert.equal(await js(`settingsOverlay.querySelector('[data-role="archive-feedback"]').textContent`), '存档位置已变更');
    await openStorageDialog();
    assert.equal(await js(`${storageDialog}.querySelector('[data-role="archive-storage-current"]').textContent`), picked);
    assert.deepEqual(await js('__testErrors'),[]);
  });

  await test('【变更地址】迁移中不能取消或关闭，失败留在弹窗显示原因并可重试', async () => {
    await setup({selectBatch:false});
    await js(`fixtureApi.changeStorageLocation = () => new Promise(resolve => { window.resolveStorageChange = resolve; }); void 0;`);
    await openStorageDialog();
    await js(`${storageDialog}.querySelector('[data-action="select-archive-storage"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    await js(`${storageDialog}.querySelector('[data-action="save"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="save"]').textContent`), '变更中…');
    for (const action of ['save', 'cancel', 'close', 'select-archive-storage']) {
      assert.equal(await js(`${storageDialog}.querySelector('[data-action="${action}"]').disabled`), true, action);
    }
    assert.notEqual(await js(`fixtureBridge.closeModal(${storageDialog}).status`), 'closed');
    assert.equal(await js(`!!document.querySelector('[data-role="archive-storage-current"]')`), true);
    await js(`resolveStorageChange({ status: 'failed', code: 'ARCHIVE_STORAGE_TARGET_NOT_WRITABLE', message: '目标目录不可写' }); void 0;`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js(`!!document.querySelector('[data-role="archive-storage-current"]')`), true);
    assert.equal(await js(`${storageDialog}.querySelector('[data-role="archive-storage-feedback"]').textContent`), '存档位置变更失败：目标目录不可写');
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="save"]').textContent`), '保存');
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="save"]').disabled`), false);
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="cancel"]').disabled`), false);
    assert.equal(await js(`settingsOverlay.querySelector('[data-role="archive-feedback"]').hidden`), true);
    assert.deepEqual(await js('__testErrors'),[]);
  });

  await test('【变更地址】选目录后【取消】撤销 Main 的选择凭证，旧凭证不能再提交', async () => {
    await setup({selectBatch:false});
    await spyStorageCalls();
    await openStorageDialog();
    await js(`${storageDialog}.querySelector('[data-action="select-archive-storage"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    await js(`${storageDialog}.querySelector('[data-action="close"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    const calls = await js('__storageCalls');
    assert.equal(calls.length, 2);
    assert.equal(calls[0][0], 'select');
    assert.deepEqual(calls[1], ['discard', calls[0][1]]);
    assert.equal((await js(`fixtureApi.changeStorageLocation(${JSON.stringify(calls[0][1])})`)).code, 'ARCHIVE_STORAGE_SELECTION_INVALID');
    assert.deepEqual(await js('__testErrors'),[]);
  });

  await test('【变更地址】所选与现存地址为同一位置（Main 判断）时【保存】不可用且不发起迁移', async () => {
    await setup({selectBatch:false});
    await spyStorageCalls();
    await js(`
      const pickSame = fixtureApi.selectStorageLocation;
      fixtureApi.selectStorageLocation = async () => ({ ...(await pickSame()), storageRoot: 'D:/Finance/Archive/same', sameAsCurrent: true });
      void 0;`);
    await openStorageDialog();
    await js(`${storageDialog}.querySelector('[data-action="select-archive-storage"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js(`${storageDialog}.querySelector('[data-role="archive-storage-feedback"]').textContent`), '所选位置与现存地址相同');
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="save"]').disabled`), true);
    await js(`${storageDialog}.querySelector('[data-action="save"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal((await js('__storageCalls')).some(([kind]) => kind === 'change'), false);
    assert.deepEqual(await js('__testErrors'),[]);
  });

  await test('【变更地址】地址栏原样显示含换行的路径', async () => {
    await setup({selectBatch:false});
    await js(`
      const pickNewline = fixtureApi.selectStorageLocation;
      fixtureApi.selectStorageLocation = async () => ({ ...(await pickNewline()), storageRoot: '/Volumes/存档\\n第二行' });
      void 0;`);
    await openStorageDialog();
    await js(`${storageDialog}.querySelector('[data-action="select-archive-storage"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js(`${storageDialog}.querySelector('[data-role="archive-storage-target"]').textContent`), '/Volumes/存档\n第二行');
    assert.deepEqual(await js('__testErrors'),[]);
  });

  await test('【变更地址】打开时 Main 正在迁移（如迁移中刷新后重开）不能关闭，迁移结束后刷新现存地址并可关闭；清理待重试可关闭', async () => {
    await setup({selectBatch:false});
    await js(`
      const readSettings = fixtureApi.getSettings;
      window.__storageMigrationState = { status: 'running', phase: 'copying', processed: 1, total: 4 };
      fixtureApi.getSettings = async (...args) => {
        const result = await readSettings.apply(fixtureApi, args);
        return { ...result, settings: { ...result.settings,
          ...(window.__observedRoot ? { storageRoot: __observedRoot } : {}),
          storageMigration: { ...__storageMigrationState } } };
      };
      void 0;`);
    await openStorageDialog();
    for (const action of ['save', 'cancel', 'close', 'select-archive-storage']) {
      assert.equal(await js(`${storageDialog}.querySelector('[data-action="${action}"]').disabled`), true, action);
    }
    assert.notEqual(await js(`fixtureBridge.closeModal(${storageDialog}).status`), 'closed');
    assert.equal(await js(`!!document.querySelector('[data-role="archive-storage-current"]')`), true);
    await js(`window.__storageMigrationState = { status: 'cleanup-pending', phase: 'cleanup-pending', processed: 0, total: 1 };
      __emitStorageProgress({ ...__storageMigrationState }); void 0;`);
    await js('new Promise(resolve=>setTimeout(resolve,20))');
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="cancel"]').disabled`), false);
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="select-archive-storage"]').disabled`), true);
    // 旁观的迁移结束后按 Main 重读现存地址。
    await js(`window.__storageMigrationState = { status: 'done', phase: 'done', processed: 1, total: 1 };
      window.__observedRoot = 'E:/Archive/迁移后的新位置'; void 0;`);
    await js(`__emitStorageProgress({ status: 'done', phase: 'done', processed: 1, total: 1 }); void 0;`);
    await js('new Promise(resolve=>setTimeout(resolve,20))');
    assert.equal(await js(`${storageDialog}.querySelector('[data-role="archive-storage-current"]').textContent`), 'E:/Archive/迁移后的新位置');
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="select-archive-storage"]').disabled`), false);
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="cancel"]').disabled`), false);
    await js(`${storageDialog}.querySelector('[data-action="cancel"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js(`!!document.querySelector('[data-role="archive-storage-current"]')`), false);
    assert.deepEqual(await js('__testErrors'),[]);
  });

  await test('【变更地址】保存失败但 Main 已切换到新位置时，现存地址按 Main 刷新并提示需重启收尾', async () => {
    await setup({selectBatch:false});
    await js(`
      const readSettings = fixtureApi.getSettings;
      window.__effectiveRoot = '';
      fixtureApi.getSettings = async (...args) => {
        const result = await readSettings.apply(fixtureApi, args);
        return __effectiveRoot ? { ...result, settings: { ...result.settings, storageRoot: __effectiveRoot } } : result;
      };
      fixtureApi.changeStorageLocation = async () => {
        window.__effectiveRoot = 'E:/Archive/已切换的新位置';
        return { status: 'failed', code: 'ARCHIVE_STORAGE_JOURNAL_WRITE_FAILED', message: '迁移记录写入失败' };
      };
      void 0;`);
    await openStorageDialog();
    await js(`${storageDialog}.querySelector('[data-action="select-archive-storage"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    await js(`${storageDialog}.querySelector('[data-action="save"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,20))');
    assert.equal(await js(`${storageDialog}.querySelector('[data-role="archive-storage-current"]').textContent`), 'E:/Archive/已切换的新位置');
    assert.equal(await js(`${storageDialog}.querySelector('[data-role="archive-storage-target"]').textContent`), '');
    assert.match(await js(`${storageDialog}.querySelector('[data-role="archive-storage-feedback"]').textContent`), /已切换到新位置[\s\S]*请重启软件/);
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="save"]').disabled`), true);
    assert.deepEqual(await js('__testErrors'),[]);
  });

  await test('【变更地址】选目录未返回时关闭弹窗，迟到的选择回包按其凭证撤销', async () => {
    await setup({selectBatch:false});
    await spyStorageCalls();
    await js(`
      const pickLate = fixtureApi.selectStorageLocation;
      fixtureApi.selectStorageLocation = () => new Promise(resolve => { window.resolveLatePick = async () => resolve(await pickLate()); });
      void 0;`);
    await openStorageDialog();
    await js(`${storageDialog}.querySelector('[data-action="select-archive-storage"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js(`${storageDialog}.querySelector('[data-action="cancel"]').disabled`), false);
    await js(`${storageDialog}.querySelector('[data-action="cancel"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js(`!!document.querySelector('[data-role="archive-storage-current"]')`), false);
    await js('resolveLatePick(); void 0;');
    await js('new Promise(resolve=>setTimeout(resolve,20))');
    const calls = await js('__storageCalls');
    assert.equal(calls.length, 2, JSON.stringify(calls));
    assert.equal(calls[0][0], 'select');
    assert.deepEqual(calls[1], ['discard', calls[0][1]]);
    assert.equal((await js(`fixtureApi.changeStorageLocation(${JSON.stringify(calls[0][1])})`)).code, 'ARCHIVE_STORAGE_SELECTION_INVALID');
    assert.deepEqual(await js('__testErrors'),[]);
  });

  await test('【变更地址】长路径折成多行时正文滚动，【取消】【保存】仍在卡片可见范围内（生产样式）', async () => {
    await setup({selectBatch:false});
    await js(`const style = document.createElement('style'); style.textContent = ${JSON.stringify(dialogStyles)};
      document.head.appendChild(style);
      const pickLong = fixtureApi.selectStorageLocation;
      fixtureApi.selectStorageLocation = async () => ({ ...(await pickLong()),
        storageRoot: '/Volumes/' + Array.from({ length: 80 }, (_, i) => '很长的目录名-' + i).join('\\n') });
      void 0;`);
    await openStorageDialog();
    await js(`${storageDialog}.querySelector('[data-action="select-archive-storage"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    const box = await js(`(() => {
      const card = ${storageDialog}.querySelector('.archive-storage-dialog-card');
      const body = card.querySelector('.archive-storage-dialog-body');
      const cardRect = card.getBoundingClientRect();
      const inside = (selector) => {
        const rect = card.querySelector(selector).getBoundingClientRect();
        return rect.height > 0 && rect.top >= cardRect.top - 1 && rect.bottom <= cardRect.bottom + 1
          && rect.bottom <= window.innerHeight + 1;
      };
      return { save: inside('[data-action="save"]'), cancel: inside('[data-action="cancel"]'),
        scrolls: body.scrollHeight > body.clientHeight, lines: card.querySelector('[data-role="archive-storage-target"]').textContent.split('\\n').length };
    })()`);
    assert.equal(box.lines, 80);
    assert.deepEqual({ save: box.save, cancel: box.cancel, scrolls: box.scrolls }, { save: true, cancel: true, scrolls: true });
    assert.deepEqual(await js('__testErrors'),[]);
  });

  await test('显式存档 API override 仍兼容', async () => {
    await setup({useOverride:true});
    assert.equal(await js('__settingsTest.lists'),1);
    assert.equal(await js('settingsHandle.isTop()'),true);
  });

  async function openDeleteConfirmation() {
    await js(`settingsOverlay.querySelector('[data-action="delete-archive-batch"]').click()`);
    await js('new Promise(resolve => setTimeout(resolve, 10))');
  }

  for (const [label, summary] of [
    ['0', { fileCount: 0 }], ['1', { fileCount: 1 }], ['多份', { fileCount: 7 }],
    ['缺失 fileCount', {}], ['缺失 summary', undefined]
  ]) {
    await test(`删除确认在数量 ${label} 时只显示目标批次与操作按钮`, async () => {
      await setup();
      const prepared = { ok: true, status: 'success', confirmationToken: 'exact-token', summary };
      await js(`fixtureApi.prepareDeleteBatch = async id => {
        __settingsTest.prepares.push(id); return ${JSON.stringify(prepared)};
      }; void 0;`);
      await openDeleteConfirmation();
      const content = await js(`(() => {
        const overlay = document.getElementById('modalRoot').lastElementChild;
        const message = overlay.querySelector('.alert-message');
        return { text: message.textContent, batchNumber: message.querySelector('strong').textContent,
          breaks: message.querySelectorAll('br').length,
          buttons: Array.from(overlay.querySelectorAll('button')).map(button => button.textContent) };
      })()`);
      assert.deepEqual(content, { text: '确定永久删除批次 2026-08-11-001 吗？',
        batchNumber: '2026-08-11-001', breaks: 0, buttons: ['永久删除', '取消'] });
      assert.deepEqual(await js('__settingsTest.prepares'), ['902']);
      assert.deepEqual(await js('__settingsTest.deletes'), []);
    });
  }

  await test('删除确认使用生产转义函数安全显示含特殊字符的批次号', async () => {
    await setup();
    const batchNumber = '<em data-injected="yes">合成&批次</em> "测试"';
    await js(`settingsOverlay.querySelector('[data-action="delete-archive-batch"]').dataset.batchNumber = ${JSON.stringify(batchNumber)}`);
    await openDeleteConfirmation();
    assert.equal(await js(`document.querySelector('.alert-message').textContent`), `确定永久删除批次 ${batchNumber} 吗？`);
    assert.equal(await js(`document.querySelector('.alert-message strong').textContent`), batchNumber);
    assert.equal(await js(`document.querySelector('.alert-message em')`), null);
  });

  for (const failure of ['返回失败', '抛出异常', '缺少令牌']) {
    await test(`删除预检${failure}时不打开确认层且不提交删除`, async () => {
      await setup();
      await js(`fixtureApi.prepareDeleteBatch = async id => {
        __settingsTest.prepares.push(id);
        if (${JSON.stringify(failure)} === '抛出异常') throw new Error('预检测试失败');
        return ${JSON.stringify(failure)} === '返回失败'
          ? { ok: false, status: 'failed', message: '预检测试失败' }
          : { ok: true, status: 'success' };
      }; void 0;`);
      await openDeleteConfirmation();
      assert.equal(await js(`document.getElementById('modalRoot').children.length`), 1);
      assert.equal(await js(`settingsOverlay.querySelector('[data-action="delete-archive-batch"]').disabled`), false);
      assert.deepEqual(await js('__settingsTest.prepares'), ['902']);
      assert.deepEqual(await js('__settingsTest.deletes'), []);
      if (failure !== '缺少令牌') {
        assert.match(await js(`settingsOverlay.querySelector('[data-role="archive-feedback"]').textContent`), /预检测试失败/);
      }
    });
  }

  for (const theme of ['light', 'dark']) {
    await test(`删除确认在 ${theme} 主题下按钮可见且取消后可重新打开`, async () => {
      await setup();
      await js(`const style = document.createElement('style'); style.textContent = ${JSON.stringify(dialogStyles)};
        document.head.appendChild(style); document.documentElement.dataset.theme = ${JSON.stringify(theme)};`);
      await openDeleteConfirmation();
      await js(`document.querySelector('[data-action="cancel"]').click()`);
      assert.deepEqual(await js('__settingsTest.deletes'), []);
      await openDeleteConfirmation();
      const display = await js(`(() => {
        const overlay = document.getElementById('modalRoot').lastElementChild;
        const message = overlay.querySelector('.alert-message');
        const visible = element => {
          const box = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          return box.width > 0 && box.height > 0 && box.left >= 0 && box.top >= 0
            && box.right <= innerWidth && box.bottom <= innerHeight
            && style.visibility !== 'hidden' && style.display !== 'none';
        };
        return { text: message.textContent, messageVisible: visible(message),
          overflow: message.scrollWidth > message.clientWidth + 1,
          buttons: Array.from(overlay.querySelectorAll('button')).map(button => ({
            text: button.textContent, visible: visible(button), disabled: button.disabled })) };
      })()`);
      assert.deepEqual(display, { text: '确定永久删除批次 2026-08-11-001 吗？',
        messageVisible: true, overflow: false, buttons: [
          { text: '永久删除', visible: true, disabled: false },
          { text: '取消', visible: true, disabled: false }
        ] });
      assert.deepEqual(await js('__testErrors'), []);
    });
  }

  await test('设置父会话在删除确认取消后保留，零删除且最终退订一次', async () => {
    await setup();
    await js(`settingsOverlay.querySelector('[data-action="delete-archive-batch"]').click()`);
    await js(`new Promise(resolve => setTimeout(resolve, 10))`);
    assert.deepEqual(await js(`({count:document.getElementById('modalRoot').children.length, mounted:settingsOverlay.isConnected, disposed:__settingsTest.disposals})`), {count:2,mounted:true,disposed:0});
    await js(`fixtureHost.getTop(); document.querySelector('[data-action="cancel"]').click()`);
    assert.deepEqual(await js(`({count:document.getElementById('modalRoot').children.length,deletes:__settingsTest.deletes.length,open:settingsHandle.isOpen()})`), {count:1,deletes:0,open:true});
    await js(`settingsHandle.close(); fixtureHost.dispose()`);
    assert.equal(await js(`__settingsTest.disposals`), 3);
  });

  for (const fullyDeleted of [true,false]) {
    await test(`删除双击仅发原 token 一次，${fullyDeleted?'完整':'待清理'}成功刷新同一父会话`, async () => {
      await setup();
      await js(`settingsOverlay.querySelector('[data-action="delete-archive-batch"]').click()`);
      await js(`new Promise(resolve => setTimeout(resolve, 10))`);
      await js(`const button=document.querySelector('[data-action="confirm"]'); button.click(); button.click();`);
      assert.equal(await js(`fixtureBridge.openModal(() => { throw new Error('blocked factory'); }).status`), 'blocked');
      assert.deepEqual(await js(`__settingsTest.deletes`), [['902','exact-token']]);
      await js(`resolveDelete({ok:true,status:'success',metadataDeleted:true,fullyDeleted:${fullyDeleted}})`);
      await js(`new Promise(resolve => setTimeout(resolve, 10))`);
      assert.deepEqual(await js(`({count:document.getElementById('modalRoot').children.length,open:settingsHandle.isOpen(),disposed:__settingsTest.disposals,refreshed:__settingsTest.lists>1})`), {count:1,open:true,disposed:0,refreshed:true});
      assert.match(await js(`settingsOverlay.querySelector('[data-role="archive-feedback"]').textContent`), fullyDeleted ? /已永久删除/ : /文件清理尚未完成/);
    });
  }

  await test('删除失败保留确认层及原 token，强制销毁后晚到结果不复活', async () => {
    await setup();
    await js(`settingsOverlay.querySelector('[data-action="delete-archive-batch"]').click()`);
    await js(`new Promise(resolve => setTimeout(resolve, 10))`);
    await js(`document.querySelector('[data-action="confirm"]').click(); resolveDelete({ok:false,metadataDeleted:false,message:'失败'})`);
    await js(`new Promise(resolve => setTimeout(resolve, 10))`);
    assert.equal(await js(`document.getElementById('modalRoot').children.length`), 2);
    assert.match(await js(`document.querySelector('[data-role="archive-delete-error"]').textContent`), /失败/);
    await js(`document.querySelector('[data-action="confirm"]').click(); fixtureHost.dispose(); resolveDelete({ok:true,metadataDeleted:true,fullyDeleted:true})`);
    await js(`new Promise(resolve => setTimeout(resolve, 10))`);
    assert.equal(await js(`document.getElementById('modalRoot').children.length`), 0);
    assert.equal(await js(`__settingsTest.disposals`), 3);
    assert.deepEqual(await js(`__settingsTest.deletes`), [['902','exact-token'],['902','exact-token']]);
  });

  await test('期限保存中阻止预检，预检期间新增保存也不能进入确认', async () => {
    await setup();
    await js(`
      window.deferredRetention = [];
      fixtureApi.setRetentionDays = value => new Promise(resolve => deferredRetention.push(() => resolve({status:'success',settings:{retentionDays:value}})));
      settingsOverlay.querySelector('[data-tab="data"]').click();
    `);
    await js(`new Promise(resolve => setTimeout(resolve, 10))`);
    await js(`var select=settingsOverlay.querySelector('[data-role="archive-retention-days"]'); select.value='90'; select.dispatchEvent(new Event('change')); settingsOverlay.querySelector('[data-action="delete-archive-batch"]').click();`);
    assert.equal(await js(`__settingsTest.prepares.length`), 0);
    assert.equal(await js(`settingsHandle.close().status`), 'blocked');
    await js(`deferredRetention.shift()()`);
    await js(`new Promise(resolve => setTimeout(resolve, 10))`);
    await js(`fixtureApi.prepareDeleteBatch = id => new Promise(resolve => window.resolvePrepare=resolve); settingsOverlay.querySelector('[data-action="delete-archive-batch"]').click(); var select=settingsOverlay.querySelector('[data-role="archive-retention-days"]'); select.value='180'; select.dispatchEvent(new Event('change')); resolvePrepare({ok:true,status:'success',confirmationToken:'late-token'});`);
    await js(`new Promise(resolve => setTimeout(resolve, 10))`);
    assert.equal(await js(`document.getElementById('modalRoot').children.length`), 1);
    await js(`deferredRetention.shift()(); fixtureHost.dispose()`);
  });

  // v3.2.26：平盘仍在主菜单的模块清单里，但后端已清空、历史批次隐藏，存档的模块筛选与期限模块清单都不列出它。
  await test('后端已清空的平盘不出现在存档的模块筛选和期限模块清单里', async () => {
    await setup({ selectBatch: false });
    const visible = ['', 'bank-statement-process', 'vcc-financial-op', 'toolbox'];
    const options = selector => js(`Array.from(settingsOverlay.querySelector('${selector}').options, option => option.value)`);
    assert.deepEqual(await options('[data-filter="module"]'), visible);
    await js(`
      fixtureApi.getSettings=async()=>({status:'success',settings:{retentionDays:null,retentionDaysByModule:{}}});
      settingsOverlay.querySelector('[data-tab="data"]').click();
    `);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.deepEqual(await options('[data-role="archive-retention-module"]'), visible, '主进程未返回模块清单时的兜底清单');
    // 批次列表刷新后重建筛选项，仍不包含平盘。
    await js(`settingsOverlay.querySelector('[data-tab="archive"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,20))');
    assert.deepEqual(await options('[data-filter="module"]'), visible);
    assert.equal(await js(`fixtureSettings.createArchiveCenterPreviewApi().getSettings().then(result => result.settings.retentionModules.map(item => item.id).includes('position-reconciliation-process'))`), false);
    await js('fixtureHost.dispose()');
  });

  await test('首次载入以永久占位，成功读取后继承永久，返回重进不写入设置', async () => {
    await setup({ selectBatch: false });
    await js(`
      window.retentionWrites = [];
      fixtureApi.setRetentionDays = async value => { retentionWrites.push(value); return {status:'success'}; };
      fixtureApi.setModuleRetentionDays = async value => { retentionWrites.push(value); return {status:'success'}; };
      fixtureApi.getSettings = () => new Promise(resolve => window.resolveSettings = resolve);
      settingsOverlay.querySelector('[data-tab="data"]').click();
    `);
    assert.deepEqual(await js(`(() => { const el=settingsOverlay.querySelector('[data-role="archive-retention-days"]'); return [el.value,el.disabled]; })()`), ['permanent', true]);
    await js(`
      window.savedSettings = {retentionDays:null,retentionDaysByModule:{}};
      resolveSettings({status:'success',settings:savedSettings});
    `);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.deepEqual(await js(`(() => { const el=settingsOverlay.querySelector('[data-role="archive-retention-days"]'); return [el.value,el.disabled]; })()`), ['permanent', false]);
    await js(`var moduleSelect=settingsOverlay.querySelector('[data-role="archive-retention-module"]'); moduleSelect.value='bank-statement-process'; moduleSelect.dispatchEvent(new Event('change'));`);
    assert.equal(await js(`settingsOverlay.querySelector('[data-role="archive-retention-days"]').value`), 'inherit');
    assert.equal(await js(`settingsOverlay.querySelector('[data-role="archive-retention-days"] [value="inherit"]').textContent`), '跟随默认（永久）');
    await js(`
      settingsOverlay.querySelector('[data-tab="archive"]').click();
      fixtureApi.getSettings=async()=>({status:'success',settings:savedSettings});
      settingsOverlay.querySelector('[data-tab="data"]').click();
    `);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js(`settingsOverlay.querySelector('[data-role="archive-retention-days"]').value`), 'inherit');
    assert.deepEqual(await js('retentionWrites'), []);
    assert.deepEqual(await js('savedSettings.retentionDaysByModule'), {});
  });

  await test('已保存全局 60 天和模块永久均按回包展示，切换模块不触发保存', async () => {
    await setup({ selectBatch: false });
    await js(`
      window.retentionWrites = [];
      fixtureApi.getSettings = async()=>({status:'success',settings:{retentionDays:60,retentionDaysByModule:{'vcc-financial-op':null}}});
      fixtureApi.setRetentionDays=async value=>retentionWrites.push(value);
      fixtureApi.setModuleRetentionDays=async value=>retentionWrites.push(value);
      settingsOverlay.querySelector('[data-tab="data"]').click();
    `);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    for (const [moduleId, expected] of [['', '60'], ['bank-statement-process', 'inherit'], ['vcc-financial-op', 'permanent'], ['', '60']]) {
      await js(`var el=settingsOverlay.querySelector('[data-role="archive-retention-module"]'); el.value=${JSON.stringify(moduleId)}; el.dispatchEvent(new Event('change'));`);
      assert.equal(await js(`settingsOverlay.querySelector('[data-role="archive-retention-days"]').value`), expected);
    }
    assert.deepEqual(await js('retentionWrites'), []);
  });

  for (const invalid of ['rejected', 'failed', 'empty-payload']) {
    await test(`首次设置读取 ${invalid} 不允许保存，返回重试成功后恢复旧值`, async () => {
      await setup({ selectBatch: false });
      await js(`
        window.retentionWrites=[];
        fixtureApi.setRetentionDays=async value=>retentionWrites.push(value);
        fixtureApi.getSettings=async()=>{
          if (${JSON.stringify(invalid)}==='rejected') throw new Error('模拟读取失败');
          return ${JSON.stringify(invalid)}==='failed' ? {status:'failed',message:'模拟读取失败'} : {status:'success',settings:null};
        };
        settingsOverlay.querySelector('[data-tab="data"]').click();
      `);
      await js('new Promise(resolve=>setTimeout(resolve,10))');
      assert.equal(await js(`settingsOverlay.querySelector('[data-role="archive-retention-days"]').disabled`), true);
      assert.equal(await js(`settingsOverlay.querySelector('[data-role="archive-retention-module"]').disabled`), true);
      assert.match(await js(`settingsOverlay.querySelector('[data-role="data-feedback"]').textContent`), /加载失败/);
      await js(`var el=settingsOverlay.querySelector('[data-role="archive-retention-days"]'); el.value='60'; el.dispatchEvent(new Event('change'));`);
      assert.deepEqual(await js('retentionWrites'), []);
      await js(`
        settingsOverlay.querySelector('[data-tab="archive"]').click();
        fixtureApi.getSettings=async()=>({status:'success',settings:{retentionDays:60,retentionDaysByModule:{}}});
        settingsOverlay.querySelector('[data-tab="data"]').click();
      `);
      await js('new Promise(resolve=>setTimeout(resolve,10))');
      assert.deepEqual(await js(`(() => { const el=settingsOverlay.querySelector('[data-role="archive-retention-days"]'); return [el.value,el.disabled]; })()`), ['60', false]);
      assert.deepEqual(await js('retentionWrites'), []);
      assert.doesNotMatch(await js(`settingsOverlay.querySelector('[data-role="data-feedback"]').textContent`), /已保存/);
      assert.equal(await js('settingsHandle.close().status'), 'closed');
    });
  }

  await test('永久默认下快速保存仍串行，失败回显已保存值且不串模块', async () => {
    await setup({ selectBatch: false });
    await js(`
      window.retentionWrites=[]; window.retentionResolvers=[];
      fixtureApi.getSettings=async()=>({status:'success',settings:{retentionDays:null,retentionDaysByModule:{}}});
      fixtureApi.setRetentionDays=value=>new Promise(resolve=>{retentionWrites.push(value);retentionResolvers.push(resolve);});
      fixtureApi.setModuleRetentionDays=async value=>{retentionWrites.push(value);return {status:'success'};};
      settingsOverlay.querySelector('[data-tab="data"]').click();
    `);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    await js(`
      var days=settingsOverlay.querySelector('[data-role="archive-retention-days"]');
      var modules=settingsOverlay.querySelector('[data-role="archive-retention-module"]');
      days.value='90';days.dispatchEvent(new Event('change'));
      modules.value='bank-statement-process';modules.dispatchEvent(new Event('change'));
      days.value='60';days.dispatchEvent(new Event('change'));
      days.value='permanent';days.dispatchEvent(new Event('change'));
    `);
    assert.equal(await js('modules.value'), '');
    assert.deepEqual(await js('retentionWrites'), [90]);
    await js(`retentionResolvers.shift()({status:'success'});`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.deepEqual(await js('retentionWrites'), [90, null]);
    await js(`retentionResolvers.shift()({status:'failed',message:'模拟保存失败'});`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js('days.value'), '90');
    assert.match(await js(`settingsOverlay.querySelector('[data-role="data-feedback"]').textContent`), /保存失败/);
    await js(`days.value='permanent';days.dispatchEvent(new Event('change'));retentionResolvers.shift()({status:'success'});`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js('days.value'), 'permanent');
    await js(`modules.value='bank-statement-process';modules.dispatchEvent(new Event('change'));`);
    assert.equal(await js('days.value'), 'inherit');
    await js(`days.value='30';days.dispatchEvent(new Event('change'));`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.deepEqual(await js('retentionWrites'), [90, null, null, {moduleId:'bank-statement-process',retentionDays:30}]);
    assert.equal(await js('days.value'), '30');
    assert.deepEqual(await js('__testErrors'), []);
  });


  await test('缺省回包与兼容 defaultRetentionDays 的展示回退一致，读取不保存', async () => {
    await setup({ selectBatch: false });
    await js(`window.retentionWrites=[]; fixtureApi.setRetentionDays=async value=>retentionWrites.push(value); void 0;`);
    for (const [payload, value, label] of [
      ['{}','permanent','永久'], ['{retentionDays:undefined}','permanent','永久'],
      ['{defaultRetentionDays:null}','permanent','永久'], ['{defaultRetentionDays:60}','60','60 天']
    ]) {
      await js(`
        fixtureApi.getSettings=async()=>({status:'success',settings:${payload}});
        settingsOverlay.querySelector('[data-tab="data"]').click();
      `);
      await js('new Promise(resolve=>setTimeout(resolve,10))');
      await js(`var modules=settingsOverlay.querySelector('[data-role="archive-retention-module"]');modules.value='';modules.dispatchEvent(new Event('change'));`);
      assert.equal(await js(`settingsOverlay.querySelector('[data-role="archive-retention-days"]').value`),value);
      await js(`modules.value='bank-statement-process';modules.dispatchEvent(new Event('change'));`);
      assert.equal(await js(`settingsOverlay.querySelector('[data-role="archive-retention-days"] [value="inherit"]').textContent`),`跟随默认（${label}）`);
      await js(`settingsOverlay.querySelector('[data-tab="archive"]').click();`);
    }
    assert.deepEqual(await js('retentionWrites'),[]);
  });

  await test('数据管理页：链接表保留期限按表显示内置默认，切换表不保存', async () => {
    await setup({ selectBatch: false, withLinked: true });
    await openDataTab();
    const view = await js(`(() => {
      const section = settingsOverlay.querySelector('[data-role="linked-retention-section"]');
      const table = section.querySelector('[data-role="linked-retention-table"]');
      const days = section.querySelector('[data-role="linked-retention-days"]');
      return { hidden: section.hidden, heading: section.querySelector('h4').textContent,
        labels: Array.from(section.querySelectorAll('.archive-center-field > span')).map(el => el.textContent),
        tables: Array.from(table.options).map(option => option.textContent),
        options: Array.from(days.options).map(option => option.value),
        table: table.value, days: days.value, disabled: [table.disabled, days.disabled] };
    })()`);
    assert.deepEqual(view, {
      hidden: false, heading: '链接表保留期限', labels: ['链接表名称', '保留期限'],
      tables: ['网关对账单表库', '外汇交割表库', '银行对账单表'],
      options: ['15', '30', '60', '90', '180', '365', 'permanent'],
      table: 'gateway-bill', days: '15', disabled: [false, false]
    });
    await js(`var linkedTable=settingsOverlay.querySelector('[data-role="linked-retention-table"]'); linkedTable.value='fx-settlement'; linkedTable.dispatchEvent(new Event('change'));`);
    assert.equal(await js(`settingsOverlay.querySelector('[data-role="linked-retention-days"]').value`), 'permanent');
    await js(`linkedTable.value='bank-deposit'; linkedTable.dispatchEvent(new Event('change'));`);
    assert.equal(await js(`settingsOverlay.querySelector('[data-role="linked-retention-days"]').value`), '60');
    assert.deepEqual(await js('__linkedTest.writes'), []);
    assert.deepEqual(await js('__testErrors'), []);
  });

  for (const viewport of [
    { theme: 'light', width: 1080, height: 760, zoom: 1 },
    { theme: 'dark', width: 1080, height: 760, zoom: 1.5 },
    { theme: 'light', width: 1240, height: 860, zoom: 1.25 }
  ]) {
    const label = `${viewport.theme}-${viewport.width}x${viewport.height}-${viewport.zoom * 100}`;
    await test(`数据管理页 ${label}：两类期限控件同宽对齐、无溢出（生产样式）`, async () => {
      await setup({ selectBatch: false, withLinked: true, layout: viewport });
      await openDataTab();
      const layout = await js(`(() => {
        const pane = settingsOverlay.querySelector('[data-pane="data"]');
        const scroll = pane.querySelector('.data-management-scroll');
        const paneRect = pane.getBoundingClientRect();
        const box = (selector) => {
          const el = pane.querySelector(selector);
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return { left: Math.round(rect.left), width: Math.round(rect.width), height: Math.round(rect.height),
            inside: rect.left >= paneRect.left - 1 && rect.right <= paneRect.right + 1,
            visible: style.visibility === 'visible' && style.display !== 'none' };
        };
        return {
          headings: Array.from(pane.querySelectorAll('h4')).map(el => el.textContent),
          archiveModule: box('[data-role="archive-retention-module"]'),
          archiveDays: box('[data-role="archive-retention-days"]'),
          linkedTable: box('[data-role="linked-retention-table"]'),
          linkedDays: box('[data-role="linked-retention-days"]'),
          overflow: scroll.scrollWidth > scroll.clientWidth + 1
        };
      })()`);
      assert.deepEqual(layout.headings, ['输入/输出文件保留期限', '链接表保留期限']);
      for (const key of ['archiveModule', 'archiveDays', 'linkedTable', 'linkedDays']) {
        assert.equal(layout[key].visible && layout[key].inside && layout[key].height > 0, true, key);
      }
      assert.equal(layout.archiveModule.width, 224);
      assert.equal(layout.linkedTable.width, 224);
      assert.equal(layout.archiveDays.width, 132);
      assert.equal(layout.linkedDays.width, 132);
      assert.equal(layout.linkedTable.left, layout.archiveModule.left);
      assert.equal(layout.linkedDays.left, layout.archiveDays.left);
      assert.equal(layout.linkedTable.height, layout.archiveModule.height);
      assert.equal(layout.overflow, false);
      assert.deepEqual(await js('__testErrors'), []);
      await layoutDriver.evidence(`data-management-${label.replace(/\./g, '')}`, { layout });
    });
  }

  await test('数据管理页：链接表期限串行保存，保存中禁止切表与关闭，失败回显最近成功值', async () => {
    await setup({ selectBatch: false, withLinked: true });
    await js('__linkedTest.deferred = true; void 0;');
    await openDataTab();
    await js(`
      var linkedTable=settingsOverlay.querySelector('[data-role="linked-retention-table"]');
      var linkedDays=settingsOverlay.querySelector('[data-role="linked-retention-days"]');
      linkedDays.value='30'; linkedDays.dispatchEvent(new Event('change'));
      linkedDays.value='permanent'; linkedDays.dispatchEvent(new Event('change'));
      linkedTable.value='bank-deposit'; linkedTable.dispatchEvent(new Event('change'));
    `);
    assert.equal(await js('linkedTable.value'), 'gateway-bill');
    assert.equal(await js('linkedTable.disabled'), true);
    assert.equal(await js('settingsHandle.close().status'), 'blocked');
    assert.deepEqual(await js('__linkedTest.writes'), [{ tableKey: 'gateway-bill', retentionDays: 30 }]);
    await js('__linkedTest.resolvers.shift()()');
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.deepEqual(await js('__linkedTest.writes'), [
      { tableKey: 'gateway-bill', retentionDays: 30 },
      { tableKey: 'gateway-bill', retentionDays: null }
    ]);
    await js(`__linkedTest.resolvers.shift()({status:'failed',message:'模拟保存失败'})`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js('linkedDays.value'), '30');
    assert.match(await js(`settingsOverlay.querySelector('[data-role="data-feedback"]').textContent`), /链接表保留期限保存失败：模拟保存失败/);
    assert.equal(await js('linkedTable.disabled'), false);
    assert.equal(await js('settingsHandle.close().status'), 'closed');
    assert.deepEqual(await js('__testErrors'), []);
  });

  await test('数据管理页：链接表期限保存中阻止存档批次删除预检，保存结算后恢复', async () => {
    await setup({ withLinked: true });
    await js('__linkedTest.deferred = true; void 0;');
    await openDataTab();
    await js(`var linkedDays=settingsOverlay.querySelector('[data-role="linked-retention-days"]'); linkedDays.value='30'; linkedDays.dispatchEvent(new Event('change'));`);
    await js(`settingsOverlay.querySelector('[data-action="delete-archive-batch"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.equal(await js('__settingsTest.prepares.length'), 0);
    assert.match(await js(`settingsOverlay.querySelector('[data-role="archive-feedback"]').textContent`), /保留期限正在保存/);
    await js('__linkedTest.resolvers.shift()()');
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    await js(`settingsOverlay.querySelector('[data-action="delete-archive-batch"]').click()`);
    await js('new Promise(resolve=>setTimeout(resolve,10))');
    assert.deepEqual(await js('__settingsTest.prepares'), ['902']);
    assert.deepEqual(await js('__testErrors'), []);
  });
};
