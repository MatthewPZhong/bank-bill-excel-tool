'use strict';

// 一个文件的工作表由几个线程分着检查时，用一小块共享内存协调：按工作表次序领取，并记下最早出错的位置。
//   逐个检查时，先扫描全部工作表，再逐表做补录检查，遇到第一个错误就停。分线程后要报同一个错误，所以：
//   - 任何扫描错误都排在补录检查错误之前，同一阶段按工作表次序；
//   - 次序更靠后的工作没有意义，不再领取，正在做的也提前停下；更靠前的要做完，因为它仍可能出错。
const STAGES = Object.freeze({ SCAN: 0, CORRECTIONS: 1 });
const NEXT = 2;
const NO_FAILURE = 0x7fffffff;

function createSheetClaimsBuffer() {
  const buffer = new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT);
  const state = new Int32Array(buffer);
  state[STAGES.SCAN] = NO_FAILURE;
  state[STAGES.CORRECTIONS] = NO_FAILURE;
  return buffer;
}

// 正在做的工作已经没有意义：只用来提前停下，不是一条错误。
class SheetWorkObsoleteError extends Error {
  constructor() {
    super('更靠前的工作表已出错，本表不必再检查');
    this.name = 'SheetWorkObsoleteError';
    this.code = 'vcc-sheet-work-obsolete';
  }
}

function openSheetClaims(buffer, sheetCount) {
  const state = new Int32Array(buffer);
  const firstFailure = (stage) => Atomics.load(state, stage);

  function isObsolete(stage, sheetIndex) {
    if (stage === STAGES.SCAN) return firstFailure(STAGES.SCAN) < sheetIndex;
    return firstFailure(STAGES.SCAN) !== NO_FAILURE || firstFailure(STAGES.CORRECTIONS) < sheetIndex;
  }

  return Object.freeze({
    // 领取下一张工作表的序号；没有剩余或已有扫描错误时返回 -1。
    next() {
      if (firstFailure(STAGES.SCAN) !== NO_FAILURE) return -1;
      const sheetIndex = Atomics.add(state, NEXT, 1);
      return sheetIndex < sheetCount ? sheetIndex : -1;
    },
    // 还没有被领取的第一张工作表的序号；没有剩余时等于工作表数。
    position() {
      return firstFailure(STAGES.SCAN) !== NO_FAILURE ? sheetCount : Math.min(Atomics.load(state, NEXT), sheetCount);
    },
    fail(stage, sheetIndex) {
      let current = Atomics.load(state, stage);
      while (sheetIndex < current) {
        const seen = Atomics.compareExchange(state, stage, current, sheetIndex);
        if (seen === current) return;
        current = seen;
      }
    },
    isObsolete,
    assertUseful(stage, sheetIndex) {
      if (isObsolete(stage, sheetIndex)) throw new SheetWorkObsoleteError();
    }
  });
}

// 各线程报告的错误中，逐个检查时会最先遇到的那一个。
function earliestFailure(failures) {
  return failures.reduce((first, item) => (
    !first || item.stage < first.stage || (item.stage === first.stage && item.sheetIndex < first.sheetIndex) ? item : first
  ), null);
}

module.exports = { STAGES, SheetWorkObsoleteError, createSheetClaimsBuffer, earliestFailure, openSheetClaims };
