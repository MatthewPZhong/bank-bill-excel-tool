'use strict';

// 按分区配对（pairBucket）须与原先的整组做法逐行得出同样的结果：随机造数据、随机造配置，两边对比。
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRowView, pairRows, matchFieldIndexes, CORE_FIELDS } = require('../../../../src/backend/position-recon/pairing');
const { normalizeConfig, compileProfile } = require('../../../../src/backend/position-recon/match-rules');
const { referencePairRows } = require('../../../helpers/position-recon-reference-pairing');
const { randomOf, pick, randomCells, randomProfile } = require('../../../helpers/position-recon-random');

test('按分区配对与原先的整组做法逐行一致（随机数据与随机配置）', () => {
  const byRule = { origin: 0, feature: 0, custom: 0, fuzzy: 0 };
  for (let seed = 1; seed <= 300; seed += 1) {
    const random = randomOf(seed);
    const config = normalizeConfig({ general: randomProfile(random), channels: random() < 0.5 ? { 'CITI-SG': randomProfile(random) } : {} });
    const count = 5 + Math.floor(random() * 300);
    const inputs = Array.from({ length: count }, (_unused, index) => ({ seq: index + 2, cells: randomCells(random, index + 2),
      remark: pick(random, ['R1', 'R2', '']), extension: '' }));
    const rows = inputs.map((input) => buildRowView(input));
    const expected = referencePairRows(rows, { config });
    const actual = pairRows(rows, { config });
    assert.deepEqual([...actual.outcomes].sort((left, right) => left[0] - right[0]), [...expected.outcomes].sort((left, right) => left[0] - right[0]), `seed ${seed}`);
    assert.deepEqual(actual.stats, expected.stats, `seed ${seed}`);
    for (const outcome of actual.outcomes.values()) byRule[outcome.rule] += 1;

    // 只取配对会读到的字段（落盘分区用的就是这种行）时结果不变。
    const only = [...new Set([...CORE_FIELDS, ...matchFieldIndexes(['JPM-US', 'CITI-SG', 'BOA-US'].map((channel) => compileProfile(config, channel)))])];
    const slim = inputs.map((input) => buildRowView({ ...input, only }));
    assert.deepEqual([...pairRows(slim, { config }).outcomes].sort((left, right) => left[0] - right[0]),
      [...expected.outcomes].sort((left, right) => left[0] - right[0]), `seed ${seed}（只取用到的字段）`);
  }
  // 各层都确实配出了不少行。
  for (const [rule, rows] of Object.entries(byRule)) assert.ok(rows > 200, `${rule} ${rows}`);
});
