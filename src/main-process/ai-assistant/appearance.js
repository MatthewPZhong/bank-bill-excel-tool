'use strict';

// AI助手浮窗的配色（v3.2.27，spec：changes/v3.2.27/feat/ai-assistant-chat-enhancements/spec.md）。纯函数。
//   用户用调色盘选的是浮窗底色（圆点、胶囊、对话框共用）；玻璃质感、文字与图标颜色都由底色推出：
//   - 玻璃是半透明的，叠在桌面上才是看到的底色：桌面最暗是黑、最亮是白，文字按两头里更不利的合成色算对比度；
//     代码、表头在玻璃上还叠一层 --code-bg：平常朝正文颜色的方向叠，正文因此不够清楚时改朝相反方向叠；
//   - 底色偏浅用深色文字、偏深用浅色文字（按 WCAG 对比度二选一，正文至少 4.5:1；
//     常规文字色达不到时改用纯黑 / 纯白；仍达不到（中间色）时把玻璃逐级调得更不透明，最后一级为不透明的纯底色）；
//   - 次要文字、错误文字与合成色对比不足时向正文颜色收拢到够用为止；图标按底色本身计；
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
    rule: 'rgba(255, 255, 255, 0.2)',
    scrollbar: 'rgba(255, 255, 255, 0.28)'
  })
});

// 正文、次要文字、图标、错误文字与底色的最低对比度；次要文字与图标不足时从这个比例起向正文颜色收拢
const MIN_TEXT_CONTRAST = 4.5;
const MIN_CONTRAST = Object.freeze({ soft: 3, icon: 1.8, danger: 3 });
const FALLBACK_MIX = Object.freeze({ soft: 0.25, icon: 0.4 });
const MIX_STEPS = 20;
// 玻璃渐变三个节点（0% / 55% / 100%）的不透明度：默认即 v3.2.26 的配色
const GLASS_ALPHAS = Object.freeze([0.96, 0.82, 0.88]);
// 文字达不到对比度时，玻璃向不透明调的级数（每级把不透明度与渐变终点的偏移各走 1/10，最后一级为不透明的纯底色）
const OPACITY_STEPS = 10;
const BLACK = Object.freeze([0, 0, 0]);
const WHITE = Object.freeze([255, 255, 255]);
// 代码、表头的底色（--code-bg）：叠在玻璃上的一层。平常朝正文颜色的方向（浅色方案略压暗、深色方案略提亮，默认白色即此）；
//   这会让正文的对比度降一点，降到不够时改朝相反方向叠同样的一层——对比度只升不降，代码框照样看得出来
const CODE_LAYERS = Object.freeze({
  light: Object.freeze({ toward: Object.freeze([15, 23, 42]), away: WHITE, alpha: 0.06 }),
  dark: Object.freeze({ toward: WHITE, away: BLACK, alpha: 0.1 })
});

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

const clampChannel = (channel) => Math.min(255, Math.max(0, channel));

// 玻璃渐变的三个节点。boost 为 0 时即常规的玻璃；越大越不透明，渐变终点也越接近底色本身（为 1 时是不透明的纯底色）
function glassStops(base, scheme, boost) {
  // 渐变终点：浅色底略偏冷灰（白色时即 v3.2.26 的 rgb(244, 247, 252)），深色底略提亮
  const shifted = scheme === 'light' ? base.map((channel, index) => channel - [11, 8, 3][index]) : mix(base, WHITE, 0.06);
  // 取整后再算对比度：与写进 CSS 的颜色完全一致
  const end = mix(base, shifted, 1 - boost).map((channel) => Math.round(clampChannel(channel)));
  return [base, base, end].map((rgb, index) => ({
    rgb,
    alpha: Number((GLASS_ALPHAS[index] + (1 - GLASS_ALPHAS[index]) * boost).toFixed(3))
  }));
}

// 叠在桌面上最不利的底色：深色文字怕黑色桌面（取各节点合成后逐通道最暗），浅色文字怕白色桌面（逐通道最亮）。偏保守。
function worstBackdrop(stops, scheme) {
  const backdrop = scheme === 'light' ? BLACK : WHITE;
  const composites = stops.map(({ rgb, alpha }) => rgb.map((channel, index) => channel * alpha + backdrop[index] * (1 - alpha)));
  const pick = scheme === 'light' ? Math.min : Math.max;
  return [0, 1, 2].map((index) => pick(...composites.map((composite) => composite[index])));
}

// 深浅二选一：同一档不透明度下先看常规文字色、再看纯黑 / 纯白，取够清楚且对比度高的；都不够就把玻璃调得更不透明再比。
//   最后一级是不透明的纯底色：纯黑与纯白里总有一个达到 4.58:1 以上，一定能选出来。
function pickText(base) {
  for (let step = 0; step <= OPACITY_STEPS; step += 1) {
    const boost = step / OPACITY_STEPS;
    const options = ['light', 'dark'].map((scheme) => {
      const stops = glassStops(base, scheme, boost);
      return { scheme, stops, worst: worstBackdrop(stops, scheme) };
    });
    for (const pure of [false, true]) {
      let best = null;
      for (const option of options) {
        const text = pure ? (option.scheme === 'light' ? '#000000' : '#ffffff') : PALETTES[option.scheme].text;
        const contrast = ratio(toRgb(text), option.worst);
        if (contrast >= MIN_TEXT_CONTRAST && (!best || contrast > best.contrast)) best = { ...option, text, contrast };
      }
      if (best) return best;
    }
  }
  const stops = glassStops(base, 'light', 1);
  return ratio(base, BLACK) >= ratio(base, WHITE)
    ? { scheme: 'light', stops, worst: base, text: '#000000' }
    : { scheme: 'dark', stops: glassStops(base, 'dark', 1), worst: base, text: '#ffffff' };
}

// 代码底色：朝正文颜色叠一层后正文仍够清楚就这样叠；否则朝相反方向叠（玻璃上正文已够清楚，反向只会更清楚）
function codeBackground(text, worst, scheme) {
  const { toward, away, alpha } = CODE_LAYERS[scheme];
  const covered = worst.map((channel, index) => toward[index] * alpha + channel * (1 - alpha));
  return rgba(ratio(text, covered) >= MIN_TEXT_CONTRAST ? toward : away, alpha);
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
  // 次要文字与错误文字同正文一样按叠在桌面上最不利的底色算；图标对比要求本就低，按底色本身算（默认白色时与 v3.2.26 相同）
  const soft = readable(palette.soft, text, picked.worst, MIN_CONTRAST.soft, FALLBACK_MIX.soft);
  const icon = readable(palette.icon, text, base, MIN_CONTRAST.icon, FALLBACK_MIX.icon);
  const danger = readable(palette.danger, text, picked.worst, MIN_CONTRAST.danger, 0);
  const [start, middle, end] = picked.stops;
  return Object.freeze({
    color,
    scheme,
    vars: Object.freeze({
      '--glass': `linear-gradient(140deg, ${rgba(start.rgb, start.alpha)} 0%, ${rgba(middle.rgb, middle.alpha)} 55%, ${rgba(end.rgb, end.alpha)} 100%)`,
      '--glass-border': palette.glassBorder,
      '--glass-shadow': palette.glassShadow,
      '--text': picked.text,
      '--text-soft': soft,
      '--icon': icon,
      '--danger': danger,
      '--key-bg': palette.keyBg,
      '--key-border': palette.keyBorder,
      '--key-highlight': palette.keyHighlight,
      '--code-bg': codeBackground(text, picked.worst, scheme),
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
