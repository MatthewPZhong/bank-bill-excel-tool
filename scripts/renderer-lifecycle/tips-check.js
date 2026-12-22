'use strict';

// Tips 悬停说明的公共核对：真实鼠标悬停、生产样式，供各模块夹具共用（须先以 layout 模式排版）。
//   root：指向弹窗遮罩层（或其中一块区域）的页面内表达式；浮动气泡须挂在该区域所属的 .modal-overlay 上。
module.exports = function createTipsCheck({ js, assert, layout }) {
  async function waitFor(expression, message) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (await js(expression)) return;
      await js('new Promise(resolve => setTimeout(resolve, 10))');
    }
    assert.fail(`${message}：${JSON.stringify(await js('window.__testErrors'))}`);
  }

  // 标签、表头旁的 Tips（浮动气泡）：须与 expected（[标签文字, 说明]）完全一致，逐个悬停核对。
  async function checkLabelTips(root, expected, { evidence = '' } = {}) {
    await layout.settle();
    const found = await js(`[...(${root}).querySelectorAll('.title-tips[data-floating-tips]')].filter(tips => tips.getClientRects().length).map((tips, index) => {
      const mark = tips.querySelector('.title-tips-mark'); mark.id = 'tips-mark-' + index; mark.scrollIntoView({ block: 'nearest' });
      const range = document.createRange(); range.selectNodeContents(tips.parentElement); range.setEndBefore(tips);
      const text = [...range.getClientRects()].filter(rect => rect.width > 1).pop(), box = mark.getBoundingClientRect();
      const style = getComputedStyle(mark);
      return { label: tips.previousSibling.textContent.trim(), text: tips.dataset.floatingTips, mark: mark.textContent, transform: style.textTransform,
        besideText: box.left >= text.right && box.left - text.right <= 8, upper: (box.top + box.bottom) / 2 < (text.top + text.bottom) / 2 && box.bottom > text.top,
        clearOfNext: !tips.parentElement.nextElementSibling || tips.parentElement.nextElementSibling.getBoundingClientRect().left >= box.right
          || tips.parentElement.nextElementSibling.getBoundingClientRect().top >= box.bottom };
    })`);
    assert.deepEqual(found, expected.map(([label, text]) => ({ label, text, mark: 'Tips', transform: 'none', besideText: true, upper: true, clearOfNext: true })));
    for (const [index, [label, text]] of expected.entries()) {
      // 先移开指针：滚动会把图案送到静止的指针下，随后的滚动事件又把说明收起
      await layout.hover('.modal-overlay:last-child .dialog-header');
      await js(`document.getElementById('tips-mark-${index}').scrollIntoView({ block: 'nearest' }); void 0;`);
      await layout.settle();
      await layout.hover(`#tips-mark-${index}`);
      await waitFor(`document.querySelector('.title-tips-floating')?.textContent === ${JSON.stringify(text)}`, `${label}：说明没有出现`);
      assert.deepEqual(await js(`(() => { const all = [...document.querySelectorAll('.title-tips-floating')], rect = all[0].getBoundingClientRect(), style = getComputedStyle(all[0]);
        const lines = Math.round((rect.height - 22) / parseFloat(style.lineHeight));
        return { count: all.length, onOverlay: all[0].parentElement === (${root}).closest('.modal-overlay'), visible: style.opacity === '1' && style.visibility === 'visible',
          inViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight, keepsLineBreaks: lines >= ${text.split('\n').length} }; })()`),
      { count: 1, onOverlay: true, visible: true, inViewport: true, keepsLineBreaks: true }, label);
      if (evidence && index === expected.length - 1) await layout.evidence(evidence, { found });
    }
    await layout.hover('.modal-overlay:last-child .dialog-header');
    await waitFor(`document.querySelectorAll('.title-tips-floating').length === 0`, '移开后说明没有收起');
    assert.deepEqual(await js('window.__testErrors'), []);
  }

  // 标题旁的 Tips（原位气泡）
  async function checkTitleTips(root, title, text, { evidence = '' } = {}) {
    await layout.hover('.modal-overlay:last-child .dialog-actions');
    assert.deepEqual(await js(`(() => { const element = (${root}).querySelector('.dialog-title'), tips = element.querySelector('.title-tips');
      return { title: element.firstChild.textContent.trim(), text: tips?.querySelector('.title-tips-bubble')?.textContent, opacity: getComputedStyle(tips.querySelector('.title-tips-bubble')).opacity }; })()`),
    { title, text, opacity: '0' });
    await layout.hover('.modal-overlay:last-child .dialog-title .title-tips-mark');
    const shown = `(() => { return getComputedStyle((${root}).querySelector('.dialog-title .title-tips-bubble')).opacity === '1'; })()`;
    await waitFor(shown, `${title}：说明没有出现`);
    assert.equal(await js(`(() => { const rect = (${root}).querySelector('.dialog-title .title-tips-bubble').getBoundingClientRect();
      return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight; })()`), true, `${title}：说明超出窗口`);
    // 原位气泡会被 overflow 不可见的弹窗卡片裁掉，须整个落在卡片里。
    assert.deepEqual(await js(`(() => { const rect = (${root}).querySelector('.dialog-title .title-tips-bubble').getBoundingClientRect();
      const card = (${root}).querySelector('.dialog-title').closest('.modal-card');
      if (!card || getComputedStyle(card).overflow === 'visible') return [];
      const box = card.getBoundingClientRect();
      return [['左', box.left - rect.left], ['右', rect.right - box.right], ['下', rect.bottom - box.bottom]].filter(([, over]) => over > 0.5).map(([side, over]) => side + '侧被裁 ' + Math.round(over) + 'px'); })()`), [], `${title}：说明被卡片裁切`);
    if (evidence) await layout.evidence(evidence, { title, text });
    await layout.hover('.modal-overlay:last-child .dialog-actions');
    await waitFor(`!${shown}`, '移开后说明没有收起');
    assert.deepEqual(await js('window.__testErrors'), []);
  }

  return { waitFor, checkLabelTips, checkTitleTips };
};
