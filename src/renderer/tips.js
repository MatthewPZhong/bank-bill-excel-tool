(function initRendererTips(global) {
  'use strict';

  // 标题、标签、表头旁的「Tips」悬停说明（v3.2.34 从 dialogs/configuration.js 抽出，各弹窗与模块共用）。
  // 只处理展示：不读 desktopApi，不持有业务状态。样式见 styles-gemini-extra.css 的 .title-tips。

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // 放在 .dialog-title 内时，图案按标题字号取 1em 宽、0.5em 高。
  // inline：用于正文标签（如「候补字段取值」）右侧，图案按正文字号放大。
  // floating：用于可滚动区域里的标签：只输出图案，说明放在 data-floating-tips，
  //   悬停时由 bindFloatingTips 挂到弹窗遮罩层上显示（原位气泡会被滚动容器裁掉，并撑大滚动区域）。
  function titleTipsHtml(text, { hidden = false, inline = false, floating = false } = {}) {
    return `<span class="title-tips${inline ? ' title-tips-inline' : ''}"${hidden ? ' hidden' : ''}`
      + `${floating ? ` data-floating-tips="${escapeHtml(text)}"` : ''}>`
      + '<svg class="title-tips-mark" viewBox="0 0 40 20" aria-hidden="true" focusable="false">'
      + '<text x="20" y="15.5" text-anchor="middle" textLength="36" lengthAdjust="spacingAndGlyphs">Tips</text></svg>'
      + `${floating ? '' : `<span class="title-tips-bubble" role="tooltip">${escapeHtml(text)}</span>`}</span>`;
  }

  // 正文标签、表头右侧的图案（浮动说明）；所在弹窗须调用一次 bindFloatingTips。
  function labelTipsHtml(text) {
    return titleTipsHtml(text, { inline: true, floating: true });
  }

  // 悬停 root 内带 data-floating-tips 的图案时，把说明挂到 overlay 上（position: fixed），
  //   放在图案下方，下方放不下就放到上方，左右不出视口。离开图案、按下鼠标、滚轮、滚动、按键、窗口变化时收起
  //   （子窗口打开后父层不再收到 mouseleave，靠按下鼠标 / 按键收起）。点标签里的图案不勾选，也就不会打开子窗口。
  // document / window 上的监听只在说明显示期间存在；弹窗关闭时由调用方执行返回的 hide。
  function bindFloatingTips({ overlay, root, scroller = null }) {
    const MARGIN = 12;
    const GAP = 8;
    const { document } = global;
    let active = null;
    let bubble = null;
    function hide() {
      if (!bubble) return;
      document.removeEventListener('keydown', hide, true);
      global.removeEventListener('resize', hide);
      bubble.remove();
      active = null;
      bubble = null;
    }
    function show(tips) {
      hide();
      active = tips;
      bubble = document.createElement('div');
      bubble.className = 'title-tips-bubble title-tips-floating';
      bubble.setAttribute('role', 'tooltip');
      bubble.textContent = tips.dataset.floatingTips || '';
      bubble.style.visibility = 'hidden';
      overlay.appendChild(bubble);
      document.addEventListener('keydown', hide, true);
      global.addEventListener('resize', hide);
      const markRect = (tips.querySelector('.title-tips-mark') || tips).getBoundingClientRect();
      const width = bubble.offsetWidth;
      const height = bubble.offsetHeight;
      const left = Math.min(Math.max(MARGIN, markRect.left), Math.max(MARGIN, global.innerWidth - width - MARGIN));
      const below = markRect.bottom + GAP;
      const top = below + height > global.innerHeight - MARGIN
        ? Math.max(MARGIN, markRect.top - GAP - height)
        : below;
      bubble.style.left = `${left}px`;
      bubble.style.top = `${top}px`;
      bubble.style.visibility = '';
    }
    root.addEventListener('mouseover', (event) => {
      const tips = event.target.closest?.('.title-tips[data-floating-tips]');
      if (tips && tips !== active && root.contains(tips)) show(tips);
    });
    root.addEventListener('mouseout', (event) => {
      if (!active || !active.contains(event.target)) return;
      if (event.relatedTarget && active.contains(event.relatedTarget)) return;
      hide();
    });
    root.addEventListener('click', (event) => {
      if (event.target.closest?.('label .title-tips')) event.preventDefault();
    });
    overlay.addEventListener('pointerdown', hide, true);
    overlay.addEventListener('wheel', hide, { capture: true, passive: true });
    if (scroller) scroller.addEventListener('scroll', hide, { passive: true });
    return { hide };
  }

  global.__rendererTips = Object.freeze({ titleTipsHtml, labelTipsHtml, bindFloatingTips });
})(window);
