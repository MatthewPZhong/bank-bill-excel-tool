'use strict';

// v3.2.27 AI助手浮窗配色（spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）：
//   用户选的底色 → 一组 CSS 变量。默认白色与 v3.2.26 逐项相同；任何底色下文字都看得清；
//   变量名与浮窗页面的白名单一致。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_COLOR, contrastRatio, normalizeColor, themeForColor } = require('../../../../src/main-process/ai-assistant/appearance');

const PAGE_SCRIPT = path.join(__dirname, '..', '..', '..', '..', 'src', 'assistant', 'assistant.js');
const PAGE_CSS = path.join(__dirname, '..', '..', '..', '..', 'src', 'assistant', 'assistant.css');

test('normalizeColor：只认 #rrggbb（大小写皆可，统一小写）；其他一律为空串', () => {
  assert.equal(normalizeColor('#1A2b3C'), '#1a2b3c');
  assert.equal(normalizeColor('  #FFFFFF '), '#ffffff');
  for (const value of ['', '   ', '#fff', '#12345', '#1234567', '#12345g', 'red', 'rgb(0,0,0)', 'url(x)', '123456', null, undefined, 0, {}, ['#ffffff']]) {
    assert.equal(normalizeColor(value), '', JSON.stringify(value));
  }
});

test('contrastRatio：黑白 21，同色 1；不认识的颜色按默认白色', () => {
  assert.equal(Math.round(contrastRatio('#000000', '#ffffff') * 100) / 100, 21);
  assert.equal(contrastRatio('#123456', '#123456'), 1);
  assert.equal(contrastRatio('bad', '#ffffff'), 1);
});

test('默认白色：与 v3.2.26 浮窗配色逐项相同；不认识的颜色按默认白色', () => {
  assert.equal(DEFAULT_COLOR, '#ffffff');
  const theme = themeForColor('#ffffff');
  assert.equal(theme.color, '#ffffff');
  assert.equal(theme.scheme, 'light');
  assert.deepEqual(theme.vars, {
    '--glass': 'linear-gradient(140deg, rgba(255, 255, 255, 0.96) 0%, rgba(255, 255, 255, 0.82) 55%, rgba(244, 247, 252, 0.88) 100%)',
    '--glass-border': 'rgba(255, 255, 255, 0.95)',
    '--glass-shadow': '0 3px 9px rgba(15, 23, 42, 0.2), 0 0 0 0.5px rgba(15, 23, 42, 0.08), '
      + 'inset 0 1px 0 rgba(255, 255, 255, 1), inset 0 -5px 10px rgba(148, 163, 184, 0.14)',
    '--text': '#1f2937',
    '--text-soft': '#6b7280',
    '--icon': '#a3a9b4',
    '--danger': '#c2410c',
    '--key-bg': 'rgba(255, 255, 255, 0.7)',
    '--key-border': 'rgba(148, 163, 184, 0.28)',
    '--key-highlight': 'rgba(255, 255, 255, 1)',
    '--code-bg': 'rgba(15, 23, 42, 0.06)',
    '--rule': 'rgba(15, 23, 42, 0.14)',
    '--scrollbar': 'rgba(148, 163, 184, 0.5)'
  });
  // 页面样式里的默认值就是这一组（没收到配色时也是同一个样子）
  const css = fs.readFileSync(PAGE_CSS, 'utf8');
  const root = css.slice(css.indexOf(':root {'), css.indexOf('}', css.indexOf(':root {')));
  for (const [name, value] of Object.entries(theme.vars)) {
    const declared = new RegExp(`${name}:\\s*([^;]+);`).exec(root);
    assert.ok(declared, `assistant.css 缺少 ${name}`);
    assert.equal(declared[1].replace(/\s+/g, ' ').trim(), value, name);
  }
  for (const value of ['', null, 'red', '#fff']) assert.deepEqual(themeForColor(value), theme, JSON.stringify(value));
  assert.ok(Object.isFrozen(theme) && Object.isFrozen(theme.vars));
});

test('深色底用浅色文字、浅色底用深色文字；饱和的中间色改用纯黑 / 纯白', () => {
  for (const color of ['#000000', '#1e293b', '#7f1d1d', '#14532d']) {
    const theme = themeForColor(color);
    assert.deepEqual([theme.scheme, theme.vars['--text']], ['dark', '#f3f4f6'], color);
  }
  for (const color of ['#fef3c7', '#e0f2fe', '#f5f5f5']) {
    assert.deepEqual([themeForColor(color).scheme, themeForColor(color).vars['--text']], ['light', '#1f2937'], color);
  }
  // 常规文字色在这种蓝色上对比度只有 3.6 左右，改用纯黑
  assert.equal(themeForColor('#3377ff').vars['--text'], '#000000');
});

// ---- 叠在桌面上实际看到的底色：按 WCAG 公式独立计算（不用被测模块的内部函数）----

function luminance(rgb) {
  const [r, g, b] = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (first, second) => {
  const [a, b] = [luminance(first), luminance(second)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
};
const hexToRgb = (hex) => [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));

const parseRgba = (value) => [...value.matchAll(/rgba\((\d+), (\d+), (\d+), ([\d.]+)\)/g)].map((match) => ({ rgb: match.slice(1, 4).map(Number), alpha: Number(match[4]) }));
const cover = (rgb, layer) => rgb.map((channel, index) => layer.rgb[index] * layer.alpha + channel * (1 - layer.alpha));

// --glass 的三个节点叠在纯黑、纯白桌面上的颜色（桌面最暗与最亮的两头）
function composites(glass) {
  const stops = parseRgba(glass);
  assert.equal(stops.length, 3, glass);
  return [[0, 0, 0], [255, 255, 255]].flatMap((desk) => stops.map((stop) => cover(desk, stop)));
}

// 代码、表头的底色：上面每一处再叠一层 --code-bg
function codeSurfaces(vars) {
  const [layer] = parseRgba(vars['--code-bg']);
  assert.ok(layer, vars['--code-bg']);
  return composites(vars['--glass']).map((backdrop) => cover(backdrop, layer));
}

test('任何底色、叠在任何桌面上：正文 ≥ 4.5（含代码、表头的底色上）、次要文字与错误文字 ≥ 3；图标与底色本身 ≥ 1.8；值里没有外部资源', () => {
  let boosted = 0;
  let reversed = 0;
  for (let r = 0; r <= 255; r += 15) {
    for (let g = 0; g <= 255; g += 15) {
      for (let b = 0; b <= 255; b += 15) {
        const color = `#${[r, g, b].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
        const { vars } = themeForColor(color);
        for (const backdrop of composites(vars['--glass'])) {
          assert.ok(contrast(hexToRgb(vars['--text']), backdrop) >= 4.5, `${color} 正文：${backdrop.map(Math.round)}`);
          assert.ok(contrast(hexToRgb(vars['--text-soft']), backdrop) >= 3, `${color} 次要文字`);
          assert.ok(contrast(hexToRgb(vars['--danger']), backdrop) >= 3, `${color} 错误文字`);
        }
        for (const surface of codeSurfaces(vars)) {
          assert.ok(contrast(hexToRgb(vars['--text']), surface) >= 4.5, `${color} 代码 / 表头上的正文：${surface.map(Math.round)}（${vars['--code-bg']}）`);
        }
        if (!['rgba(15, 23, 42, 0.06)', 'rgba(255, 255, 255, 0.1)'].includes(vars['--code-bg'])) reversed += 1;
        assert.ok(contrastRatio(vars['--icon'], color) >= 1.8, `${color} 图标`);
        assert.equal(Object.values(vars).some((value) => /url\s*\(/i.test(value)), false);
        if (!vars['--glass'].includes(', 0.82) 55%')) boosted += 1;
      }
    }
  }
  assert.ok(boosted > 0 && boosted < 18 ** 3 / 2, `只有少数中间色需要调得更不透明（${boosted} / ${18 ** 3}）`);
  assert.ok(reversed > 0 && reversed < 18 ** 3, `有的底色需要把代码底色反向叠（${reversed} / ${18 ** 3}）`);
});

test('中间色（如 #777777）：常规玻璃叠在黑色桌面上文字看不清，改用更不透明的玻璃', () => {
  const { vars } = themeForColor('#777777');
  const middle = /rgba\(119, 119, 119, ([\d.]+)\) 55%/.exec(vars['--glass']);
  assert.ok(middle && Number(middle[1]) > 0.82, vars['--glass']);
  for (const backdrop of composites(vars['--glass'])) assert.ok(contrast(hexToRgb(vars['--text']), backdrop) >= 4.5);
  // 改前的做法：按不透明的底色选黑字，叠在黑色桌面上 55% 处只有约 3.4:1
  assert.ok(contrast([0, 0, 0], [119 * 0.82, 119 * 0.82, 119 * 0.82]) < 3.5);
  // 代码底色照常朝正文颜色（压暗）叠的话，黑字在代码上低于 4.5；改为反向（提亮）叠，代码框照样看得出来
  assert.equal(vars['--code-bg'], 'rgba(255, 255, 255, 0.06)');
  const darkened = composites(vars['--glass']).slice(0, 3).map((backdrop) => cover(backdrop, { rgb: [15, 23, 42], alpha: 0.06 }));
  assert.ok(darkened.some((surface) => contrast(hexToRgb(vars['--text']), surface) < 4.5));
  for (const surface of codeSurfaces(vars)) assert.ok(contrast(hexToRgb(vars['--text']), surface) >= 4.5);
});

test('变量名与浮窗页面写入时的白名单一致', () => {
  const source = fs.readFileSync(PAGE_SCRIPT, 'utf8');
  const block = /const THEME_VARIABLES = Object\.freeze\(\[([\s\S]*?)\]\)/.exec(source);
  assert.ok(block, 'assistant.js 应有 THEME_VARIABLES 白名单');
  const allowed = [...block[1].matchAll(/'(--[a-z-]+)'/g)].map((match) => match[1]).sort();
  assert.deepEqual(Object.keys(themeForColor('#123456').vars).sort(), allowed);
});
