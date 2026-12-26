'use strict';

// 平盘对账数据匹配·一个桶的最优配对（纯函数，🔴 资金口径，techdoc §5.3）：平盘单与票各自归并成几类（同一类里谁配都一样），求一次最小费用流。
// 依次求：精准的边最多 → 配上的边最多 → 相差天数的绝对值合计最小 → 原币种写法不同的最少。同样好的，下标靠前的先配。
//   left、right：每一类有几个（会被改写成剩下几个）；edges：[{ l, r, exact, count, days, raw }]，一对配上得到几条精准的边、几条边、相差几天、几边写法不同。
//   countFirst：先求配上的边最多、再求精准最多（一组票要全都配上时用）。返回 [[edges 的下标, 配几对]]。
// 费用用两级数比：第一级是精准与边数，第二级是天数与写法，都是整数，不超过 2^53：一次至多配 20 万对，天数按 MAX_DAYS 封顶。
const MAX_DAYS = 100000;

function solve({ left, right, edges, countFirst = false }) {
  const sum = (list) => list.reduce((total, count) => total + count, 0);
  const most = Math.min(sum(left), sum(right));
  if (!most || !edges.length) return [];
  // 一对至多两条边：一级里一条精准的边要比全部的边都重（countFirst 时对调），二级里一天要比全部的写法都重。
  const weight = 2 * most + 1;
  const high = edges.map(({ exact, count }) => -(countFirst ? count * weight + exact : exact * weight + count));
  const low = edges.map(({ days, raw }) => days * weight + raw);
  const flow = new Array(edges.length).fill(0);
  const ofLeft = left.map(() => []);
  const ofRight = right.map(() => []);
  edges.forEach(({ l, r }, index) => { ofLeft[l].push(index); ofRight[r].push(index); });
  // 每次沿费用最小的路多配一批：先求到每一类的最小费用，再在费用正好最小的边上找能走的路。
  for (;;) {
    const leftHigh = left.map((count) => (count > 0 ? 0 : Infinity));
    const leftLow = [...leftHigh];
    const rightHigh = right.map(() => Infinity);
    const rightLow = [...rightHigh];
    const queue = left.flatMap((count, index) => (count > 0 ? [index] : []));
    const queued = left.map((count) => count > 0);
    for (let head = 0; head < queue.length; head += 1) {
      const from = queue[head];
      queued[from] = false;
      for (const edge of ofLeft[from]) {
        const to = edges[edge].r;
        const [toHigh, toLow] = [leftHigh[from] + high[edge], leftLow[from] + low[edge]];
        if (!(toHigh < rightHigh[to] || (toHigh === rightHigh[to] && toLow < rightLow[to]))) continue;
        rightHigh[to] = toHigh;
        rightLow[to] = toLow;
        // 已经配了的可以退回去改配。
        for (const back of ofRight[to]) {
          if (flow[back] <= 0) continue;
          const next = edges[back].l;
          const [nextHigh, nextLow] = [toHigh - high[back], toLow - low[back]];
          if (!(nextHigh < leftHigh[next] || (nextHigh === leftHigh[next] && nextLow < leftLow[next]))) continue;
          leftHigh[next] = nextHigh;
          leftLow[next] = nextLow;
          if (!queued[next]) { queued[next] = true; queue.push(next); }
        }
      }
    }
    let [bestHigh, bestLow] = [0, 0];
    right.forEach((count, index) => {
      if (count > 0 && (rightHigh[index] < bestHigh || (rightHigh[index] === bestHigh && rightLow[index] < bestLow))) [bestHigh, bestLow] = [rightHigh[index], rightLow[index]];
    });
    if (!(bestHigh < 0 || (bestHigh === 0 && bestLow < 0))) break;
    const leftAt = left.map(() => 0);
    const rightAt = right.map(() => 0);
    const leftOn = left.map(() => false);
    const rightOn = right.map(() => false);
    // 从终点往回找一条路，走得通就把这一批改配上去，返回配了几对。要改配的可以一个接一个连得很长，所以不用递归：
    // path 是走到一半的路，每一步 { to, want, edge, back }：从右边的 to 沿 edge 退到左边的一类，它没有剩的了，再沿 back 退到它配着的另一个右边。
    const isTight = (edge) => { const { l, r } = edges[edge]; return leftHigh[l] + high[edge] === rightHigh[r] && leftLow[l] + low[edge] === rightLow[r]; };
    const trace = (start, all) => {
      const path = [{ to: start, want: all, edge: -1, back: -1 }];
      rightOn[start] = true;
      while (path.length) {
        const step = path[path.length - 1];
        const { to, want } = step;
        if (step.edge < 0) {
          for (; rightAt[to] < ofRight[to].length; rightAt[to] += 1) { const edge = ofRight[to][rightAt[to]]; if (!leftOn[edges[edge].l] && isTight(edge)) { step.edge = edge; break; } }
          if (step.edge < 0) { // 从 to 走不通，回到上一步换一条
            rightOn[to] = false;
            path.pop();
            if (path.length) leftAt[edges[path[path.length - 1].edge].l] += 1;
            continue;
          }
          const from = edges[step.edge].l;
          if (left[from] > 0 && leftHigh[from] === 0 && leftLow[from] === 0) {
            const got = Math.min(want, left[from]);
            left[from] -= got;
            for (const { to: right, edge, back } of path) { flow[edge] += got; if (back >= 0) flow[back] -= got; leftOn[edges[edge].l] = false; rightOn[right] = false; }
            return got;
          }
          leftOn[from] = true;
        }
        const from = edges[step.edge].l;
        step.back = -1;
        for (; leftAt[from] < ofLeft[from].length; leftAt[from] += 1) { const back = ofLeft[from][leftAt[from]]; if (flow[back] > 0 && back !== step.edge && !rightOn[edges[back].r] && isTight(back)) { step.back = back; break; } }
        if (step.back < 0) { leftOn[from] = false; step.edge = -1; rightAt[to] += 1; continue; }
        const { r } = edges[step.back];
        rightOn[r] = true;
        path.push({ to: r, want: Math.min(want, flow[step.back]), edge: -1, back: -1 });
      }
      return 0;
    };
    let moved = 0;
    right.forEach((_count, index) => {
      if (rightHigh[index] !== bestHigh || rightLow[index] !== bestLow) return;
      while (right[index] > 0) {
        const got = trace(index, right[index]);
        if (!got) break;
        right[index] -= got;
        moved += got;
      }
    });
    if (!moved) throw new Error('同金额的平盘单与流水没有算出最优的配法，没有出结果');
  }
  return flow.flatMap((count, index) => (count > 0 ? [[index, count]] : []));
}

module.exports = { MAX_DAYS, solve };
