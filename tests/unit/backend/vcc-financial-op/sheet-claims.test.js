'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { STAGES, SheetWorkObsoleteError, createSheetClaimsBuffer, earliestFailure, openSheetClaims } = require('../../../../src/backend/vcc-financial-op/sheet-claims');

const { SCAN, CORRECTIONS } = STAGES;

test('几个线程领到的工作表不重复、不遗漏，领完后返回 -1', () => {
  const buffer = createSheetClaimsBuffer();
  const first = openSheetClaims(buffer, 3);
  const second = openSheetClaims(buffer, 3);
  assert.equal(first.position(), 0);
  assert.deepEqual([first.next(), second.next(), first.next(), second.next(), first.next()], [0, 1, 2, -1, -1]);
  assert.equal(second.position(), 3);
});

test('扫描出错后不再领取；次序更靠后的工作作废，更靠前的仍要做完', () => {
  const buffer = createSheetClaimsBuffer();
  const claims = openSheetClaims(buffer, 5);
  claims.next();
  claims.fail(SCAN, 2);
  claims.fail(SCAN, 3);
  assert.equal(claims.next(), -1);
  assert.equal(claims.position(), 5);
  assert.deepEqual([0, 1, 2, 3].map((index) => claims.isObsolete(SCAN, index)), [false, false, false, true]);
  assert.equal(claims.isObsolete(CORRECTIONS, 0), true, '逐个处理时，有扫描错误就不会走到补录检查');
  claims.fail(SCAN, 1);
  assert.equal(claims.isObsolete(SCAN, 2), true);
  assert.throws(() => claims.assertUseful(SCAN, 2), SheetWorkObsoleteError);
  claims.assertUseful(SCAN, 1);
});

test('补录检查出错后仍要扫描其余工作表，只有次序更靠后的补录检查作废', () => {
  const claims = openSheetClaims(createSheetClaimsBuffer(), 5);
  claims.next();
  claims.fail(CORRECTIONS, 1);
  assert.equal(claims.next(), 1);
  assert.equal(claims.isObsolete(SCAN, 4), false);
  assert.deepEqual([0, 1, 2].map((index) => claims.isObsolete(CORRECTIONS, index)), [false, false, true]);
});

test('报哪个错误与逐个处理一致：扫描在前、补录检查在后，同一阶段按工作表次序', () => {
  const failure = (stage, sheetIndex) => ({ stage, sheetIndex, error: new Error(`${stage}-${sheetIndex}`) });
  assert.equal(earliestFailure([]), null);
  assert.equal(earliestFailure([failure(CORRECTIONS, 0), failure(SCAN, 4), failure(SCAN, 2)]).error.message, '0-2');
  assert.equal(earliestFailure([failure(CORRECTIONS, 3), failure(CORRECTIONS, 1)]).error.message, '1-1');
});
