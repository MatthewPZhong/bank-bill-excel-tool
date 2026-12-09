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

test('任何底色下：正文 ≥ 4.5、次要文字与错误文字 ≥ 3、图标 ≥ 1.8；值里没有外部资源', () => {
  for (let r = 0; r <= 255; r += 15) {
    for (let g = 0; g <= 255; g += 15) {
      for (let b = 0; b <= 255; b += 15) {
        const color = `#${[r, g, b].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
        const { vars } = themeForColor(color);
        assert.ok(contrastRatio(vars['--text'], color) >= 4.5, `${color} 正文`);
        assert.ok(contrastRatio(vars['--text-soft'], color) >= 3, `${color} 次要文字`);
        assert.ok(contrastRatio(vars['--danger'], color) >= 3, `${color} 错误文字`);
        assert.ok(contrastRatio(vars['--icon'], color) >= 1.8, `${color} 图标`);
        assert.equal(Object.values(vars).some((value) => /url\s*\(/i.test(value)), false);
      }
    }
  }
});

test('变量名与浮窗页面写入时的白名单一致', () => {
  const source = fs.readFileSync(PAGE_SCRIPT, 'utf8');
  const block = /const THEME_VARIABLES = Object\.freeze\(\[([\s\S]*?)\]\)/.exec(source);
  assert.ok(block, 'assistant.js 应有 THEME_VARIABLES 白名单');
  const allowed = [...block[1].matchAll(/'(--[a-z-]+)'/g)].map((match) => match[1]).sort();
  assert.deepEqual(Object.keys(themeForColor('#123456').vars).sort(), allowed);
});
