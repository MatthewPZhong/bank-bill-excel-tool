'use strict';

const { BrowserWindow } = require('electron');

// 版式驱动自检：显示出来的测试窗口不受系统光标影响（knowledge/backlog.md B264）。
module.exports = async ({ js, reset, assert, test, layout }) => {
  await test('版式窗口只响应驱动发出的鼠标：不经驱动的移动与点击不进页面，layout.hover / layout.click 照常生效', async () => {
    await reset('<div id="modalRoot"></div><button type="button" class="primary-btn" id="target">确认</button>', { layout: { zoom: 1 } });
    await js(`window.__clicks = 0; document.getElementById('target').addEventListener('click', () => { window.__clicks += 1; }); void 0;`);
    const state = () => js(`(() => { const target = document.getElementById('target'); return { hovered: target.matches(':hover'), clicks: window.__clicks }; })()`);
    const position = await js(`(() => { const rect = document.getElementById('target').getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }; })()`);
    // 与系统光标走同一入口，但不是驱动发出的
    const { webContents } = BrowserWindow.getAllWindows()[0];
    webContents.sendInputEvent({ type: 'mouseMove', ...position });
    webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...position });
    webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...position });
    await layout.settle();
    assert.deepEqual(await state(), { hovered: false, clicks: 0 });
    await layout.hover('#target');
    assert.deepEqual(await state(), { hovered: true, clicks: 0 });
    await layout.click('#target');
    assert.deepEqual(await state(), { hovered: true, clicks: 1 });
  });
};
