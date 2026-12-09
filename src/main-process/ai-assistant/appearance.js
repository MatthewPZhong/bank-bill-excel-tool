'use strict';

// AI助手浮窗的配色（v3.2.27，spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）。纯函数。
//   用户用调色盘选的是浮窗底色（圆点、胶囊、对话框共用）；玻璃质感、文字与图标颜色都由底色推出：
//   - 底色偏浅用深色文字、偏深用浅色文字（按 WCAG 对比度二选一，正文至少 4.5:1；
//     饱和的中间色用常规文字色达不到时改用纯黑 / 纯白）；
//   - 次要文字、图标、错误文字与底色对比不足时向正文颜色收拢到够用为止，保证看得清；
//   - 默认白色时与 v3.2.26 的配色逐项相同。
//   结果是一组 CSS 变量，由浮窗页面按白名单写入。

const DEFAULT_COLOR = '#ffffff';
const COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

const PALETTES = Object.freeze({
  light: Object.freeze({
    text: '#1f2937',
    soft: '#6b7280',
    icon: '#a3a9b4',
    danger: '#c2410c',
    glassBorder: 'rgba(255, 255, 255, 0.95)',
    glassShadow: '0 3px 9px rgba(15, 23, 42, 0.2), 0 0 0 0.5px rgba(15, 23, 42, 0.08), '
      + 'inset 0 1px 0 rgba(255, 255, 255, 1), inset 0 -5px 10px rgba(148, 163, 184, 0.14)',
    keyBg: 'rgba(255, 255, 255, 0.7)',
    keyBorder: 'rgba(148, 163, 184, 0.28)',
    keyHighlight: 'rgba(255, 255, 255, 1)',
    codeBg: 'rgba(15, 23, 42, 0.06)',
    rule: 'rgba(15, 23, 42, 0.14)',
    scrollbar: 'rgba(148, 163, 184, 0.5)'
  }),
  dark: Object.freeze({
    text: '#f3f4f6',
    soft: '#c4c9d1',
    icon: '#aeb4be',
    danger: '#fdba74',
    glassBorder: 'rgba(255, 255, 255, 0.16)',
    glassShadow: '0 3px 9px rgba(0, 0, 0, 0.35), 0 0 0 0.5px rgba(0, 0, 0, 0.3), '
      + 'inset 0 1px 0 rgba(255, 255, 255, 0.14), inset 0 -5px 10px rgba(0, 0, 0, 0.18)',
    keyBg: 'rgba(255, 255, 255, 0.1)',
    keyBorder: 'rgba(255, 255, 255, 0.22)',
    keyHighlight: 'rgba(255, 255, 255, 0.12)',
    codeBg: 'rgba(255, 255, 255, 0.1)',
    rule: 'rgba(255, 255, 255, 0.2)',
    scrollbar: 'rgba(255, 255, 255, 0.28)'
  })
});

// 正文、次要文字、图标、错误文字与底色的最低对比度；次要文字与图标不足时从这个比例起向正文颜色收拢
const MIN_TEXT_CONTRAST = 4.5;
const MIN_CONTRAST = Object.freeze({ soft: 3, icon: 1.8, danger: 3 });
const FALLBACK_MIX = Object.freeze({ soft: 0.25, icon: 0.4 });
const MIX_STEPS = 20;

// '#RRGGBB'（大小写皆可，可带首尾空白）→ '#rrggbb'；不是字符串或不是这种写法一律为空串。
function normalizeColor(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return COLOR_PATTERN.test(text) ? text.toLowerCase() : '';
}

function toRgb(hex) {
  return [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
}

function toHex(rgb) {
  return `#${rgb.map((channel) => Math.round(Math.min(255, Math.max(0, channel))).toString(16).padStart(2, '0')).join('')}`;
}

function relativeLuminance(rgb) {
  const [r, g, b] = rgb.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(first, second) {
  const a = relativeLuminance(first);
  const b = relativeLuminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

// 两个 #rrggbb 颜色的 WCAG 对比度（1–21）。
function contrastRatio(first, second) {
  return ratio(toRgb(normalizeColor(first) || DEFAULT_COLOR), toRgb(normalizeColor(second) || DEFAULT_COLOR));
}

// from 向 to 走 ratio（0–1）
function mix(from, to, ratio) {
  return from.map((channel, index) => channel + (to[index] - channel) * ratio);
}

function rgba(rgb, alpha) {
  return `rgba(${rgb.map((channel) => Math.round(channel)).join(', ')}, ${alpha})`;
}

// 深浅二选一：常规文字色够清楚就用对比度高的那个；都不够（饱和的中间色）时改用纯黑 / 纯白
function pickText(base) {
  const onLight = ratio(base, toRgb(PALETTES.light.text));
  const onDark = ratio(base, toRgb(PALETTES.dark.text));
  if (Math.max(onLight, onDark) >= MIN_TEXT_CONTRAST) {
    return onLight >= onDark ? { scheme: 'light', text: PALETTES.light.text } : { scheme: 'dark', text: PALETTES.dark.text };
  }
  return ratio(base, [0, 0, 0]) >= ratio(base, [255, 255, 255])
    ? { scheme: 'light', text: '#000000' }
    : { scheme: 'dark', text: '#ffffff' };
}

// 配色里的颜色够清楚就照用；否则从 startRatio 起逐步向正文颜色收拢，取第一个够清楚的（最后就是正文颜色本身）
function readable(candidate, text, base, minimum, startRatio) {
  if (ratio(toRgb(candidate), base) >= minimum) return candidate;
  for (let step = Math.round(startRatio * MIX_STEPS); step > 0; step -= 1) {
    const mixed = toHex(mix(text, base, step / MIX_STEPS));
    if (ratio(toRgb(mixed), base) >= minimum) return mixed;
  }
  return toHex(text);
}

// 底色 → { color, scheme, vars }。不认识的颜色按默认白色。
function themeForColor(value) {
  const color = normalizeColor(value) || DEFAULT_COLOR;
  const base = toRgb(color);
  const picked = pickText(base);
  const scheme = picked.scheme;
  const palette = PALETTES[scheme];
  const text = toRgb(picked.text);
  const soft = readable(palette.soft, text, base, MIN_CONTRAST.soft, FALLBACK_MIX.soft);
  const icon = readable(palette.icon, text, base, MIN_CONTRAST.icon, FALLBACK_MIX.icon);
  const danger = readable(palette.danger, text, base, MIN_CONTRAST.danger, 0);
  // 玻璃的渐变终点：浅色底略偏冷灰（白色时即 v3.2.26 的 rgb(244, 247, 252)），深色底略提亮
  const glassEnd = scheme === 'light' ? base.map((channel, index) => channel - [11, 8, 3][index]) : mix(base, [255, 255, 255], 0.06);
  const clampedEnd = glassEnd.map((channel) => Math.min(255, Math.max(0, channel)));
  return Object.freeze({
    color,
    scheme,
    vars: Object.freeze({
      '--glass': `linear-gradient(140deg, ${rgba(base, 0.96)} 0%, ${rgba(base, 0.82)} 55%, ${rgba(clampedEnd, 0.88)} 100%)`,
      '--glass-border': palette.glassBorder,
      '--glass-shadow': palette.glassShadow,
      '--text': picked.text,
      '--text-soft': soft,
      '--icon': icon,
      '--danger': danger,
      '--key-bg': palette.keyBg,
      '--key-border': palette.keyBorder,
      '--key-highlight': palette.keyHighlight,
      '--code-bg': palette.codeBg,
      '--rule': palette.rule,
      '--scrollbar': palette.scrollbar
    })
  });
}

module.exports = {
  DEFAULT_COLOR,
  contrastRatio,
  normalizeColor,
  themeForColor
};
