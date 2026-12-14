'use strict';

// v3.2.29 通道明细预处理：主体匹配、PPHK 兜底、空值回填与不回填的原因。
const test = require('node:test');
const assert = require('node:assert/strict');
const { SOURCE_TYPES, getSourceDefinition } = require('../../../../src/backend/vcc-financial-op/definitions');
const { createChannelPreprocessor } = require('../../../../src/backend/vcc-financial-op/channel-dispute-match');
const { channelRow } = require('../../../helpers/vcc-dispute-import');

const definition = getSourceDefinition(SOURCE_TYPES.CHANNEL);
const DISPUTE = Object.freeze({
  id: 7, mainReconId: 'R-1', subject: 'PPUK', billDate: '2026-06-12',
  settlementCurrency: 'USD', settlementAmount: '12', receivedAmount: '10'
});

function preprocessor({ dispute = DISPUTE, targetMonth = '2026-06' } = {}) {
  return createChannelPreprocessor({
    targetMonth,
    findDispute: (key) => (dispute && key === dispute.mainReconId ? dispute : null),
    hasDisputeNumber: (number) => Boolean(dispute) && Number(dispute.mainReconId) === number
  });
}

function run(overrides, { matchCellType, cellTypes = { 主对账id: matchCellType }, ...options } = {}) {
  const values = definition.headers.map((header) => channelRow(overrides)[header] ?? '');
  const result = preprocessor(options).process(values, (field) => cellTypes[field]);
  return {
    ...result,
    at: (field) => result.values[definition.indexes[field]],
    filled: Object.fromEntries(result.backfills.map((item) => [item.field, item.corrected])),
    sources: result.backfills.map((item) => item.source),
    sourceValues: values
  };
}

test('匹配上取拒付主体，主对账id 首尾空白不影响；没匹配上或为空填 PPHK', () => {
  assert.equal(run({}).subject, 'PPUK');
  assert.equal(run({ 主对账id: '  R-1 ' }).subject, 'PPUK');
  for (const key of ['R-2', 'r-1', '', '   ']) {
    const row = run({ 主对账id: key });
    assert.equal(row.subject, 'PPHK', JSON.stringify(key));
    assert.equal(row.dispute, null);
  }
});

test('没有空值时原样返回，不产生回填', () => {
  const row = run({});
  assert.equal(row.values, row.sourceValues);
  assert.deepEqual([row.backfills.length, row.problem], [0, null]);
});

test('匹配上的空值取拒付明细同名列', () => {
  const row = run({ billdate: ' ', 结算币种: '', 结算金额: '', 实际到账金额: '' });
  assert.deepEqual(row.filled, { billdate: '2026-06-12', 结算币种: 'USD', 实际到账金额: '10', 结算金额: '12' });
  assert.deepEqual(row.sources, ['拒付明细·BillDate', '拒付明细·结算币种', '拒付明细·实际到账金额', '拒付明细·结算金额']);
  assert.equal(row.backfills[0].original, ' ', '记录保留原始空白');
  assert.equal(row.sourceValues[definition.indexes['实际到账金额']], '', '不改动传入的原始行');
});

test('没匹配上的空值用本行其他列补，结算金额不补', () => {
  const row = run({ 主对账id: 'X', billdate: '', 结算币种: '', 结算金额: '', 实际到账金额: '' });
  assert.deepEqual(row.filled, { billdate: '2026-06-10', 结算币种: 'GBP', 实际到账金额: '8' });
  assert.deepEqual(row.sources, ['本行·账单日期', '本行·清算币种', '本行·清算金额']);
  assert.equal(row.at('结算金额'), '');
  assert.equal(run({ 主对账id: 'X', 账单日期: '46183', billdate: '' }).at('billdate'), '2026-06-10', 'Excel 日期序号按日期写入');
});

test('只补参与本行计算的列：CITI 不补，billdate 晚于月末不补结算列', () => {
  const citi = run({ 通道名称: 'CITI', billdate: '', 结算币种: '', 实际到账金额: '' });
  assert.deepEqual([citi.subject, citi.backfills.length, citi.problem], ['PPUK', 0, null]);
  const late = run({ billdate: '2026-07-01', 结算币种: '', 实际到账金额: '' });
  assert.equal(late.backfills.length, 0);
  // billdate 先补，再按补后的日期判断取哪一组。
  const lateByDispute = run({ billdate: '', 结算币种: '', 实际到账金额: '' },
    { dispute: { ...DISPUTE, billDate: '2026-07-02' } });
  assert.deepEqual(lateByDispute.filled, { billdate: '2026-07-02' });
  assert.equal(run({ billdate: '2026-06-30', 实际到账金额: '' }).at('实际到账金额'), '10', '月末当天仍用结算列');
});

test('币种和金额只缺一个时，已有的那个须与来源一致', () => {
  assert.deepEqual(run({ 实际到账金额: '' }).filled, { 实际到账金额: '10' });
  assert.deepEqual(run({ 结算币种: '', 实际到账金额: '10.00' }).filled, { 结算币种: 'USD' });
  const currency = run({ 结算币种: 'EUR', 实际到账金额: '' });
  assert.match(currency.problem.message, /结算币种“EUR”与拒付明细币种“USD”不一致/);
  assert.equal(currency.values, currency.sourceValues, '判为异常时不保留半截回填');
  const amount = run({ billdate: '', 结算币种: '', 实际到账金额: '9' });
  assert.match(amount.problem.message, /实际到账金额“9”与拒付明细金额“10”不一致/);
  assert.equal(amount.backfills.length, 0);
  assert.match(run({ 主对账id: 'X', 结算币种: 'USD', 实际到账金额: '' }).problem.message, /与本行清算币种“GBP”不一致/);
  assert.equal(run({ 结算币种: 'CNH', 实际到账金额: '' }, { dispute: { ...DISPUTE, settlementCurrency: 'CNY' } })
    .at('实际到账金额'), '10', 'CNH 与 CNY 视为同一币种');
});

test('来源为空、不合规或拒付金额为负时不补', () => {
  assert.match(run({ 主对账id: 'X', 清算币种: '', 实际到账金额: '', 结算币种: '' }).problem.message, /本行清算币种或金额为空或不合规/);
  assert.match(run({ 主对账id: 'X', 清算金额: 'abc', 实际到账金额: '', 结算币种: '' }).problem.message, /为空或不合规/);
  assert.match(run({ 实际到账金额: '' }, { dispute: { ...DISPUTE, receivedAmount: '-10' } }).problem.message, /负数/);
  assert.match(run({ 主对账id: 'X', billdate: '', 账单日期: '2026-06' }).problem.message, /账单日期无法解析为具体日期/);
});

test('匹配的拒付实际到账金额为负数时不从它取任何值：缺计算字段的行过滤，只缺结算金额的留空、照常计算', () => {
  const dispute = { ...DISPUTE, settlementAmount: '-12', receivedAmount: '-10' };
  const at = (overrides) => run({ 实际到账金额: '-10', ...overrides }, { dispute });
  for (const overrides of [{ billdate: '' }, { billdate: '', 结算金额: '' }, { billdate: '', 结算币种: '', 实际到账金额: '' },
    { 结算币种: '' }, { 实际到账金额: '' }]) {
    const row = at(overrides);
    assert.match(String(row.problem?.message), /为空，匹配的拒付明细实际到账金额为负数（-10），无法判断方向，未自动回填/, JSON.stringify(overrides));
    assert.deepEqual([row.backfills.length, row.values === row.sourceValues], [0, true], '不留半截回填');
  }
  const settlementOnly = at({ 结算金额: '' });
  assert.deepEqual([settlementOnly.problem, settlementOnly.backfills.length, settlementOnly.at('结算金额')], [null, 0, '']);
  // 字段完整，或本行不用结算列、不需要补值时，与拒付金额的正负无关
  for (const overrides of [{}, { 通道名称: 'CITI', billdate: '' }, { billdate: '2026-07-01', 结算币种: '' }]) {
    assert.deepEqual([at(overrides).problem, at(overrides).backfills.length], [null, 0], JSON.stringify(overrides));
  }
});

test('有值但格式不对不自动改，由行映射过滤', () => {
  for (const overrides of [{ billdate: '日期' }, { 结算币种: 'usd' }, { 实际到账金额: 'abc' }]) {
    const row = run(overrides);
    assert.deepEqual([row.backfills.length, row.problem], [0, null], JSON.stringify(overrides));
  }
});

test('主对账id 不是文本单元格时不参与匹配：看不出原编号的过滤，拒付明细里没有同一个数的整数按没匹配上处理', () => {
  const dispute = { ...DISPUTE, mainReconId: '20260612001' };
  for (const type of ['s', 'inlineStr', 'str', undefined]) {
    assert.equal(run({ 主对账id: 'X' }, { matchCellType: type }).problem, null, String(type));
  }
  const at = (value, matchCellType) => run({ 主对账id: value }, { dispute, matchCellType });
  assert.deepEqual([at('20260612001', 's').subject, at('20260612001', 's').problem], ['PPUK', null]);
  assert.equal(at('', 'n').problem, null, '空单元格按没有匹配处理');
  // 数值单元格只存数字本身，Excel 里可能按 000000 等格式显示成另一个编号：有同一个数的拒付时不能认定是它，也不能当作没有
  for (const mainReconId of ['20260612001', '00020260612001']) {
    for (const value of ['20260612001', '20260612001.0', '2.0260612001E+10']) {
      const row = run({ 主对账id: value, 实际到账金额: '' }, { dispute: { ...DISPUTE, mainReconId }, matchCellType: 'n' });
      assert.match(String(row.problem?.message), /存成了数值，拒付明细里有数字相同的编号.*从源系统重新导出/, `${mainReconId} ${value}`);
      assert.deepEqual([row.problem.field, row.dispute, row.backfills.length], ['主对账id', null, 0]);
    }
  }
  for (const value of ['20260612002', '123.0', '1.23E+2', '0', '123456789012345']) {
    const row = at(value, 'n');
    assert.deepEqual([row.subject, row.dispute, row.problem], ['PPHK', null, null], value);
  }
  const asNumber = /从源系统重新导出.*不要在 Excel 里直接改成文本/;
  for (const [value, type, message] of [
    ['1234567890123456', 'n', asNumber], ['1.2345678901234E+18', 'n', asNumber], ['12.5', 'n', asNumber], ['-5', 'n', asNumber], ['20260612', 'd', asNumber],
    // 先转成双精度数就看不出小数和负号了
    ['123456789012345.001', 'n', asNumber], ['1.0000000000000001', 'n', asNumber], ['-0', 'n', asNumber],
    ['#N/A', 'e', /是错误值“#N\/A”/], ['#N/A', 's', /是错误值“#N\/A”/], ['#GETTING_DATA', 's', /是错误值/], ['1', 'b', /是逻辑值（TRUE\/FALSE）/]
  ]) {
    const { problem } = at(value, type);
    assert.equal(problem?.field, '主对账id', `${value} ${type}`);
    assert.match(problem.message, message);
  }
  assert.equal(at('#20260612', 's').problem, null, '以 # 开头的正常文本不受影响');
});

test('主对账id 与空值按 Excel 显示的文字判断：末尾回车（_x000D_）不影响匹配，只有回车的单元格算空', () => {
  for (const key of ['R-1_x000D_', 'R-1_x000d_\n', ' R-1 _x000D__x000A_']) {
    const row = run({ 主对账id: key, 结算币种: '', 实际到账金额: '_x000D_\n', 结算金额: '' });
    assert.deepEqual([row.problem, row.subject, row.filled], [null, 'PPUK', { 结算币种: 'USD', 实际到账金额: '10', 结算金额: '12' }], key);
    assert.equal(row.backfills.find((item) => item.field === '实际到账金额').original, '_x000D_\n', '原值按原文留痕');
  }
  assert.equal(run({ 主对账id: 'R-1_x005F_x000D_' }).subject, 'PPHK', '字面的 _x000D_ 是另一个编号');
  for (const 通道名称 of ['CITI_x000D_', 'CITI_x000d_\n']) {
    const row = run({ 通道名称, 结算币种: '', 实际到账金额: '' });
    assert.deepEqual([row.problem?.field, row.backfills.length], ['通道名称', 0], '不能当成别的通道去补结算列');
  }
});

test('分段设置了格式的文字读不完整：主对账id 不参与匹配，读成空的计算列不回填', () => {
  const partial = (field, overrides = {}) => run(overrides, { cellTypes: { [field]: 'inlineStr-partial' } });
  for (const 主对账id of ['R-1', '1', '']) assert.equal(partial('主对账id', { 主对账id }).problem?.field, '主对账id', 主对账id);
  assert.match(partial('主对账id').problem.message, /分段设置了格式.*另存为/);
  for (const field of ['billdate', '结算币种', '实际到账金额']) assert.equal(partial(field, { [field]: '' }).problem?.field, field, field);
});

test('结算金额有内容但读不出来时不补、不留回填记录，照常计算；公式算出的空文本仍按空值补', () => {
  const at = (type, 结算金额) => run({ 结算金额 }, { cellTypes: { 结算金额: type } });
  for (const [type, value] of [['formula-uncached', ''], ['inlineStr-partial', ' '], ['inlineStr-partial', '']]) {
    const row = at(type, value);
    assert.deepEqual([row.problem, row.backfills.length, row.at('结算金额'), row.subject], [null, 0, value, 'PPUK'], `${type} ${JSON.stringify(value)}`);
  }
  assert.deepEqual([at('str', '').filled, at('inlineStr-partial', '900').backfills.length], [{ 结算金额: '12' }, 0]);
});

test('只读到一段的文字不参与计算，也不作回填来源；本行用不到的列不拦', () => {
  const late = { billdate: '2026-07-02' };
  const citi = { 通道名称: 'CITI', billdate: '', 结算币种: '', 实际到账金额: '' };
  const empty = { 主对账id: 'X', 结算币种: '', 实际到账金额: '' };
  const cases = [
    ['通道名称', { 通道名称: 'TI' }], ['billdate', {}], ['结算币种', {}], ['实际到账金额', {}],
    ['清算币种', late], ['清算金额', late], ['交易币种', citi], ['交易金额', citi],
    ['清算币种', empty], ['清算金额', empty], ['账单日期', { 主对账id: 'X', billdate: '' }],
    // 每一行都按账单日期核对账期，不管 billdate 有没有值、是不是 CITI
    ['账单日期', {}], ['账单日期', { billdate: '' }], ['账单日期', citi],
    // 只有 billdate 为空：补上之后用到的那一组同样要核对
    ['实际到账金额', { 主对账id: 'X', billdate: '' }]
  ];
  for (const [field, overrides] of cases) {
    const row = run(overrides, { cellTypes: { [field]: 'inlineStr-partial' } });
    assert.deepEqual([row.problem?.field, row.backfills.length, row.values === row.sourceValues], [field, 0, true], `${field} ${JSON.stringify(overrides)}`);
  }
  for (const [field, overrides] of [['清算金额', {}], ['交易金额', {}], ['实际到账金额', late], ['实际到账金额', citi],
    ['清算金额', { 结算币种: '', 实际到账金额: '' }]]) {
    assert.equal(run(overrides, { cellTypes: { [field]: 'inlineStr-partial' } }).problem, null, `${field} ${JSON.stringify(overrides)}`);
  }
});

test('通道名称是错误值或逻辑值时不知道该用哪一组币种金额：需要补值的行过滤，字段完整的行照旧', () => {
  for (const [通道名称, type] of [['#N/A', 'e'], ['#N/A', 's'], ['1', 'b']]) {
    const at = (overrides) => run({ 通道名称, ...overrides }, { cellTypes: { 通道名称: type } });
    for (const overrides of [{ billdate: '' }, { 主对账id: 'X', billdate: '' }, { 结算币种: '', 实际到账金额: '' }]) {
      const row = at(overrides);
      assert.match(row.problem?.message || '', /不是有效的通道名称.*未自动回填/, JSON.stringify([通道名称, type, overrides]));
      assert.equal(row.backfills.length, 0);
    }
    assert.equal(at({}).problem, null);
    assert.deepEqual([at({ 结算金额: '' }).problem, at({ 结算金额: '' }).backfills.length], [null, 0], '结算金额也不补');
  }
  for (const 通道名称 of ['#N/A\u200b', '\u200b', '#N/A_x000d_', '#n/a']) {
    for (const overrides of [{ billdate: '' }, { 主对账id: 'X', 结算币种: '', 实际到账金额: '' }]) {
      const row = run({ 通道名称, ...overrides });
      assert.match(row.problem?.message || '', /不是有效的通道名称/, JSON.stringify([通道名称, overrides]));
      assert.equal(row.backfills.length, 0);
    }
  }
});

test('主对账id 中间带换行等控制字符时过滤，不当成另一个编号填 PPHK', () => {
  for (const key of ['R-\n1', 'R-_x000d_1', 'R-\u00001', 'R-\u20281']) {
    const row = run({ 主对账id: key, 结算币种: '', 实际到账金额: '' });
    assert.deepEqual([row.problem?.field, row.backfills.length], ['主对账id', 0], JSON.stringify(key));
    assert.match(row.problem.message, /中间带有换行等看不见的字符/);
  }
});

test('共享字符串读取时已还原过转义，字面的 _x000D_ 不再当成回车', () => {
  const at = (cellType) => run({ 主对账id: 'R-1_x000D_' }, { cellTypes: { 主对账id: cellType } });
  assert.equal(at('s').subject, 'PPHK');
  for (const cellType of ['str', 'inlineStr', undefined]) assert.equal(at(cellType).subject, 'PPUK', String(cellType));
});

test('清算金额是逻辑值时不当成 1 去回填', () => {
  const row = run({ 主对账id: 'X', 结算币种: '', 实际到账金额: '', 清算金额: '1' }, { cellTypes: { 清算金额: 'b' } });
  assert.deepEqual([row.problem?.field, row.backfills.length], ['清算金额', 0]);
});

test('零宽空格、变体选择符等看不见的字符不影响匹配、判空和 CITI 判断', () => {
  for (const hidden of ['\u200b', '\u200e', '\u2060', '\u2066', '\ufeff', '\u00ad', '\ufe0f', '\u034f']) {
    const label = hidden.charCodeAt(0).toString(16);
    for (const key of [`R-1${hidden}`, `${hidden}R-1`, `R${hidden}-1`]) {
      const row = run({ 主对账id: key, 结算币种: hidden, 实际到账金额: '' });
      assert.deepEqual([row.subject, row.filled], ['PPUK', { 结算币种: 'USD', 实际到账金额: '10' }], label);
    }
    // U+FEFF 在首尾时 trim 会去掉，仍按 CITI 处理（不需要 billdate）
    assert.equal(run({ 通道名称: `CITI${hidden}`, billdate: '' }).problem?.field, hidden === '\ufeff' ? undefined : '通道名称', label);
  }
});

test('没匹配上时不存在的账单日期不滚入下月去补 billdate', () => {
  const row = run({ 主对账id: 'X', billdate: '', 账单日期: '06/31/2026' }, { targetMonth: '2026-07' });
  assert.deepEqual([row.problem?.field, row.backfills.length], ['billdate', 0]);
  for (const 账单日期 of ['2026-06-12 08:05:09 +0800', '2026-06-12 08:05:09 +08:00', '2026-06-12 08:05:09 UTC', '2026-06-12 08:05 Z']) {
    assert.equal(run({ 主对账id: 'X', billdate: '', 账单日期 }).at('billdate'), '2026-06-12', `时间与时区之间有空格：${账单日期}`);
  }
});

test('没有计算结果的公式不是空值：主对账id 不填 PPHK，参与计算的列不回填', () => {
  const uncached = (field, overrides = {}) => run({ [field]: '', ...overrides }, { cellTypes: { [field]: 'formula-uncached' } });
  const key = uncached('主对账id');
  assert.deepEqual([key.problem?.field, key.backfills.length], ['主对账id', 0]);
  assert.match(key.problem.message, /是没有计算结果的公式.*重新计算并保存/);
  assert.equal(uncached('主对账id', { 通道名称: 'CITI' }).problem?.field, '主对账id', 'CITI 不回填，但主体同样取决于主对账id');
  for (const 主对账id of ['R-1', 'X']) {
    for (const field of ['billdate', '结算币种', '实际到账金额']) {
      const row = uncached(field, { 主对账id });
      assert.deepEqual([row.problem?.field, row.backfills.length, row.values === row.sourceValues], [field, 0, true], `${主对账id} ${field}`);
    }
  }
  assert.equal(uncached('实际到账金额', { billdate: '2026-07-01' }).problem, null, '不参与本行计算的列不拦');
  assert.deepEqual([uncached('结算金额').problem, uncached('结算金额').backfills.length], [null, 0], '结算金额不参与计算：不拦，也不补');
});

test('结算金额仅在币种与到账金额都和拒付一致时补', () => {
  assert.deepEqual(run({ 结算金额: '' }).filled, { 结算金额: '12' });
  assert.equal(run({ 结算金额: '', 实际到账金额: '9' }).backfills.length, 0);
  assert.equal(run({ 结算金额: '', 结算币种: 'EUR' }).backfills.length, 0);
});
