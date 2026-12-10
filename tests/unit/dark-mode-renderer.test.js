const test = require('node:test');
const assert = require('node:assert/strict');
const { createController, mountSettings, paint } = require('../../src/renderer-dark-mode');
const {
  DEFAULT_DARK_MODE_SCHEDULE,
  DARK_MODE_LIGHTNESS_PALETTE,
  resolveDarkModePalette
} = require('../../src/shared/dark-mode-schedule');

const enabled = { ...DEFAULT_DARK_MODE_SCHEDULE, enabled: true };
const makeSnapshot = (revision, theme = 'light', config = DEFAULT_DARK_MODE_SCHEDULE) => ({
  darkModeSchedule: { ...config }, effectiveTheme: theme, themeRevision: revision
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolveValue, rejectValue) => { resolve = resolveValue; reject = rejectValue; });
  return { promise, resolve, reject };
}

function makeStyle() {
  // 记录 paint 写入的内联 CSS 变量，便于断言深浅度只在深色时生效。
  const vars = new Map();
  return {
    vars,
    setProperty(name, value) { vars.set(name, value); },
    removeProperty(name) { vars.delete(name); }
  };
}

function harness() {
  const order = [];
  let listener;
  let unsubscribed = 0;
  const calls = [];
  const pending = [];
  const changes = [];
  const document = { documentElement: { dataset: { theme: 'light' }, style: makeStyle() } };
  const controller = createController({
    document,
    onChange: (snapshot) => changes.push(snapshot),
    api: {
      onDarkModeScheduleChanged(callback) {
        order.push('subscribe');
        listener = callback;
        return () => { unsubscribed += 1; listener = null; };
      },
      setDarkModeSchedule(config) {
        calls.push(config);
        const request = deferred();
        pending.push(request);
        return request.promise;
      }
    }
  });
  return {
    controller, document, calls, pending, changes, order,
    emit: (snapshot) => listener?.(snapshot),
    unsubscribed: () => unsubscribed
  };
}

function mountHarness(h = harness(), options) {
  // 只模拟设置组件需要的节点和事件；保存、订阅与字段合并使用真实组件。
  const nodes = Object.fromEntries(['enabled', 'start', 'end', 'status', 'feedback', 'lightness-adjust', 'dynamic-background', 'fields'].map((name) => {
    const listeners = new Map();
    return [name, {
      value: '', checked: false, hidden: false, isConnected: true,
      addEventListener(type, listener) { listeners.set(type, listener); },
      dispatch(type) {
        if (type === 'blur' && h.document.activeElement === this) h.document.activeElement = null;
        return listeners.get(type)?.({ currentTarget: this });
      },
      focus() { h.document.activeElement = this; }
    }];
  }));
  const host = {
    innerHTML: '', ownerDocument: h.document, isConnected: true,
    querySelector(selector) {
      if (selector === 'fieldset') return nodes.fields;
      const name = selector.match(/^\[data-role="dark-mode-(enabled|start|end|status|feedback|lightness-adjust|dynamic-background)"\]$/)?.[1];
      assert.ok(name, `未模拟的设置节点：${selector}`);
      return nodes[name];
    }
  };
  const view = mountSettings(host, h.controller, options);
  return { ...h, nodes, view };
}

test('先订阅事件，新事件先到时较晚的 app:get-info 旧快照不能覆盖主题', async () => {
  const h = harness();
  const getInfo = deferred();
  h.order.push('get-info');
  const load = getInfo.promise.then((snapshot) => h.controller.accept(snapshot));
  h.emit(makeSnapshot(2, 'dark', enabled));
  getInfo.resolve(makeSnapshot(1));
  assert.equal(await load, false);
  assert.deepEqual(h.order, ['subscribe', 'get-info']);
  assert.equal(h.document.documentElement.dataset.theme, 'dark');
  assert.equal(h.document.documentElement.style.colorScheme, 'dark');
  assert.equal(h.controller.getSnapshot().themeRevision, 2);
  assert.equal(h.controller.getSnapshot().ready, true);
  assert.equal(h.changes.length, 1);
  h.controller.dispose();
});

test('加载前与非法配置禁止保存，不发出 IPC', async () => {
  const h = harness();
  await assert.rejects(h.controller.save(enabled), /尚未加载/);
  h.emit(makeSnapshot(1));
  await assert.rejects(h.controller.save({ ...enabled, endTime: enabled.startTime }), /不能相同/);
  assert.equal(h.calls.length, 0);
  assert.equal(h.controller.getSnapshot().saving, false);
  h.controller.dispose();
});

test('保存中防止重复请求，成功后应用完整快照并释放 saving', async () => {
  const h = harness();
  h.emit(makeSnapshot(1));
  const observed = [];
  const cancel = h.controller.subscribe((snapshot) => observed.push(snapshot));
  const operation = h.controller.save(enabled);
  assert.equal(h.controller.getSnapshot().saving, true);
  assert.equal(h.document.documentElement.dataset.theme, 'light');
  await assert.rejects(h.controller.save(enabled), /正在保存/);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.calls[0], enabled);
  h.pending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', enabled) });
  await operation;
  assert.equal(h.controller.getSnapshot().saving, false);
  assert.deepEqual(h.controller.getSnapshot().darkModeSchedule, enabled);
  assert.equal(h.document.documentElement.dataset.theme, 'dark');
  assert.equal(observed.at(-1).saving, false);
  cancel();
  const count = observed.length;
  h.emit(makeSnapshot(3));
  assert.equal(observed.length, count);
  h.controller.dispose();
});

test('保存失败与 IPC 拒绝保留原主题和配置，同时允许后续重试', async () => {
  const h = harness();
  h.emit(makeSnapshot(1, 'dark', enabled));
  const before = h.controller.getSnapshot();
  let operation = h.controller.save(DEFAULT_DARK_MODE_SCHEDULE);
  h.pending[0].resolve({ status: 'failed', message: '数据库不可写' });
  await assert.rejects(operation, /数据库不可写/);
  assert.deepEqual(h.controller.getSnapshot(), before);
  operation = h.controller.save(DEFAULT_DARK_MODE_SCHEDULE);
  h.pending[1].reject(new Error('IPC 已断开'));
  await assert.rejects(operation, /IPC 已断开/);
  assert.deepEqual(h.controller.getSnapshot(), before);
  assert.equal(h.document.documentElement.dataset.theme, 'dark');
  operation = h.controller.save(DEFAULT_DARK_MODE_SCHEDULE);
  h.pending[2].resolve({ status: 'ok', ...makeSnapshot(2) });
  await operation;
  assert.equal(h.controller.getSnapshot().effectiveTheme, 'light');
  h.controller.dispose();
});

test('保存期间收到较新事件，较旧但合法的保存回包不能反向覆盖', async () => {
  const h = harness();
  h.emit(makeSnapshot(1));
  const operation = h.controller.save(enabled);
  h.emit(makeSnapshot(3, 'dark', enabled));
  h.pending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'light', enabled) });
  await operation;
  assert.equal(h.controller.getSnapshot().themeRevision, 3);
  assert.equal(h.controller.getSnapshot().effectiveTheme, 'dark');
  assert.equal(h.controller.getSnapshot().saving, false);
  h.controller.dispose();
});

test('编辑开始时间期间其他窗口关闭并修改结束时间，提交保留外部修改且不重新启用', async () => {
  const h = harness();
  h.emit(makeSnapshot(1, 'dark', enabled));
  const { nodes, view } = mountHarness(h);
  try {
    nodes.start.focus();
    nodes.start.value = '19:30';
    nodes.start.dispatch('input');
    const external = { enabled: false, startTime: '18:30', endTime: '08:00' };
    h.emit(makeSnapshot(2, 'light', external));

    assert.equal(nodes.start.value, '19:30', '保留当前正在编辑的开始时间');
    assert.equal(nodes.enabled.checked, false, '同步外部关闭操作');
    assert.equal(nodes.end.value, '08:00', '同步外部修改且本地未编辑的结束时间');
    assert.equal(h.calls.length, 0, '外部通知不触发保存');
    assert.equal(h.document.documentElement.dataset.theme, 'light');

    const saving = nodes.start.dispatch('change');
    const expected = { ...external, startTime: '19:30' };
    assert.deepEqual(h.calls, [expected], '只合入本窗口编辑的字段');
    assert.equal(nodes.fields.disabled, false, '保存期间仍可编辑时间');
    h.pending[0].resolve({ status: 'ok', ...makeSnapshot(3, 'light', expected) });
    await saving;

    assert.deepEqual(h.controller.getSnapshot().darkModeSchedule, expected);
    assert.equal(h.document.documentElement.dataset.theme, 'light', '保存时间不会意外重新启用深色');
    assert.equal(nodes.fields.disabled, false);
    assert.equal(nodes.enabled.checked, false);
    assert.equal(nodes.end.value, '08:00');
  } finally {
    view.destroy();
    h.controller.dispose();
  }
});

test('慢保存期间连续编辑两个时间，旧回包不覆盖草稿且后续请求合并最新值', async () => {
  const h = mountHarness();
  h.emit(makeSnapshot(1, 'dark', enabled));
  const { start, end, fields } = h.nodes;
  try {
    start.focus();
    start.value = '01:30';
    start.dispatch('input');
    const saving = start.dispatch('change');
    assert.equal(fields.disabled, false);
    start.value = '19:30';
    start.dispatch('input');
    start.dispatch('change');
    end.focus();
    end.value = '08:00';
    end.dispatch('input');
    end.dispatch('change');
    assert.equal(h.calls.length, 1, '在途请求期间不并发调用 IPC');
    h.pending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', h.calls[0]) });
    await new Promise(setImmediate);
    assert.equal(start.value, '19:30');
    assert.equal(end.value, '08:00');
    assert.equal(h.document.activeElement, end, '旧请求结束不能抢回开始框焦点');
    assert.deepEqual(h.calls[1], { enabled: true, startTime: '19:30', endTime: '08:00' });
    assert.equal(h.controller.getSnapshot().saving, true, '队列完成之前保持关闭保护');
    h.pending[1].resolve({ status: 'ok', ...makeSnapshot(3, 'dark', h.calls[1]) });
    await saving;
    assert.equal(h.calls.length, 2, '合并中间编辑，只保存最新完整时段');
    assert.deepEqual(h.controller.getSnapshot().darkModeSchedule, h.calls[1]);
    assert.equal(h.controller.getSnapshot().saving, false);
  } finally { h.view.destroy(); h.controller.dispose(); }
});

test('保存失败不打断活动时间框，离开后回读已保存时段并可重试', async () => {
  const h = mountHarness();
  h.emit(makeSnapshot(1, 'dark', enabled));
  const { start, feedback } = h.nodes;
  try {
    start.focus();
    start.value = '01:30';
    start.dispatch('input');
    const saving = start.dispatch('change');
    h.pending[0].reject(new Error('数据库不可写'));
    await saving;
    assert.equal(start.value, '01:30', '失败回包不能重写正在编辑的原生分段');
    assert.equal(h.document.activeElement, start);
    assert.equal(feedback.hidden, false);
    assert.match(feedback.textContent, /数据库不可写/);
    assert.deepEqual(h.controller.getSnapshot().darkModeSchedule, enabled);
    assert.equal(h.document.documentElement.dataset.theme, 'dark');
    start.dispatch('blur');
    assert.equal(start.value, '17:30', '失败编辑离开后显示持久配置');
    start.value = '19:30';
    const retry = start.dispatch('change');
    h.pending[1].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', h.calls[1]) });
    await retry;
    assert.equal(h.controller.getSnapshot().darkModeSchedule.startTime, '19:30');
    assert.equal(feedback.hidden, true);
  } finally { h.view.destroy(); h.controller.dispose(); }
});

test('保存回包不能清除更新的非法草稿，排队关闭仍使用已保存时段', async () => {
  const h = mountHarness();
  h.emit(makeSnapshot(1, 'dark', enabled));
  const { start, end, feedback } = h.nodes;
  try {
    start.value = '19:30';
    const saving = start.dispatch('change');
    end.value = '';
    end.dispatch('input');
    end.dispatch('change');
    h.pending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', h.calls[0]) });
    await saving;
    assert.equal(end.value, '', '保留仍未完成的草稿供用户继续输入');
    assert.equal(h.calls.length, 1, '非法草稿不发送请求');
    assert.equal(feedback.hidden, false);

    start.value = '20:30';
    start.dispatch('input');
    // 先补齐草稿，发出一个待完成的时段保存。
    end.value = '08:00';
    const pending = end.dispatch('change');
    h.nodes.enabled.checked = false;
    h.nodes.enabled.dispatch('change');
    assert.equal(h.calls.length, 2);
    h.pending[1].resolve({ status: 'ok', ...makeSnapshot(3, 'dark', h.calls[1]) });
    await new Promise(setImmediate);
    assert.deepEqual(h.calls[2], { ...h.calls[1], enabled: false });
    h.pending[2].resolve({ status: 'ok', ...makeSnapshot(4, 'light', h.calls[2]) });
    await pending;
    assert.equal(h.nodes.enabled.checked, false);
    assert.equal(h.document.documentElement.dataset.theme, 'light');
    assert.equal(feedback.hidden, true);
  } finally { h.view.destroy(); h.controller.dispose(); }
});

test('无效时间草稿不阻止直接关闭，销毁后不发送队列里的后续编辑', async () => {
  const h = mountHarness();
  h.emit(makeSnapshot(1, 'dark', enabled));
  try {
    h.nodes.start.value = '';
    h.nodes.start.dispatch('input');
    await h.nodes.start.dispatch('change');
    assert.equal(h.calls.length, 0);
    h.nodes.enabled.checked = false;
    const saving = h.nodes.enabled.dispatch('change');
    assert.deepEqual(h.calls, [{ ...enabled, enabled: false }]);
    h.nodes.start.value = '19:30';
    h.nodes.start.dispatch('change');
    h.view.destroy();
    h.pending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'light', h.calls[0]) });
    await saving;
    assert.equal(h.calls.length, 1, '销毁面板后不继续保存草稿');
    h.nodes.end.dispatch('change');
    assert.equal(h.calls.length, 1, '已销毁节点上的事件不发起保存');
  } finally { h.view.destroy(); h.controller.dispose(); }
});

for (const closeSucceeds of [true, false]) {
  test(`关闭排队后新时间继续保存，关闭${closeSucceeds ? '成功' : '失败'}不吞后续编辑`, async () => {
    const h = mountHarness();
    h.emit(makeSnapshot(1, 'dark', enabled));
    const { start, end, feedback } = h.nodes;
    try {
      end.value = '08:00';
      const saving = end.dispatch('change');
      h.nodes.enabled.checked = false;
      h.nodes.enabled.dispatch('change');
      start.focus();
      start.value = '20:30';
      start.dispatch('input');
      start.dispatch('change');
      assert.equal(h.calls.length, 1, '时间编辑发生在关闭请求排队期间');
      h.pending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', h.calls[0]) });
      await new Promise(setImmediate);
      assert.deepEqual(h.calls[1], { enabled: false, startTime: '17:30', endTime: '08:00' }, '先用已保存时段关闭');
      h.pending[1].resolve(closeSucceeds
        ? { status: 'ok', ...makeSnapshot(3, 'light', h.calls[1]) }
        : { status: 'failed', message: '关闭设置写入失败' });
      await new Promise(setImmediate);
      const expected = { enabled: !closeSucceeds, startTime: '20:30', endTime: '08:00' };
      assert.deepEqual(h.calls[2], expected, '关闭之后的编辑应有后续请求');
      assert.equal(h.controller.getSnapshot().saving, true, '后续编辑结算前继续阻止关闭弹窗');
      assert.equal(start.value, '20:30');
      h.pending[2].resolve({ status: 'ok', ...makeSnapshot(4, closeSucceeds ? 'light' : 'dark', expected) });
      await saving;
      start.dispatch('blur');
      assert.equal(start.value, '20:30', '保存后失焦不能回退旧值');
      assert.deepEqual(h.controller.getSnapshot().darkModeSchedule, expected);
      assert.equal(h.calls.length, 3, '请求串行并且没有丢失或重复');
      assert.equal(feedback.hidden, closeSucceeds);
      if (!closeSucceeds) assert.match(feedback.textContent, /关闭设置写入失败/, '后续成功保存不能掩盖关闭失败');
    } finally { h.view.destroy(); h.controller.dispose(); }
  });

  test(`关闭后新非法草稿保留且不阻止关闭请求${closeSucceeds ? '成功' : '失败反馈'}`, async () => {
    const h = mountHarness();
    h.emit(makeSnapshot(1, 'dark', enabled));
    const { start, end, feedback } = h.nodes;
    try {
      end.value = '08:00';
      const saving = end.dispatch('change');
      h.nodes.enabled.checked = false;
      h.nodes.enabled.dispatch('change');
      start.focus();
      start.value = '';
      start.dispatch('input');
      start.dispatch('change');
      h.pending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', h.calls[0]) });
      await new Promise(setImmediate);
      assert.deepEqual(h.calls[1], { enabled: false, startTime: '17:30', endTime: '08:00' });
      h.pending[1].resolve(closeSucceeds
        ? { status: 'ok', ...makeSnapshot(3, 'light', h.calls[1]) }
        : { status: 'failed', message: '关闭设置写入失败' });
      await saving;
      assert.equal(h.calls.length, 2, '非法草稿不发送额外请求');
      assert.equal(h.nodes.enabled.checked, !closeSucceeds);
      assert.equal(h.controller.getSnapshot().effectiveTheme, closeSucceeds ? 'light' : 'dark');
      start.dispatch('blur');
      assert.equal(start.value, '', '关闭后新草稿不能被当作旧草稿丢弃');
      assert.equal(feedback.hidden, false);
      assert.match(feedback.textContent, /HH:mm/);
      if (!closeSucceeds) assert.match(feedback.textContent, /关闭设置写入失败/, '校验错误不能覆盖关闭失败原因');
      start.value = '20:30';
      const retry = start.dispatch('change');
      h.pending[2].resolve({ status: 'ok', ...makeSnapshot(4, closeSucceeds ? 'light' : 'dark', h.calls[2]) });
      await retry;
      assert.equal(h.controller.getSnapshot().darkModeSchedule.startTime, '20:30');
      assert.equal(feedback.hidden, true, '用户修正并保存成功后解除旧错误提示');
    } finally { h.view.destroy(); h.controller.dispose(); }
  });
}

test('无效事件快照被拒绝，不能将关闭配置与深色状态拼接', () => {
  const h = harness();
  h.emit(makeSnapshot(1));
  const before = h.controller.getSnapshot();
  for (const value of [
    null,
    { ...makeSnapshot(2), themeRevision: NaN },
    { ...makeSnapshot(2), themeRevision: 1.5 },
    { ...makeSnapshot(2), effectiveTheme: 'system' },
    { themeRevision: 2, effectiveTheme: 'dark' },
    makeSnapshot(2, 'dark', { ...enabled, enabled: false }),
    { ...makeSnapshot(2, 'dark'), darkModeSchedule: { ...enabled, endTime: enabled.startTime } }
  ]) {
    assert.equal(h.controller.accept(value), false);
    assert.deepEqual(h.controller.getSnapshot(), before);
  }
  h.controller.dispose();
});

test('status ok 但缺少 revision、主题或合法配置的回包报错并保留当前状态', async () => {
  for (const response of [
    { status: 'ok', effectiveTheme: 'dark', darkModeSchedule: enabled },
    { status: 'ok', ...makeSnapshot(2, 'dark', enabled), themeRevision: NaN },
    { status: 'ok', ...makeSnapshot(2, 'dark', enabled), effectiveTheme: 'system' },
    { status: 'ok', themeRevision: 2, effectiveTheme: 'dark' },
    { status: 'ok', ...makeSnapshot(2, 'dark', { ...enabled, startTime: '24:00' }) }
  ]) {
    const h = harness();
    h.emit(makeSnapshot(1));
    const before = h.controller.getSnapshot();
    const operation = h.controller.save(enabled);
    h.pending[0].resolve(response);
    await assert.rejects(operation, /无效状态/);
    assert.deepEqual(h.controller.getSnapshot(), before);
    h.controller.dispose();
  }
});

test('销毁取消事件订阅和通知，正在保存的回包不再重绘；快照副本不共享配置', async () => {
  const h = harness();
  h.emit(makeSnapshot(1));
  const copy = h.controller.getSnapshot();
  copy.darkModeSchedule.enabled = false;
  assert.equal(h.controller.getSnapshot().darkModeSchedule.enabled, true);
  const observed = [];
  h.controller.subscribe((snapshot) => observed.push(snapshot));
  const operation = h.controller.save(enabled);
  h.controller.dispose();
  assert.equal(h.unsubscribed(), 1);
  const notificationCount = observed.length;
  h.emit(makeSnapshot(2, 'dark', enabled));
  h.pending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', enabled) });
  await operation;
  assert.equal(observed.length, notificationCount);
  assert.equal(h.document.documentElement.dataset.theme, 'light');
  assert.equal(h.controller.accept(makeSnapshot(3, 'dark', enabled)), false);
});

// v3.2.17 深浅度：paint 只在深色且 >0 时写内联变量；预览强制深色，退出按最新快照恢复。
function lightnessHarness() {
  const h = harness();
  const lightnessCalls = [];
  const lightnessPending = [];
  h.controller.dispose();
  const controller = createController({
    document: h.document,
    onChange: (snapshot) => h.changes.push(snapshot),
    api: {
      onDarkModeScheduleChanged(callback) { h.listener = callback; return () => {}; },
      setDarkModeLightness(value) {
        lightnessCalls.push(value);
        const request = deferred();
        lightnessPending.push(request);
        return request.promise;
      }
    }
  });
  return {
    ...h, controller, lightnessCalls, lightnessPending,
    emit: (snapshot) => h.listener?.(snapshot),
    bg: () => h.document.documentElement.style.vars.get('--bg'),
    theme: () => h.document.documentElement.dataset.theme
  };
}

test('paint 仅在深色且深浅度 >0 时写入调色变量，切回浅色或 0 时全部移除', () => {
  const document = { documentElement: { dataset: {}, style: makeStyle() } };
  paint(document, 'dark', 100);
  assert.equal(document.documentElement.style.vars.size, DARK_MODE_LIGHTNESS_PALETTE.length);
  assert.equal(document.documentElement.style.vars.get('--bg'), '#383d46');
  assert.equal(document.documentElement.style.vars.get('--header'), 'rgba(56, 61, 70, 0.88)');
  paint(document, 'light', 100);
  assert.equal(document.documentElement.style.vars.size, 0);
  assert.equal(document.documentElement.style.colorScheme, 'light');
  paint(document, 'dark', 50);
  paint(document, 'dark', 0);
  assert.equal(document.documentElement.style.vars.size, 0);
  paint(document, 'dark', 'bad');
  assert.equal(document.documentElement.style.vars.size, 0);
  assert.deepEqual(resolveDarkModePalette(0)['--bg'], '#111419');
});

test('快照深浅度：深色时应用，非法值整份拒绝，缺省沿用当前值', () => {
  const h = lightnessHarness();
  assert.equal(h.controller.accept({ ...makeSnapshot(1, 'dark', enabled), darkModeLightness: 40 }), true);
  assert.equal(h.bg(), '#21242b');
  for (const darkModeLightness of [-1, 101, 2.5, '40', null]) {
    assert.equal(h.controller.accept({ ...makeSnapshot(2, 'dark', enabled), darkModeLightness }), false);
  }
  assert.equal(h.controller.getSnapshot().themeRevision, 1);
  assert.equal(h.controller.accept(makeSnapshot(2, 'light', enabled)), true);
  assert.equal(h.controller.getSnapshot().darkModeLightness, 40);
  assert.equal(h.bg(), undefined);
  h.controller.dispose();
});

test('浅色时段预览强制深色，滑动实时变化，预览中到点切换只更新快照，退出按最新主题恢复', () => {
  const h = lightnessHarness();
  assert.throws(() => h.controller.startPreview(), /尚未加载/);
  h.emit({ ...makeSnapshot(1, 'light', enabled), darkModeLightness: 30 });
  const started = h.controller.startPreview();
  assert.equal(started.previewLightness, 30);
  assert.equal(h.theme(), 'dark');
  assert.equal(h.changes.at(-1).previewLightness, 30);
  h.controller.setPreviewLightness(100);
  assert.equal(h.bg(), '#383d46');
  assert.throws(() => h.controller.setPreviewLightness(101), /0 到 100/);
  assert.equal(h.bg(), '#383d46');
  h.emit({ ...makeSnapshot(2, 'dark', enabled), darkModeLightness: 30 });
  assert.equal(h.bg(), '#383d46');
  h.controller.stopPreview();
  assert.equal(h.controller.getSnapshot().previewLightness, null);
  assert.equal(h.theme(), 'dark');
  assert.equal(h.bg(), '#1d2027');
  // 未开始预览时调整预览值不生效。
  h.controller.setPreviewLightness(80);
  assert.equal(h.bg(), '#1d2027');
  h.controller.dispose();
});

test('saveLightness 校验后单次保存；失败保留已保存值，成功应用回包', async () => {
  const h = lightnessHarness();
  await assert.rejects(h.controller.saveLightness(50), /尚未加载/);
  h.emit({ ...makeSnapshot(1, 'dark', enabled), darkModeLightness: 10 });
  await assert.rejects(h.controller.saveLightness(101), /0 到 100/);
  assert.equal(h.lightnessCalls.length, 0);
  const failing = h.controller.saveLightness(50);
  assert.equal(h.controller.getSnapshot().saving, true);
  await assert.rejects(h.controller.saveLightness(60), /正在保存/);
  h.lightnessPending[0].resolve({ status: 'failed', message: '模拟数据库写入失败' });
  await assert.rejects(failing, /模拟数据库写入失败/);
  assert.equal(h.controller.getSnapshot().darkModeLightness, 10);
  assert.equal(h.controller.getSnapshot().saving, false);
  const saving = h.controller.saveLightness(50);
  h.lightnessPending[1].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', enabled), darkModeLightness: 50 });
  assert.equal((await saving).darkModeLightness, 50);
  assert.equal(h.bg(), '#252930');
  assert.deepEqual(h.lightnessCalls, [50, 50]);
  h.controller.dispose();
});

test('【调节】无宿主或保存中禁用；点击把调节层交给宿主打开', async () => {
  const withoutHost = mountHarness();
  withoutHost.emit(makeSnapshot(1));
  assert.equal(withoutHost.nodes['lightness-adjust'].disabled, true);
  withoutHost.view.destroy();
  const layers = [];
  const base = harness();
  // 调节层的真实 DOM 行为由 renderer-lifecycle 的 dark-mode-lightness 覆盖，这里只需可构造的节点。
  base.document.createElement = () => ({
    innerHTML: '',
    querySelector: () => ({ value: '', textContent: '', addEventListener() {} })
  });
  const h = mountHarness(base, { openLayer: (layer) => layers.push(layer) });
  h.nodes['lightness-adjust'].dispatch('click');
  assert.equal(layers.length, 0, '加载前不打开');
  h.emit(makeSnapshot(1));
  assert.equal(h.nodes['lightness-adjust'].disabled, false);
  const saving = h.controller.save(enabled);
  assert.equal(h.nodes['lightness-adjust'].disabled, true);
  h.pending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'light', enabled) });
  await saving;
  assert.equal(h.nodes['lightness-adjust'].disabled, false);
  h.nodes['lightness-adjust'].dispatch('click');
  assert.equal(layers.length, 1);
  assert.deepEqual(layers[0].dismiss, { escape: true, backdrop: false });
  assert.equal(layers[0].canClose(), true);
  h.view.destroy();
  h.nodes['lightness-adjust'].dispatch('click');
  assert.equal(layers.length, 1, '销毁后不再打开');
});

// v3.2.26 动态背景特效开关：与深浅度一样随快照下发，单独保存。
function dynamicBackgroundHarness() {
  const h = harness();
  const dynamicCalls = [];
  const dynamicPending = [];
  h.controller.dispose();
  const controller = createController({
    document: h.document,
    onChange: (snapshot) => h.changes.push(snapshot),
    api: {
      onDarkModeScheduleChanged(callback) { h.listener = callback; return () => {}; },
      setDarkModeSchedule(config) {
        h.calls.push(config);
        const request = deferred();
        h.pending.push(request);
        return request.promise;
      },
      setDynamicBackground(value) {
        dynamicCalls.push(value);
        const request = deferred();
        dynamicPending.push(request);
        return request.promise;
      }
    }
  });
  return { ...h, controller, dynamicCalls, dynamicPending, emit: (snapshot) => h.listener?.(snapshot) };
}

test('快照动态背景开关：默认不启用，非布尔整份拒绝，缺省沿用当前值并通知应用壳', () => {
  const h = dynamicBackgroundHarness();
  assert.equal(h.controller.getSnapshot().dynamicBackgroundEnabled, false);
  assert.equal(h.controller.accept({ ...makeSnapshot(1, 'dark', enabled), dynamicBackgroundEnabled: true }), true);
  assert.equal(h.changes.at(-1).dynamicBackgroundEnabled, true);
  for (const dynamicBackgroundEnabled of [0, 1, 'true', null]) {
    assert.equal(h.controller.accept({ ...makeSnapshot(2, 'dark', enabled), dynamicBackgroundEnabled }), false);
  }
  assert.equal(h.controller.getSnapshot().themeRevision, 1);
  assert.equal(h.controller.accept(makeSnapshot(2, 'dark', enabled)), true);
  assert.equal(h.controller.getSnapshot().dynamicBackgroundEnabled, true);
  h.controller.dispose();
});

test('saveDynamicBackground 校验后单次保存；失败保留已保存值，成功应用回包', async () => {
  const h = dynamicBackgroundHarness();
  await assert.rejects(h.controller.saveDynamicBackground(false), /尚未加载/);
  h.emit({ ...makeSnapshot(1, 'dark', enabled), dynamicBackgroundEnabled: true });
  await assert.rejects(h.controller.saveDynamicBackground('false'), /必须是布尔值/);
  assert.equal(h.dynamicCalls.length, 0);
  const failing = h.controller.saveDynamicBackground(false);
  assert.equal(h.controller.getSnapshot().saving, true);
  await assert.rejects(h.controller.saveDynamicBackground(true), /正在保存/);
  h.dynamicPending[0].resolve({ status: 'failed', message: '模拟数据库写入失败' });
  await assert.rejects(failing, /模拟数据库写入失败/);
  assert.equal(h.controller.getSnapshot().dynamicBackgroundEnabled, true);
  assert.equal(h.controller.getSnapshot().saving, false);
  const saving = h.controller.saveDynamicBackground(false);
  h.dynamicPending[1].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', enabled), dynamicBackgroundEnabled: false });
  assert.equal((await saving).dynamicBackgroundEnabled, false);
  assert.deepEqual(h.dynamicCalls, [false, false]);
  h.controller.dispose();
});

test('设置页「动态背景特效」：按快照勾选，切换即保存，保存途中再切换只补存与已保存值不同的最终值', async () => {
  const h = mountHarness(dynamicBackgroundHarness());
  const box = h.nodes['dynamic-background'];
  h.emit({ ...makeSnapshot(1, 'dark', enabled), dynamicBackgroundEnabled: true });
  assert.equal(box.checked, true, '默认勾选');
  box.checked = false;
  const loop = box.dispatch('change');
  assert.deepEqual(h.dynamicCalls, [false]);
  assert.equal(box.checked, false, '保存开始时的快照通知不能把勾选改回去');
  assert.ok(!box.disabled, '保存期间保持可用');
  // 保存途中「关 → 开 → 关」：最终值与即将存好的值相同，不再重复写库。
  box.checked = true;
  box.dispatch('change');
  box.checked = false;
  box.dispatch('change');
  assert.equal(h.dynamicCalls.length, 1);
  assert.equal(box.checked, false);
  h.dynamicPending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', enabled), dynamicBackgroundEnabled: false });
  await loop;
  assert.deepEqual(h.dynamicCalls, [false], '已保存的最终值不重复提交');
  assert.equal(box.checked, false);
  assert.equal(h.controller.getSnapshot().dynamicBackgroundEnabled, false);
  assert.equal(h.nodes.feedback.hidden, true, '成功保存不显示错误');

  // 保存途中改成另一个值：等回包后补存一次。
  box.checked = true;
  const second = box.dispatch('change');
  box.checked = false;
  box.dispatch('change');
  box.checked = true;
  box.dispatch('change');
  assert.deepEqual(h.dynamicCalls, [false, true]);
  h.dynamicPending[1].resolve({ status: 'ok', ...makeSnapshot(3, 'dark', enabled), dynamicBackgroundEnabled: true });
  await second;
  assert.deepEqual(h.dynamicCalls, [false, true]);
  box.checked = false;
  const third = box.dispatch('change');
  box.checked = true;
  box.dispatch('change');
  h.dynamicPending[2].resolve({ status: 'ok', ...makeSnapshot(4, 'dark', enabled), dynamicBackgroundEnabled: false });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.dynamicCalls, [false, true, false, true], '最终值与刚存好的值不同，补存一次');
  h.dynamicPending[3].resolve({ status: 'ok', ...makeSnapshot(5, 'dark', enabled), dynamicBackgroundEnabled: true });
  await third;
  assert.equal(box.checked, true);
  h.view.destroy();
});

test('设置页「动态背景特效」：保存失败回显并按已保存值复位；销毁后不再保存', async () => {
  const h = mountHarness(dynamicBackgroundHarness());
  const box = h.nodes['dynamic-background'];
  h.emit({ ...makeSnapshot(1, 'dark', enabled), dynamicBackgroundEnabled: true });
  box.checked = false;
  const loop = box.dispatch('change');
  h.dynamicPending[0].resolve({ status: 'failed', message: '模拟数据库写入失败' });
  await loop;
  assert.equal(box.checked, true, '失败后复位为已保存值');
  assert.equal(h.nodes.feedback.hidden, false);
  assert.match(h.nodes.feedback.textContent, /模拟数据库写入失败/);
  h.view.destroy();
  box.checked = false;
  assert.equal(box.dispatch('change'), undefined);
  assert.equal(h.dynamicCalls.length, 1, '销毁后不再保存');
});

test('动态背景保存在途时修改定时设置：等回包后再发，编辑不丢、不报「正在保存」', async () => {
  const h = mountHarness(dynamicBackgroundHarness());
  const box = h.nodes['dynamic-background'];
  h.emit({ ...makeSnapshot(1, 'dark', enabled), dynamicBackgroundEnabled: true });
  box.checked = false;
  const dynamicLoop = box.dispatch('change');
  // 背景保存未回包时关闭定时深色，并改了开始时间。
  h.nodes.enabled.checked = false;
  h.nodes.enabled.dispatch('input');
  const scheduleLoop = h.nodes.enabled.dispatch('change');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.calls.length, 0, '背景保存在途时定时保存先不发出');
  assert.equal(h.nodes.enabled.checked, false, '排队期间保留用户的编辑');
  assert.equal(h.nodes.feedback.hidden, true);
  h.dynamicPending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', enabled), dynamicBackgroundEnabled: false });
  await dynamicLoop;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls, [{ ...enabled, enabled: false }], '背景保存回包后发出定时保存');
  assert.equal(h.nodes.enabled.checked, false);
  h.pending[0].resolve({ status: 'ok', ...makeSnapshot(3, 'light', { ...enabled, enabled: false }) });
  await scheduleLoop;
  assert.equal(h.controller.getSnapshot().darkModeSchedule.enabled, false);
  assert.equal(h.controller.getSnapshot().dynamicBackgroundEnabled, false);
  assert.equal(h.nodes.feedback.hidden, true, '全程没有错误提示');
  h.view.destroy();
});

test('定时设置保存在途时切换动态背景：等回包后再发，勾选不被改回', async () => {
  const h = mountHarness(dynamicBackgroundHarness());
  const box = h.nodes['dynamic-background'];
  h.emit({ ...makeSnapshot(1, 'dark', enabled), dynamicBackgroundEnabled: true });
  h.nodes.enabled.checked = false;
  h.nodes.enabled.dispatch('input');
  const scheduleLoop = h.nodes.enabled.dispatch('change');
  assert.equal(h.calls.length, 1);
  assert.ok(!box.disabled, '定时保存期间开关仍可切换');
  box.checked = false;
  const dynamicLoop = box.dispatch('change');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.dynamicCalls.length, 0, '定时保存在途时背景保存先不发出');
  assert.equal(box.checked, false);
  h.pending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'light', { ...enabled, enabled: false }) });
  await scheduleLoop;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.dynamicCalls, [false]);
  assert.equal(box.checked, false, '定时回包的快照不能把排队中的勾选改回去');
  h.dynamicPending[0].resolve({ status: 'ok', ...makeSnapshot(3, 'light', { ...enabled, enabled: false }), dynamicBackgroundEnabled: false });
  await dynamicLoop;
  assert.equal(h.controller.getSnapshot().dynamicBackgroundEnabled, false);
  assert.equal(h.nodes.feedback.hidden, true, '全程没有错误提示');
  h.view.destroy();
});

test('时段草稿校验未通过时切换动态背景：背景照常保存，时段错误提示保留到草稿改对为止', async () => {
  const h = mountHarness(dynamicBackgroundHarness());
  const box = h.nodes['dynamic-background'];
  h.emit({ ...makeSnapshot(1, 'dark', enabled), dynamicBackgroundEnabled: true });
  h.nodes.end.value = enabled.startTime;
  h.nodes.end.dispatch('input');
  await h.nodes.end.dispatch('change');
  assert.equal(h.calls.length, 0, '非法时段不保存');
  assert.match(h.nodes.feedback.textContent, /不能相同/);
  assert.equal(h.nodes.feedback.hidden, false);

  box.checked = false;
  const loop = box.dispatch('change');
  assert.equal(h.nodes.feedback.hidden, false, '时段草稿还没改对，提示不能被背景开关清掉');
  assert.equal(h.nodes.feedback.textContent, '开始时间和结束时间不能相同');
  assert.equal(h.nodes.end.value, enabled.startTime, '草稿原样保留');
  h.dynamicPending[0].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', enabled), dynamicBackgroundEnabled: false });
  await loop;
  assert.deepEqual(h.dynamicCalls, [false]);
  assert.equal(h.nodes.feedback.hidden, false);
  assert.equal(h.nodes.end.value, enabled.startTime);

  // 改对之后提示消失并保存。
  h.nodes.end.value = '08:00';
  h.nodes.end.dispatch('input');
  const save = h.nodes.end.dispatch('change');
  assert.equal(h.nodes.feedback.hidden, true);
  h.pending[0].resolve({ status: 'ok', ...makeSnapshot(3, 'dark', { ...enabled, endTime: '08:00' }), dynamicBackgroundEnabled: false });
  await save;
  assert.deepEqual(h.calls, [{ ...enabled, endTime: '08:00' }]);
  h.view.destroy();
});

test('上一次保存失败的提示会被新的动态背景切换清掉（没有未改对的时段草稿时）', async () => {
  const h = mountHarness(dynamicBackgroundHarness());
  const box = h.nodes['dynamic-background'];
  h.emit({ ...makeSnapshot(1, 'dark', enabled), dynamicBackgroundEnabled: true });
  box.checked = false;
  const failed = box.dispatch('change');
  h.dynamicPending[0].resolve({ status: 'failed', message: '模拟数据库写入失败' });
  await failed;
  assert.equal(h.nodes.feedback.hidden, false);
  box.checked = false;
  const retry = box.dispatch('change');
  assert.equal(h.nodes.feedback.hidden, true);
  h.dynamicPending[1].resolve({ status: 'ok', ...makeSnapshot(2, 'dark', enabled), dynamicBackgroundEnabled: false });
  await retry;
  assert.equal(h.nodes.feedback.hidden, true);
  h.view.destroy();
});
