'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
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
} = require('../../../../src/main-process/ai-assistant/float-geometry');

const DOT = 48;
const CAPSULE = 420;
// 主屏 1920×1080，任务栏在下方占 40
const PRIMARY = Object.freeze({ x: 0, y: 0, width: 1920, height: 1040 });
// 左侧副屏（负 x）与上方副屏（负 y）
const LEFT = Object.freeze({ x: -1600, y: 0, width: 1600, height: 860 });
const ABOVE = Object.freeze({ x: 0, y: -1080, width: 1920, height: 1080 });
// 主屏任务栏在左侧的情形：工作区不从 0 开始
const OFFSET_PRIMARY = Object.freeze({ x: 60, y: 25, width: 1860, height: 1055 });

// 留在工作区内的是画出来的部分（窗口内缩阴影边距）；阴影边距本身可以探出屏幕，
// 这样圆点贴着屏幕边缘时展开，圆点位置不会被推开。
function assertInside(bounds, workArea) {
  const left = bounds.x + SHADOW_MARGIN;
  const top = bounds.y + SHADOW_MARGIN;
  const right = bounds.x + bounds.width - SHADOW_MARGIN;
  const bottom = bounds.y + bounds.height - SHADOW_MARGIN;
  assert.ok(left >= workArea.x, `左边超出：${left}`);
  assert.ok(top >= workArea.y, `上边超出：${top}`);
  assert.ok(right <= workArea.x + workArea.width, `右边超出：${right}`);
  assert.ok(bottom <= workArea.y + workArea.height, `下边超出：${bottom}`);
}

test('常量：阴影边距、贴边留白、三种状态', () => {
  assert.equal(SHADOW_MARGIN, 12);
  assert.equal(EDGE_MARGIN, 24);
  assert.equal(REPLY_GAP, 8);
  assert.deepEqual([...MODES], ['dot', 'capsule', 'reply']);
});

test('defaultAnchor：圆点在工作区右下角，距两边各留 EDGE_MARGIN', () => {
  assert.deepEqual(defaultAnchor(PRIMARY, DOT), { x: 1920 - 48 - 24, y: 1040 - 48 - 24 });
  assert.deepEqual(defaultAnchor(OFFSET_PRIMARY, 64), { x: 60 + 1860 - 64 - 24, y: 25 + 1055 - 64 - 24 });
  assert.deepEqual(defaultAnchor(LEFT, DOT), { x: -1600 + 1600 - 48 - 24, y: 860 - 48 - 24 });
});

test('resolveAnchor：没有记忆位置时为主屏右下角', () => {
  for (const saved of [null, undefined, {}, { x: NaN, y: 10 }, { x: 10, y: Infinity }, { x: '10', y: '10' }]) {
    const resolved = resolveAnchor({ saved, dotDiameter: DOT, workAreas: [LEFT, PRIMARY], primaryWorkArea: PRIMARY });
    assert.deepEqual(resolved.anchor, { x: 1848, y: 968 }, JSON.stringify(saved));
    assert.equal(resolved.workArea, PRIMARY);
  }
});

test('resolveAnchor：记忆位置仍在某块屏幕的工作区内时原样沿用，并返回所在屏幕', () => {
  const onPrimary = resolveAnchor({ saved: { x: 300, y: 400 }, dotDiameter: DOT, workAreas: [PRIMARY, LEFT], primaryWorkArea: PRIMARY });
  assert.deepEqual(onPrimary, { anchor: { x: 300, y: 400 }, workArea: PRIMARY });

  const onLeft = resolveAnchor({ saved: { x: -900, y: 500 }, dotDiameter: DOT, workAreas: [PRIMARY, LEFT], primaryWorkArea: PRIMARY });
  assert.deepEqual(onLeft, { anchor: { x: -900, y: 500 }, workArea: LEFT });

  const onAbove = resolveAnchor({ saved: { x: 500, y: -700 }, dotDiameter: DOT, workAreas: [PRIMARY, ABOVE], primaryWorkArea: PRIMARY });
  assert.deepEqual(onAbove, { anchor: { x: 500, y: -700 }, workArea: ABOVE });
});

test('resolveAnchor：记忆位置所在的屏幕已不存在时回到主屏右下角', () => {
  const saved = { x: -900, y: 500 };
  const resolved = resolveAnchor({ saved, dotDiameter: DOT, workAreas: [PRIMARY], primaryWorkArea: PRIMARY });
  assert.deepEqual(resolved, { anchor: { x: 1848, y: 968 }, workArea: PRIMARY });

  const farAway = resolveAnchor({ saved: { x: 5000, y: 5000 }, dotDiameter: DOT, workAreas: [PRIMARY, LEFT], primaryWorkArea: PRIMARY });
  assert.deepEqual(farAway.anchor, { x: 1848, y: 968 });
});

test('resolveAnchor：落在工作区之外（任务栏区域、两屏之间的空隙）时回到主屏右下角', () => {
  // 圆点中心在主屏任务栏里（y 超过工作区高度 1040）
  const inTaskbar = resolveAnchor({ saved: { x: 300, y: 1030 }, dotDiameter: DOT, workAreas: [PRIMARY], primaryWorkArea: PRIMARY });
  assert.deepEqual(inTaskbar.anchor, { x: 1848, y: 968 });
  // 左副屏比主屏矮：中心落在副屏下方的空白处
  const belowLeft = resolveAnchor({ saved: { x: -900, y: 950 }, dotDiameter: DOT, workAreas: [PRIMARY, LEFT], primaryWorkArea: PRIMARY });
  assert.deepEqual(belowLeft, { anchor: { x: 1848, y: 968 }, workArea: PRIMARY });
});

test('resolveAnchor：圆点一部分探出工作区（中心仍在内）时收回到工作区内', () => {
  const partlyRight = resolveAnchor({ saved: { x: 1890, y: 1010 }, dotDiameter: DOT, workAreas: [PRIMARY], primaryWorkArea: PRIMARY });
  assert.deepEqual(partlyRight.anchor, { x: 1920 - 48, y: 1040 - 48 });
  const partlyLeft = resolveAnchor({ saved: { x: -1620, y: -20 }, dotDiameter: DOT, workAreas: [PRIMARY, LEFT], primaryWorkArea: PRIMARY });
  assert.deepEqual(partlyLeft, { anchor: { x: -1600, y: 0 }, workArea: LEFT });
});

test('resolveAnchor：主屏不在列表第一位、列表里混有无效矩形时仍按 primaryWorkArea 兜底', () => {
  const junk = [null, { x: 0, y: 0, width: 0, height: 100 }, { x: 0, y: 0, width: NaN, height: 100 }, 'x'];
  const resolved = resolveAnchor({ saved: { x: 9999, y: 0 }, dotDiameter: DOT, workAreas: [...junk, LEFT, PRIMARY], primaryWorkArea: PRIMARY });
  assert.deepEqual(resolved, { anchor: { x: 1848, y: 968 }, workArea: PRIMARY });
  const noList = resolveAnchor({ saved: { x: 300, y: 400 }, dotDiameter: DOT, workAreas: undefined, primaryWorkArea: PRIMARY });
  assert.deepEqual(noList.anchor, { x: 1848, y: 968 });
});

test('findWorkAreaFor：按圆点中心归属屏幕，右 / 下边界不含', () => {
  assert.equal(findWorkAreaFor({ x: 0, y: 0 }, DOT, [LEFT, PRIMARY]), PRIMARY);
  // 中心 x = -24 → 左副屏；中心 x = 0 → 主屏
  assert.equal(findWorkAreaFor({ x: -48, y: 100 }, DOT, [LEFT, PRIMARY]), LEFT);
  assert.equal(findWorkAreaFor({ x: -24, y: 100 }, DOT, [LEFT, PRIMARY]), PRIMARY);
  assert.equal(findWorkAreaFor({ x: 1920 - 24, y: 100 }, DOT, [PRIMARY]), null, '中心正好在右边界上不算在内');
  assert.equal(findWorkAreaFor({ x: 1920 - 25, y: 100 }, DOT, [PRIMARY]), PRIMARY);
  assert.equal(findWorkAreaFor({ x: 100, y: 1040 - 24 }, DOT, [PRIMARY]), null);
  assert.equal(findWorkAreaFor({ x: 100, y: 100 }, DOT, []), null);
});

test('clampAnchor：把圆点整个收进工作区，结果取整', () => {
  assert.deepEqual(clampAnchor({ x: -50, y: -50 }, DOT, PRIMARY), { x: 0, y: 0 });
  assert.deepEqual(clampAnchor({ x: 5000, y: 5000 }, DOT, PRIMARY), { x: 1872, y: 992 });
  assert.deepEqual(clampAnchor({ x: 10.4, y: 20.6 }, DOT, PRIMARY), { x: 10, y: 21 });
  assert.deepEqual(clampAnchor({ x: -5000, y: 5000 }, DOT, LEFT), { x: -1600, y: 860 - 48 });
  assert.deepEqual(clampAnchor({ x: 0, y: 0 }, DOT, OFFSET_PRIMARY), { x: 60, y: 25 });
});

test('expandDirection：圆点中心在屏幕右半边向左展开，左半边向右展开', () => {
  assert.equal(expandDirection({ x: 1848, y: 968 }, DOT, PRIMARY), 'left');
  assert.equal(expandDirection({ x: 0, y: 0 }, DOT, PRIMARY), 'right');
  // 中心正好在中线上（960）算右半边
  assert.equal(expandDirection({ x: 960 - 24, y: 0 }, DOT, PRIMARY), 'left');
  assert.equal(expandDirection({ x: 960 - 25, y: 0 }, DOT, PRIMARY), 'right');
});

test('expandDirection：按圆点所在屏幕自己的中线判断（负坐标副屏、工作区有偏移）', () => {
  // 左副屏 x ∈ [-1600, 0)，中线 -800
  assert.equal(expandDirection({ x: -100, y: 100 }, DOT, LEFT), 'left');
  assert.equal(expandDirection({ x: -1500, y: 100 }, DOT, LEFT), 'right');
  assert.equal(expandDirection({ x: -824, y: 100 }, DOT, LEFT), 'left');
  assert.equal(expandDirection({ x: -825, y: 100 }, DOT, LEFT), 'right');
  // 工作区 x ∈ [60, 1920)，中线 990
  assert.equal(expandDirection({ x: 950, y: 100 }, DOT, OFFSET_PRIMARY), 'right');
  assert.equal(expandDirection({ x: 970, y: 100 }, DOT, OFFSET_PRIMARY), 'left');
});

test('maxReplyHeight（v3.2.27）：工作区高度减去胶囊与间隔，向下取整；不再是 60%', () => {
  assert.equal(maxReplyHeight(PRIMARY, DOT), 1040 - 48 - REPLY_GAP);
  assert.equal(maxReplyHeight(LEFT, DOT), 860 - 48 - REPLY_GAP);
  assert.equal(maxReplyHeight({ x: 0, y: 0, width: 100, height: 1000.7 }, 64), 928);
  assert.equal(maxReplyHeight({ x: 0, y: 0, width: 100, height: 0 }, DOT), 0, '放不下时为 0，不为负');
  // 圆点直径缺失或无效时只减间隔
  for (const dot of [undefined, null, NaN, -10, 'abc']) {
    assert.equal(maxReplyHeight({ x: 0, y: 0, width: 100, height: 500 }, dot), 500 - REPLY_GAP, String(dot));
  }
});

test('computeBounds 圆点：以 anchor 为圆点左上角，四周各留阴影边距', () => {
  const { bounds, direction } = computeBounds({ anchor: { x: 1848, y: 968 }, mode: 'dot', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: PRIMARY });
  assert.deepEqual(bounds, { x: 1848 - 12, y: 968 - 12, width: 48 + 24, height: 48 + 24 });
  assert.equal(direction, 'left');

  const big = computeBounds({ anchor: { x: 100, y: 200 }, mode: 'dot', dotDiameter: 96, capsuleWidth: CAPSULE, workArea: PRIMARY });
  assert.deepEqual(big.bounds, { x: 88, y: 188, width: 120, height: 120 });
  assert.equal(big.direction, 'right');
});

test('computeBounds：不认识的状态按圆点处理', () => {
  const args = { anchor: { x: 500, y: 500 }, dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: PRIMARY };
  const dot = computeBounds({ ...args, mode: 'dot' });
  for (const mode of [undefined, null, '', 'expanded', 'CAPSULE']) {
    assert.deepEqual(computeBounds({ ...args, mode }), dot, String(mode));
  }
});

test('computeBounds 胶囊：靠右时向左展开，右端与圆点右端对齐', () => {
  const anchor = { x: 1848, y: 968 };
  const { bounds, direction } = computeBounds({ anchor, mode: 'capsule', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: PRIMARY });
  assert.equal(direction, 'left');
  assert.deepEqual(bounds, { x: 1848 + 48 - 420 - 12, y: 968 - 12, width: 420 + 24, height: 48 + 24 });
  // 胶囊可见部分的右端 = 圆点右端
  assert.equal(bounds.x + bounds.width - SHADOW_MARGIN, anchor.x + DOT);
  assertInside(bounds, PRIMARY);
});

test('computeBounds 胶囊：靠左时向右展开，左端与圆点左端对齐', () => {
  const anchor = { x: 200, y: 300 };
  const { bounds, direction } = computeBounds({ anchor, mode: 'capsule', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: PRIMARY });
  assert.equal(direction, 'right');
  assert.deepEqual(bounds, { x: 200 - 12, y: 300 - 12, width: 444, height: 72 });
  assert.equal(bounds.x + SHADOW_MARGIN, anchor.x);
});

test('computeBounds 胶囊：圆点贴着屏幕边缘时展开，圆点位置不动，画出来的部分不伸到屏幕外', () => {
  const atLeftEdge = computeBounds({ anchor: { x: 0, y: 0 }, mode: 'capsule', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: PRIMARY });
  assert.deepEqual(atLeftEdge.bounds, { x: -12, y: -12, width: 444, height: 72 });
  const atRightEdge = computeBounds({ anchor: { x: 1872, y: 992 }, mode: 'capsule', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: PRIMARY });
  assert.deepEqual(atRightEdge.bounds, { x: 1920 - 444 + 12, y: 1040 - 72 + 12, width: 444, height: 72 });
  // 与同一位置的圆点窗口对比：向右展开时左上角相同，向左展开时右下角相同
  const dotLeft = computeBounds({ anchor: { x: 0, y: 0 }, mode: 'dot', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: PRIMARY }).bounds;
  assert.deepEqual([atLeftEdge.bounds.x, atLeftEdge.bounds.y], [dotLeft.x, dotLeft.y]);
  const dotRight = computeBounds({ anchor: { x: 1872, y: 992 }, mode: 'dot', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: PRIMARY }).bounds;
  assert.deepEqual(
    [atRightEdge.bounds.x + atRightEdge.bounds.width, atRightEdge.bounds.y + atRightEdge.bounds.height],
    [dotRight.x + dotRight.width, dotRight.y + dotRight.height]
  );
  assertInside(atLeftEdge.bounds, PRIMARY);
  assertInside(atRightEdge.bounds, PRIMARY);
});

test('computeBounds 胶囊：宽度不超过工作区，也不窄于圆点', () => {
  const narrow = { x: 0, y: 0, width: 300, height: 600 };
  const wide = computeBounds({ anchor: { x: 200, y: 100 }, mode: 'capsule', dotDiameter: DOT, capsuleWidth: 720, workArea: narrow });
  assert.equal(wide.bounds.width, 300);
  assertInside(wide.bounds, narrow);

  const tiny = computeBounds({ anchor: { x: 200, y: 300 }, mode: 'capsule', dotDiameter: DOT, capsuleWidth: 10, workArea: PRIMARY });
  assert.equal(tiny.bounds.width, 48 + 24);
});

test('computeBounds 带回复区：高度 = 圆点 + 间隔 + 回复区 + 上下阴影，回复区在胶囊下方', () => {
  const anchor = { x: 200, y: 100 };
  const { bounds, direction } = computeBounds({ anchor, mode: 'reply', dotDiameter: DOT, capsuleWidth: CAPSULE, replyHeight: 300, workArea: PRIMARY });
  assert.equal(direction, 'right');
  assert.deepEqual(bounds, { x: 188, y: 88, width: 444, height: 48 + 8 + 300 + 24 });
  // 上方空间足够时胶囊不动：窗口顶边与胶囊状态一致
  const capsule = computeBounds({ anchor, mode: 'capsule', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: PRIMARY });
  assert.equal(bounds.y, capsule.bounds.y);
  assert.equal(bounds.x, capsule.bounds.x);
  assert.equal(bounds.width, capsule.bounds.width);
});

test('computeBounds 带回复区（v3.2.27）：设置的对话框高度放得下就照用，放不下时收到工作区高度为止', () => {
  const anchor = { x: 200, y: 100 };
  // 设置的最大值 960 在 1040 高的工作区里放得下（v3.2.26 的 60% 上限会把它压到 624）
  const tallest = computeBounds({ anchor, mode: 'reply', dotDiameter: DOT, capsuleWidth: CAPSULE, replyHeight: 960, workArea: PRIMARY });
  assert.equal(tallest.bounds.height, 48 + 8 + 960 + 24);
  assertInside(tallest.bounds, PRIMARY);
  const capped = computeBounds({ anchor, mode: 'reply', dotDiameter: DOT, capsuleWidth: CAPSULE, replyHeight: 5000, workArea: PRIMARY });
  assert.equal(capped.bounds.height, PRIMARY.height + SHADOW_MARGIN * 2, '画出来的部分正好占满工作区高度');
  assertInside(capped.bounds, PRIMARY);
  const atLimit = computeBounds({ anchor, mode: 'reply', dotDiameter: DOT, capsuleWidth: CAPSULE, replyHeight: 984, workArea: PRIMARY });
  assert.equal(atLimit.bounds.height, capped.bounds.height);
  const below = computeBounds({ anchor, mode: 'reply', dotDiameter: DOT, capsuleWidth: CAPSULE, replyHeight: 983, workArea: PRIMARY });
  assert.equal(below.bounds.height, capped.bounds.height - 1);
  // 上限跟着所在屏幕走：矮屏上限更小
  const onLeft = computeBounds({ anchor: { x: -900, y: 50 }, mode: 'reply', dotDiameter: DOT, capsuleWidth: CAPSULE, replyHeight: 5000, workArea: LEFT });
  assert.equal(onLeft.bounds.height, LEFT.height + SHADOW_MARGIN * 2);
  assertInside(onLeft.bounds, LEFT);
});

test('computeBounds 带回复区：高度缺失、为负或不是数字时回复区不矮于圆点；小数取整', () => {
  const args = { anchor: { x: 200, y: 100 }, mode: 'reply', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: PRIMARY };
  for (const replyHeight of [undefined, null, 0, -100, NaN, 'abc', 10]) {
    assert.equal(computeBounds({ ...args, replyHeight }).bounds.height, 48 + 8 + 48 + 24, String(replyHeight));
  }
  const fractional = computeBounds({ ...args, replyHeight: 200.6 });
  assert.equal(fractional.bounds.height, 48 + 8 + 201 + 24);
  assert.ok(Number.isInteger(fractional.bounds.height));
});

test('computeBounds 带回复区：下方空间不足时整体上移，回复区底边贴工作区底边且不超出', () => {
  // 默认位置（右下角）展开回复区
  const anchor = defaultAnchor(PRIMARY, DOT);
  const { bounds } = computeBounds({ anchor, mode: 'reply', dotDiameter: DOT, capsuleWidth: CAPSULE, replyHeight: 400, workArea: PRIMARY });
  const height = 48 + 8 + 400 + 24;
  assert.equal(bounds.height, height);
  assert.equal(bounds.y + bounds.height - SHADOW_MARGIN, PRIMARY.y + PRIMARY.height);
  assert.ok(bounds.y < anchor.y - SHADOW_MARGIN, '窗口顶边上移');
  assertInside(bounds, PRIMARY);
  // 上移不改 anchor：缩回圆点后仍在原位置
  const dot = computeBounds({ anchor, mode: 'dot', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: PRIMARY });
  assert.deepEqual(dot.bounds, { x: anchor.x - 12, y: anchor.y - 12, width: 72, height: 72 });
});

test('computeBounds 带回复区：回复区取到上限时，在工作区内任何位置都不超出工作区', () => {
  for (const workArea of [PRIMARY, LEFT, ABOVE, OFFSET_PRIMARY]) {
    const corners = [
      { x: workArea.x, y: workArea.y },
      { x: workArea.x + workArea.width - DOT, y: workArea.y },
      { x: workArea.x, y: workArea.y + workArea.height - DOT },
      { x: workArea.x + workArea.width - DOT, y: workArea.y + workArea.height - DOT },
      defaultAnchor(workArea, DOT)
    ];
    for (const anchor of corners) {
      for (const mode of ['capsule', 'reply']) {
        const { bounds } = computeBounds({ anchor, mode, dotDiameter: DOT, capsuleWidth: 720, replyHeight: 99999, workArea });
        assertInside(bounds, workArea);
        for (const value of Object.values(bounds)) assert.ok(Number.isInteger(value));
      }
    }
  }
});

test('computeBounds 多显示器：负 x 副屏上靠右向左展开、靠左向右展开', () => {
  const nearRight = computeBounds({ anchor: { x: -100, y: 500 }, mode: 'capsule', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: LEFT });
  assert.equal(nearRight.direction, 'left');
  assert.deepEqual(nearRight.bounds, { x: -100 + 48 - 420 - 12, y: 488, width: 444, height: 72 });

  const nearLeft = computeBounds({ anchor: { x: -1500, y: 500 }, mode: 'capsule', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: LEFT });
  assert.equal(nearLeft.direction, 'right');
  assert.deepEqual(nearLeft.bounds, { x: -1512, y: 488, width: 444, height: 72 });

  // 贴着副屏右边缘（紧邻主屏）：胶囊留在副屏内，跨到主屏的只有阴影边距
  const atSeam = computeBounds({ anchor: { x: -48, y: 500 }, mode: 'capsule', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: LEFT });
  assert.deepEqual(atSeam.bounds, { x: -444 + 12, y: 488, width: 444, height: 72 });
  assertInside(atSeam.bounds, LEFT);
});

test('computeBounds 多显示器：负 y 的上方副屏，下方空间不足时上移到该屏底边', () => {
  const anchor = { x: 1000, y: -100 };
  const { bounds, direction } = computeBounds({ anchor, mode: 'reply', dotDiameter: DOT, capsuleWidth: CAPSULE, replyHeight: 300, workArea: ABOVE });
  assert.equal(direction, 'left');
  const height = 48 + 8 + 300 + 24;
  assert.deepEqual(bounds, { x: 1000 + 48 - 420 - 12, y: 0 - height + 12, width: 444, height });
  assertInside(bounds, ABOVE);

  const dot = computeBounds({ anchor: { x: 1000, y: -700 }, mode: 'dot', dotDiameter: DOT, capsuleWidth: CAPSULE, workArea: ABOVE });
  assert.deepEqual(dot.bounds, { x: 988, y: -712, width: 72, height: 72 });
});
