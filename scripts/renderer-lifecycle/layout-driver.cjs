'use strict';

// 隔离生命周期测试的可选真实样式／输入能力，不加载应用 Main 或业务数据。
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { screen } = require('electron');

module.exports = function createLayoutDriver({ root, temporary, getWindow }) {
  const js = source => getWindow().webContents.executeJavaScript(source, true);
  // 版式用例会真正显示窗口：系统光标恰好在窗口内时，真实的移动、悬停与离开会混进用例（按钮变成悬停色、Tips 提前弹出或收起）。
  //   在主进程入口拦下它们，只放行本驱动发出的鼠标事件。不用 setIgnoreMouseEvents：macOS 上悬停与移动仍会送到页面。
  let sendingMouse = false;
  const isolateMouse = win => win.webContents.on('before-mouse-event', event => { if (!sendingMouse) event.preventDefault(); });
  const sendMouse = event => {
    sendingMouse = true;
    try { getWindow().webContents.sendInputEvent(event); } finally { sendingMouse = false; }
  };
  const settle = () => js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const prepare = async (html, options) => {
    const win = getWindow();
    const productionMinimum = options.productionMinimum !== false;
    win.setMinimumSize(productionMinimum ? 1080 : 0, productionMinimum ? 760 : 0);
    win.setSize(options.width || 1080, options.height || 760);
    const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    const styles = [...index.matchAll(/<link\b[^>]*href="([^"]+\.css)"[^>]*>/g)].map(match => match[1]);
    if (styles.length < 5) throw new Error('未读取到 index.html 的完整生产样式顺序');
    const links = styles.map(file => `<link rel="stylesheet" href="${pathToFileURL(path.resolve(root, file)).href}">`).join('\n');
    const page = path.join(temporary, 'layout-fixture.html');
    fs.writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8">${links}</head><body>${html}</body></html>`);
    await win.loadFile(page);
    win.webContents.setZoomFactor(options.zoom || 1);
    await js(`document.documentElement.dataset.theme = ${JSON.stringify(options.theme || 'light')}; document.fonts.ready.then(() => void 0)`);
    const loaded = await js('[...document.querySelectorAll("link[rel=stylesheet]")].map(link => ({ href: link.href, loaded: !!link.sheet, rules: link.sheet?.cssRules.length || 0 }))');
    if (loaded.some(link => !link.loaded || !link.rules)) throw new Error(`生产样式加载失败：${JSON.stringify(loaded)}`);
    win.show();
    win.focus();
    win.webContents.focus();
    await settle();
  };
  const point = async selector => {
    const win = getWindow();
    const result = await js(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) throw new Error('输入目标不存在');
      const rect = element.getBoundingClientRect();
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      return { x, y, hit: element.contains(document.elementFromPoint(x, y)) };
    })()`);
    if (!result.hit) throw new Error(`输入目标被遮挡：${selector}`);
    const zoom = win.webContents.getZoomFactor();
    return { x: Math.round(result.x * zoom), y: Math.round(result.y * zoom) };
  };
  const click = async selector => {
    const win = getWindow();
    win.focus();
    win.webContents.focus();
    const position = await point(selector);
    sendMouse({ type: 'mouseMove', ...position });
    sendMouse({ type: 'mouseDown', button: 'left', clickCount: 1, ...position });
    sendMouse({ type: 'mouseUp', button: 'left', clickCount: 1, ...position });
    await settle();
  };
  const key = async (keyCode, modifiers = []) => {
    const win = getWindow();
    const contents = win.webContents;
    win.focus();
    contents.focus();
    contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    // 可打印空格需要 char 事件，才能触发 keypress 及浏览器的原生滚动。
    const character = keyCode === 'Enter' ? '\r' : keyCode === 'Space' ? ' ' : null;
    if (character !== null) contents.sendInputEvent({ type: 'char', keyCode: character, modifiers });
    contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await settle();
  };
  const wheel = async (selector, deltaY = -450) => {
    const position = await point(selector);
    sendMouse({ type: 'mouseMove', ...position });
    sendMouse({ type: 'mouseWheel', ...position, deltaX: 0, deltaY });
    await settle();
  };
  // 真实鼠标悬停：把指针移到目标中心（v3.2.28 浮动 Tips）
  const hover = async selector => {
    sendMouse({ type: 'mouseMove', ...(await point(selector)) });
    await settle();
  };
  const resize = async (width, height, zoom = 1) => {
    getWindow().setSize(width, height);
    getWindow().webContents.setZoomFactor(zoom);
    await settle();
  };
  // 换成 Windows 生产字体（Courier New + 打包的思源黑体，见 src/styles-gemini-extra.css 末尾）：比 macOS 默认字体宽，固定宽度的控件要按它留位置
  const useWindowsFont = async () => { await js(`document.body.dataset.platform = 'win32'; void 0;`); await settle(); };
  // 下拉框里放不下的选项；ignore 为允许以省略号截断的选项（由数据决定的长名称）
  const unfitOptions = async (selector, ignore = []) => js(`(() => {
    const pen = document.createElement('canvas').getContext('2d'), ignore = ${JSON.stringify(ignore)}, unfit = [];
    for (const select of document.querySelectorAll(${JSON.stringify(selector)})) {
      if (!select.getClientRects().length) continue;
      const style = getComputedStyle(select), room = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      pen.font = style.fontWeight + ' ' + style.fontSize + ' ' + style.fontFamily;
      for (const option of select.options) {
        const need = pen.measureText(option.text.trim()).width;
        if (need > room + 1 && !ignore.includes(option.text.trim())) unfit.push(\`\${select.dataset.role || select.dataset.field || select.dataset.multiField || select.className}：「\${option.text.trim()}」需要 \${Math.ceil(need)}，可用 \${Math.floor(room)}\`);
      }
    }
    return unfit;
  })()`);
  // 文字（以「国」为准，字形上下撑满、各控件可比）与控件中线的上下差，单位 CSS 像素，正数偏下。
  //   量的是截图里实际画出来的像素：字体的上下边距不一致时，元素的几何位置是居中的，看上去仍会偏。会改掉控件里的文字，量完不还原。
  //   selector 选控件本身；勾选框旁的文字给 { selector, against }，against 为同一父元素里用来对齐的控件。
  const inkOffsets = async (targets) => {
    const win = getWindow();
    const boxes = await js(`(() => {
      const boxes = [];
      for (const target of ${JSON.stringify(targets)}) {
        const { selector, against } = typeof target === 'string' ? { selector: target } : target;
        for (const element of document.querySelectorAll(selector)) {
          if (!element.getClientRects().length) continue;
          const name = selector + '「' + (element.tagName === 'SELECT' ? element.options[element.selectedIndex]?.text || '' : element.value || element.textContent).trim().slice(0, 12) + '」';
          if (element.tagName === 'SELECT') { if (!element.options.length) continue; element.options[element.selectedIndex < 0 ? 0 : element.selectedIndex].text = '国国'; }
          else if (element.tagName === 'INPUT') { element.type = 'text'; element.value = '国国'; }
          else element.textContent = '国国';
          boxes.push({ element, name, against: against ? element.parentElement.querySelector(against) : element });
        }
      }
      document.activeElement?.blur();
      window.__inkBoxes = boxes;
      return boxes.length;
    })()`);
    if (!boxes) throw new Error('没有要量的控件');
    await settle();
    const results = [];
    for (let index = 0; index < boxes; index += 1) {
      const box = await js(`(() => {
        const { element, against, name } = window.__inkBoxes[index_];
        element.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = element.getBoundingClientRect(), base = against.getBoundingClientRect(), style = getComputedStyle(element);
        const px = (value) => parseFloat(value) || 0;
        const left = rect.left + px(style.borderLeftWidth) + px(style.paddingLeft), right = rect.right - px(style.borderRightWidth) - px(style.paddingRight);
        // 上下各让出边线；没有边线的文字按钮、标签往外多看几个像素，字偏出去也量得到。
        const edge = px(style.borderTopWidth) ? px(style.borderTopWidth) + 1 : -4;
        return { name, center: base.top + base.height / 2, fontSize: px(style.fontSize),
          x: Math.ceil(left), y: Math.floor(rect.top + edge), width: Math.floor(right - left), height: Math.ceil(rect.height - edge * 2) };
      })()`.replace('index_', String(index)));
      await settle();
      // 慢机器上滚动后的画面可能晚几帧才合成，截到的是滚动前的旧画面：量不到文字，或量成别处的内容（v3.2.36 main 的 Windows CI）。
      //   隔一小段时间再截，连续两次量得一样才算数；真的偏了每次都一样，照样报出来。
      const measure = async () => {
        const zoom = win.webContents.getZoomFactor();
        const image = await win.webContents.capturePage({ x: Math.round(box.x * zoom), y: Math.round(box.y * zoom), width: Math.round(box.width * zoom), height: Math.round(box.height * zoom) });
        const { width, height } = image.getSize();
        const scale = image.toBitmap().length / 4 / width / height;
        const factor = Math.sqrt(scale);
        const bitmap = image.toBitmap();
        const columns = Math.round(width * factor), rows = Math.round(height * factor);
        // 每行“有墨”的程度：与该行最左一个像素（底色）差得最多的点。
        const ink = Array.from({ length: rows }, (_, y) => {
          let most = 0;
          for (let x = 0; x < columns; x += 1) {
            let difference = 0;
            for (let channel = 0; channel < 3; channel += 1) difference += Math.abs(bitmap[(y * columns + x) * 4 + channel] - bitmap[channel]);
            if (difference > most) most = difference;
          }
          return most;
        });
        const peak = Math.max(...ink);
        const inked = ink.map((value, y) => [value, y]).filter(([value]) => value > peak * 0.35).map(([, y]) => y);
        if (peak < 60 || !inked.length) return null;
        const perPixel = rows / (box.height * zoom);
        return Math.round(((inked[0] + inked.at(-1) + 1) / 2 / perPixel / zoom + box.y - box.center) * 100) / 100;
      };
      let offset = await measure();
      for (let attempt = 0, steady = false; !steady && attempt < 20; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 60));
        await settle();
        const again = await measure();
        steady = again !== null && again === offset;
        offset = again;
      }
      if (offset === null) throw new Error(`没有量到文字：${box.name}`);
      results.push({ name: box.name, fontSize: box.fontSize, offset });
    }
    return results;
  };
  const inspect = async () => {
    const win = getWindow();
    return { platform: process.platform, versions: { electron: process.versions.electron, chrome: process.versions.chrome },
      displayScaleFactor: screen.getDisplayMatching(win.getBounds()).scaleFactor,
      minimumSize: win.getMinimumSize(), frame: false, windowBounds: win.getBounds(), contentBounds: win.getContentBounds(),
      zoom: win.webContents.getZoomFactor(),
      page: await js('({ width: innerWidth, height: innerHeight, devicePixelRatio, theme: document.documentElement.dataset.theme })') };
  };
  const evidence = async (name, details) => {
    const directory = process.env.RENDERER_LIFECYCLE_EVIDENCE_DIR;
    if (!directory) return;
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error('证据名称非法');
    fs.mkdirSync(directory, { recursive: true });
    const screenshot = await getWindow().webContents.capturePage();
    fs.writeFileSync(path.join(directory, `${name}.png`), screenshot.toPNG());
    fs.writeFileSync(path.join(directory, `${name}.json`), JSON.stringify({ environment: await inspect(), screenshotPixels: screenshot.getSize(), ...details }, null, 2) + '\n');
  };
  return { prepare, isolateMouse, click, key, wheel, hover, resize, useWindowsFont, unfitOptions, inkOffsets, inspect, evidence, settle };
};
