'use strict';

// AI助手浮窗的窗口矩形计算（v3.2.26，spec §4.4；v3.2.27 对话框定高）。纯函数，坐标均为屏幕 DIP。
//   - anchor 是「圆点」左上角的位置；它是被记忆和拖动的唯一量，展开 / 回复区的矩形都由它推出。
//   - 窗口四周留 SHADOW_MARGIN 给阴影；圆点 / 胶囊实际画在窗口内缩 SHADOW_MARGIN 的区域里。
//   - 胶囊向屏幕中间一侧展开；回复区向下延伸，下方不够时整体上移（不改 anchor）。
//   - 回复区高度由页面请求（等待条为圆点高，出字后为设置的对话框高度），这里只收进所在屏幕的工作区。

const SHADOW_MARGIN = 12;
const EDGE_MARGIN = 24;
const REPLY_GAP = 8;

const MODES = Object.freeze(['dot', 'capsule', 'reply']);

function isRect(value) {
  return Boolean(value)
    && [value.x, value.y, value.width, value.height].every(Number.isFinite)
    && value.width > 0
    && value.height > 0;
}

function clamp(value, min, max) {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

// 首次显示：所给工作区（主屏）的右下角。
function defaultAnchor(workArea, dotDiameter) {
  return {
    x: Math.round(workArea.x + workArea.width - dotDiameter - EDGE_MARGIN),
    y: Math.round(workArea.y + workArea.height - dotDiameter - EDGE_MARGIN)
  };
}

// 圆点中心落在哪块屏幕的工作区里；都不在则为 null。
function findWorkAreaFor(anchor, dotDiameter, workAreas) {
  const centerX = anchor.x + dotDiameter / 2;
  const centerY = anchor.y + dotDiameter / 2;
  return (Array.isArray(workAreas) ? workAreas : []).find((area) => (
    isRect(area)
      && centerX >= area.x && centerX < area.x + area.width
      && centerY >= area.y && centerY < area.y + area.height
  )) || null;
}

function clampAnchor(anchor, dotDiameter, workArea) {
  return {
    x: Math.round(clamp(anchor.x, workArea.x, workArea.x + workArea.width - dotDiameter)),
    y: Math.round(clamp(anchor.y, workArea.y, workArea.y + workArea.height - dotDiameter))
  };
}

// 记忆的位置仍在某块屏幕内就沿用（并收进工作区），否则回主屏右下角。
function resolveAnchor({ saved, dotDiameter, workAreas, primaryWorkArea }) {
  if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    const area = findWorkAreaFor(saved, dotDiameter, workAreas);
    if (area) return { anchor: clampAnchor(saved, dotDiameter, area), workArea: area };
  }
  return { anchor: defaultAnchor(primaryWorkArea, dotDiameter), workArea: primaryWorkArea };
}

// 圆点在所在屏幕右半边 → 向左展开；左半边 → 向右展开。
function expandDirection(anchor, dotDiameter, workArea) {
  const center = anchor.x + dotDiameter / 2;
  return center >= workArea.x + workArea.width / 2 ? 'left' : 'right';
}

// 回复区最多能有多高：所在屏幕工作区的高度减去胶囊与间隔（v3.2.26 为工作区高度的 60%；
//   v3.2.27 起对话框高度由用户设定，放得下就照用，放不下才收到这里）。
function maxReplyHeight(workArea, dotDiameter) {
  const dot = Number.isFinite(dotDiameter) && dotDiameter > 0 ? dotDiameter : 0;
  return Math.max(0, Math.floor(workArea.height - dot - REPLY_GAP));
}

function computeBounds({ anchor, mode, dotDiameter, capsuleWidth, replyHeight, workArea }) {
  const direction = expandDirection(anchor, dotDiameter, workArea);
  if (mode === 'dot' || !MODES.includes(mode)) {
    return {
      direction,
      bounds: {
        x: anchor.x - SHADOW_MARGIN,
        y: anchor.y - SHADOW_MARGIN,
        width: dotDiameter + SHADOW_MARGIN * 2,
        height: dotDiameter + SHADOW_MARGIN * 2
      }
    };
  }
  // 胶囊不宽于工作区，也不窄于圆点
  const innerWidth = Math.max(dotDiameter, Math.min(capsuleWidth, workArea.width - SHADOW_MARGIN * 2));
  let innerHeight = dotDiameter;
  if (mode === 'reply') {
    const wanted = Math.max(dotDiameter, Math.round(Number(replyHeight) || 0));
    innerHeight = dotDiameter + REPLY_GAP + Math.min(wanted, Math.max(dotDiameter, maxReplyHeight(workArea, dotDiameter)));
  }
  const width = innerWidth + SHADOW_MARGIN * 2;
  const height = innerHeight + SHADOW_MARGIN * 2;
  const wantedX = direction === 'left'
    ? anchor.x + dotDiameter - innerWidth - SHADOW_MARGIN
    : anchor.x - SHADOW_MARGIN;
  // 收进工作区的是画出来的部分；四周的阴影边距可以探出屏幕。
  // 否则圆点贴着屏幕边缘时，一展开窗口就被整体推回 SHADOW_MARGIN，圆点位置会跳一下。
  const x = clamp(wantedX, workArea.x - SHADOW_MARGIN, workArea.x + workArea.width - width + SHADOW_MARGIN);
  const y = clamp(anchor.y - SHADOW_MARGIN, workArea.y - SHADOW_MARGIN, workArea.y + workArea.height - height + SHADOW_MARGIN);
  return { direction, bounds: { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) } };
}

module.exports = {
  EDGE_MARGIN,
  MODES,
  REPLY_GAP,
  SHADOW_MARGIN,
  clampAnchor,
  computeBounds,
  defaultAnchor,
  expandDirection,
  findWorkAreaFor,
  maxReplyHeight,
  resolveAnchor
};
