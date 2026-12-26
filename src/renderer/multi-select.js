(function initRendererMultiSelect(global) {
  'use strict';

  // 多选下拉（v3.2.37，各弹窗共用）：收起时外形同单选下拉框，点开是一列勾选框，上方有【全选】【清空】。
  // 只处理展示与选择：不读 desktopApi，不持有业务状态。样式见 styles-gemini-extra.css 的 .multi-select。
  // 选项列挂在弹窗遮罩层上（position: fixed）：放在原位会被可滚动的正文裁掉。
  const MARGIN = 12;
  const GAP = 4;

  // host：放按钮的元素；overlay：所在弹窗的遮罩层；scroller：按钮所在的滚动容器，滚动时收起。
  // label：给读屏用的名称；panelClass：选项列另加的类名（按模块选取的字体规则等）。
  // 打开时按 Esc、点别处、按 Tab、滚动、窗口变化都只收起选项，不关弹窗。弹窗关闭时由调用方执行返回的 close。
  function createMultiSelect({ host, overlay, scroller = null, label, options, selected = [], placeholder = '请选择', panelClass = '', onChange = () => {} }) {
    const { document } = global;
    const chosen = new Set(selected);
    const values = () => options.filter((option) => chosen.has(option));
    let panel = null;

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'multi-select';
    trigger.setAttribute('aria-haspopup', 'true');
    trigger.setAttribute('aria-expanded', 'false');
    host.appendChild(trigger);

    function drawTrigger() {
      const picked = values();
      const names = picked.join('、');
      trigger.textContent = picked.length > 1 ? `已选 ${picked.length} 项：${names}` : names || placeholder;
      trigger.title = names;
      trigger.setAttribute('aria-label', `${label}：${names || placeholder}`);
      trigger.classList.toggle('is-empty', !picked.length);
    }

    function place() {
      const rect = trigger.getBoundingClientRect();
      panel.style.minWidth = `${rect.width}px`;
      const below = global.innerHeight - MARGIN - rect.bottom - GAP;
      const above = rect.top - GAP - MARGIN;
      // 下方放不下、上方又更宽裕时放到上方；都不够就在框内滚动。
      const upward = panel.offsetHeight > below && above > below;
      const room = Math.max(0, upward ? above : below);
      if (panel.offsetHeight > room) panel.style.maxHeight = `${room}px`;
      panel.style.left = `${Math.max(MARGIN, Math.min(rect.left, global.innerWidth - MARGIN - panel.offsetWidth))}px`;
      panel.style.top = `${upward ? rect.top - GAP - panel.offsetHeight : rect.bottom + GAP}px`;
    }

    // 弹窗宿主在 document 上先处理 Esc（关弹窗）与 Tab（移焦点）：在更外层的 window 上先拦。
    function onKeydown(event) {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (event.key === 'Tab') {
        // 焦点先回到按钮，再由弹窗宿主照常移到前后的控件。
        close();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const items = [...panel.querySelectorAll('button, input')];
        const step = event.key === 'ArrowDown' ? 1 : -1;
        const index = items.indexOf(document.activeElement);
        event.preventDefault();
        items[(index + step + items.length) % items.length].focus();
      }
    }
    // 点在别处收起；点的是遮罩时，紧接着的 click 不再当作“点遮罩关弹窗”。
    const swallowBackdropClick = (event) => { if (event.target === overlay) event.stopImmediatePropagation(); };
    function onPointerDown(event) {
      if (panel.contains(event.target) || trigger.contains(event.target)) return;
      close({ refocus: false });
      if (event.target === overlay) overlay.addEventListener('click', swallowBackdropClick, { capture: true, once: true });
    }
    const onViewportChange = () => close();

    function close({ refocus = true } = {}) {
      if (!panel) return;
      global.removeEventListener('keydown', onKeydown, true);
      global.removeEventListener('resize', onViewportChange);
      document.removeEventListener('pointerdown', onPointerDown, true);
      if (scroller) scroller.removeEventListener('scroll', onViewportChange);
      panel.remove();
      panel = null;
      trigger.setAttribute('aria-expanded', 'false');
      if (refocus && trigger.isConnected) trigger.focus({ preventScroll: true });
    }

    function open() {
      if (panel || trigger.disabled) return;
      panel = document.createElement('div');
      panel.className = `multi-select-panel ${panelClass}`.trim();
      panel.setAttribute('role', 'group');
      panel.setAttribute('aria-label', label);
      const actions = document.createElement('div');
      actions.className = 'multi-select-actions';
      const boxes = options.map((option) => {
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = option;
        box.checked = chosen.has(option);
        return box;
      });
      const changed = () => { drawTrigger(); onChange(values()); };
      for (const [text, checked] of [['全选', true], ['清空', false]]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'text-action';
        button.textContent = text;
        button.addEventListener('click', () => {
          for (const box of boxes) { box.checked = checked; if (checked) chosen.add(box.value); else chosen.delete(box.value); }
          changed();
        });
        actions.appendChild(button);
      }
      panel.append(actions, ...boxes.map((box) => {
        const row = document.createElement('label');
        row.className = 'multi-select-option';
        const text = document.createElement('span');
        text.textContent = box.value;
        row.append(box, text);
        box.addEventListener('change', () => { if (box.checked) chosen.add(box.value); else chosen.delete(box.value); changed(); });
        return row;
      }));
      overlay.appendChild(panel);
      place();
      trigger.setAttribute('aria-expanded', 'true');
      global.addEventListener('keydown', onKeydown, true);
      global.addEventListener('resize', onViewportChange);
      document.addEventListener('pointerdown', onPointerDown, true);
      if (scroller) scroller.addEventListener('scroll', onViewportChange, { passive: true });
      if (boxes.length) boxes[0].focus({ preventScroll: true });
    }

    trigger.addEventListener('click', () => { if (panel) close(); else open(); });
    trigger.addEventListener('keydown', (event) => {
      if (panel || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      event.preventDefault();
      open();
    });
    drawTrigger();

    return Object.freeze({
      element: trigger,
      values,
      open,
      close: () => close({ refocus: false }),
      setDisabled(disabled) { close({ refocus: false }); trigger.disabled = disabled; }
    });
  }

  global.__multiSelect = Object.freeze({ createMultiSelect });
})(window);
