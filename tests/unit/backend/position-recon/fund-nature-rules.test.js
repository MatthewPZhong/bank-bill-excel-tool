'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const XLSX = require('xlsx');

const BASE = '../../../../src/backend/position-recon/fund-nature';
const D = require(`${BASE}/definitions`);
const { classifyType, skipOptions, canonicalType, typeKey, DIRECTION, FAMILIES } = require(`${BASE}/fund-types`);
const { roundSignificant, comparableAmount, currencyKey, directionOf, bankColumns } = require(`${BASE}/values`);
const { buildChannelIndex, mappingRowOf, OWNER } = require(`${BASE}/channels`);
const { orderColumns, judgeOrder, combineOrders } = require(`${BASE}/orders`);
const { buildAccountIndex, judgeAccounts } = require(`${BASE}/accounts`);
const { normalizeConfig, parseStoredConfig, compileConfig, defaultConfig } = require(`${BASE}/config`);
const { decideFlow, isUnjudged, REASON, REASON_LABELS } = require(`${BASE}/decide`);
const { parseAdjustments } = require(`${BASE}/adjustments`);
const { num, bankRow, mappingRow, inboundRow, outboundRow, payoutRow } = require('../../../helpers/position-fund-nature');

const ASSET_DIR = path.join(__dirname, '../../../../assets');
function templateHeaders(relPath) {
  const workbook = XLSX.readFile(path.join(ASSET_DIR, relPath));
  return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, defval: '' })[0].map(String);
}

test('内置表头与随包模板逐列一致', () => {
  const own = (name) => templateHeaders(`平盘对账数据处理/${name}.xlsx`);
  assert.deepEqual(own('换汇渠道映射配置'), [...D.MAPPING_HEADERS]);
  assert.deepEqual(own('网关原始调拨订单'), [...D.TRANSFER_HEADERS]);
  assert.deepEqual(own('网关原始入账订单'), [...D.INBOUND_HEADERS]);
  assert.deepEqual(own('网关原始出账订单'), [...D.OUTBOUND_HEADERS]);
  assert.deepEqual(own('中台出金全量信息表'), [...D.PAYOUT_HEADERS]);
  assert.equal(D.BANK_HEADERS.length, 46);
  assert.equal(D.PAYOUT_HEADERS.length, 32);
});

test('FundType：两套写法都认，写出用资金对账的写法；带 &FX 却不认识的单独标出', () => {
  const read = (value) => { const { family, state } = classifyType(value); return [family && family.key, state]; };
  assert.deepEqual(read('FundTransfer-in'), ['transfer-in', 'plain']);
  for (const value of ['Fundtransfer-in&FX', 'FundTransfer-in&FX', ' fundtransfer-in & fx ', 'Fundtransfer-in&FX-split']) assert.deepEqual(read(value), ['transfer-in', 'fx'], value);
  assert.deepEqual(read('AchReturn&FX'), ['ach-return', 'fx']);
  assert.deepEqual(read('Ach Return&FX'), ['ach-return', 'fx']);
  assert.deepEqual(read('WireReturn&FX'), ['wire-return', 'fx']);
  assert.deepEqual(read('FX-buy'), ['fx-buy', 'fx']);
  assert.deepEqual(read('Payment&FX'), [null, 'unknown-fx']);
  for (const value of ['HX-in', 'InternelFundTransfer-in', '', null]) assert.deepEqual(read(value), [null, 'other']);
  assert.equal(canonicalType('wire return&fx'), 'WireReturn&FX');
  assert.equal(canonicalType('hx-IN', ['HX-in']), 'HX-in');
  assert.equal(canonicalType('不存在', ['HX-in']), null);
  assert.equal(canonicalType('', ['']), null);
  assert.equal(new Set(FAMILIES.flatMap((item) => [item.plain, item.fx, ...item.extraFx].filter(Boolean).map(typeKey))).size, FAMILIES.flatMap((item) => [item.plain, item.fx, ...item.extraFx].filter(Boolean)).length,
    '各写法互不相同');
});

test('不校验下拉的选项：同一个值的两种写法合成一项，调拨类不列出', () => {
  const options = skipOptions(['Inbound', 'Outbound', 'FundTransfer-in', 'HX-in', 'hx-in', '']);
  assert.ok(options.includes('Inbound&FX') && options.includes('Test') && options.includes('FX-sell') && options.includes('HX-in'));
  assert.equal(options.filter((item) => typeKey(item) === 'outbound').length, 1);
  assert.ok(options.includes('outbound'));
  assert.ok(!options.some((item) => typeKey(item).startsWith('fundtransfer')));
  assert.equal(new Set(options.map(typeKey)).size, options.length);
});

test('金额：数值单元格先取 15 位有效数字，写成文本的按所写的全部数位', () => {
  for (const [lexical, expected] of [['1.1000000000000001', '1.1'], ['0.30000000000000004', '0.3'], ['2.6749999999999998', '2.675'], ['999999999999999.9', '1000000000000000'],
    ['-12345678901234567', '-12345678901234600'], ['99.999999999999999', '100'], ['0.000123456789012345678', '0.000123456789012346'], ['7800', '7800'], ['0', '0']]) {
    assert.equal(roundSignificant(lexical), expected, lexical);
    assert.equal(comparableAmount({ v: Number(lexical), f: null, t: lexical }), expected);
  }
  assert.equal(comparableAmount('1.1000000000000001'), '1.1000000000000001');
  assert.equal(comparableAmount('1,234.50'), '1234.5');
  assert.equal(comparableAmount('abc'), null);
  assert.equal(comparableAmount(null), null);
});

test('借贷方向：一列非 0、另一列为空或 0；金额取绝对值；手续费另算', () => {
  const read = (credit, debit) => { const { direction, amount } = directionOf(credit, debit); return [direction, amount]; };
  assert.deepEqual(read(num(5), null), [DIRECTION.CREDIT, '5']);
  assert.deepEqual(read(num(-5), num(0)), [DIRECTION.CREDIT, '5']);
  assert.deepEqual(read('', num(5)), [DIRECTION.DEBIT, '5']);
  assert.deepEqual(read(num(1), num(5)), [DIRECTION.DEBIT_ONLY_KNOWN, null]);
  assert.deepEqual(read('n/a', num(5)), [DIRECTION.DEBIT_ONLY_KNOWN, null]);
  assert.deepEqual(read(num(0), num(0)), [DIRECTION.UNKNOWN, null]);
  assert.deepEqual(read('n/a', null), [DIRECTION.UNKNOWN, null]);
  const columns = (values) => { const { amount, amountWithFee } = bankColumns(bankRow(values)); return [amount, amountWithFee]; };
  assert.deepEqual(columns({ credit: 995, fee: 5 }), ['995', '1000']);
  assert.deepEqual(columns({ credit: 995, fee: 0 }), ['995', null]);
  assert.deepEqual(columns({ credit: 995, fee: -5 }), ['995', '990']);
  assert.deepEqual([columns({ credit: 5, fee: -10 }), columns({ credit: 5, fee: 'abc' })], [['5', ''], ['5', '']], '有手续费但不能用');
  assert.deepEqual(columns({ credit: 995 }), ['995', null]);
  assert.equal(currencyKey(' cnh '), 'CNY');
  assert.equal(currencyKey('cny'), 'CNY');
});

test('渠道归属：只看启用的清结算渠道映射；两段分别比、不分大小写；对应两个换汇渠道算冲突', () => {
  const rows = [mappingRow({ bank: 'HSBC', region: 'SG', fx: 'FX-A' }), mappingRow({ bank: 'HSBC', region: 'SG', fx: 'FX-A' }), mappingRow({ bank: 'UBS', region: 'LU', fx: 'FX-B' }),
    mappingRow({ bank: 'DB', region: 'US', fx: 'FX-Z' }), mappingRow({ bank: 'SCB', region: 'GB', fx: 'FX-A' }), mappingRow({ bank: 'SCB', region: 'GB', fx: 'FX-B' }),
    mappingRow({ bank: 'BNP', region: 'AU', fx: 'FX-B' }), mappingRow({ bank: 'BNP', region: 'AU', fx: 'FX-Z' }),
    mappingRow({ bank: 'JPM', region: 'US', fx: 'FX-A', status: '停用' }), mappingRow({ bank: 'JPM', region: 'US', fx: 'FX-A', type: '业务侧渠道映射' })];
  const index = buildChannelIndex({ mapping: rows.map(mappingRowOf).filter(Boolean), assigned: ['FX-A', 'FX-B', 'FX-C'], mine: ['FX-A', 'FX-C'] });
  const read = (name, region) => { const { owner, fxChannel, inScope } = index.resolve(name, region); return [owner, fxChannel, inScope]; };
  assert.deepEqual(read(' hsbc ', 'sg'), [OWNER.MINE, 'FX-A', true]);
  assert.deepEqual(read('UBS', 'LU'), [OWNER.OTHER, 'FX-B', false]);
  assert.deepEqual(read('DB', 'US'), [OWNER.NOBODY, 'FX-Z', false]);
  assert.deepEqual(read('SCB', 'GB'), [OWNER.CONFLICT, '', true]);
  assert.deepEqual(read('BNP', 'AU'), [OWNER.CONFLICT, '', false]);
  assert.deepEqual(read('JPM', 'US'), [OWNER.UNMAPPED, '', false]);
  assert.deepEqual(read('HSBC', 'S G'), [OWNER.UNMAPPED, '', false]);
  assert.deepEqual(index.withoutMapping, ['FX-C']);
});

const flowOf = (familyKey, currencyText, merchantId = 'NET001') => ({ familyKey, currencyText, merchantId });
const judge = (kind, flow, cells) => { const { kind: conclusion, reason } = judgeOrder(kind, flow, orderColumns(kind, cells).fields); return reason ? `${conclusion}:${reason}` : conclusion; };

test('网关入账：类型、大账号须相符；三个币种相同为不换汇，原出金币种不同为换汇', () => {
  const read = (flow, values) => judge('inbound', flow, inboundRow({ recon: 'R1', ...values }));
  assert.equal(read(flowOf('inbound', 'USD'), {}), 'plain');
  assert.equal(read(flowOf('inbound', 'CNH'), { currency: 'CNY', origin: 'CNH' }), 'plain');
  assert.equal(read(flowOf('inbound', 'USD'), { origin: 'HKD' }), 'fx');
  assert.equal(read(flowOf('inbound', 'USD'), { origin: '' }), 'pending:undetermined');
  assert.equal(read(flowOf('inbound', 'USD'), { currency: 'HKD', origin: 'USD' }), 'pending:undetermined');
  assert.equal(read(flowOf('inbound', 'USD'), { type: 'WireReturn' }), 'none:type');
  assert.equal(read(flowOf('wire-return', 'USD'), { type: 'WireReturn' }), 'plain');
  assert.equal(read(flowOf('wire-return', 'USD'), {}), 'none:type');
  assert.equal(read(flowOf('inbound', 'USD', 'NET002'), {}), 'none:merchant');
  assert.equal(read(flowOf('inbound', 'USD', ''), {}), 'pending:merchant-empty');
  assert.equal(read(flowOf('inbound', 'USD'), { merchant: '' }), 'pending:merchant-empty');
});

test('网关出账：订单币种或原始币种不同为换汇；全部一致且没有冲突才算不换汇', () => {
  const read = (values, flow = flowOf('outbound', 'USD')) => judge('outbound', flow, outboundRow({ recon: 'R1', ...values }));
  assert.equal(read({}), 'plain');
  assert.equal(read({ debit: 'USD', settle: 'usd', diff: 0 }), 'plain');
  assert.equal(read({ currency: 'HKD' }), 'fx');
  assert.equal(read({ origin: 'HKD' }), 'fx');
  assert.equal(read({ origin: 'HKD', originAmount: 0 }), 'pending:undetermined');
  assert.equal(read({ origin: 'HKD', originAmount: null }), 'pending:undetermined');
  assert.equal(read({ origin: '' }), 'pending:undetermined');
  assert.equal(read({ debit: 'HKD' }), 'pending:undetermined');
  assert.equal(read({ settle: 'HKD' }), 'pending:undetermined');
  assert.equal(read({ diff: 0.01 }), 'pending:undetermined');
  assert.deepEqual([read({ currency: '' }), read({}, flowOf('outbound', ''))], Array(2).fill('pending:undetermined'), '订单或银行的币种为空');
  assert.equal(read({ type: 'AchReturn' }), 'none:type');
  assert.equal(read({ type: '' }), 'none:type');
  assert.equal(read({ type: 'AchReturn' }, flowOf('ach-return', 'USD')), 'plain');
  assert.equal(read({}, flowOf('ach-return', 'USD')), 'none:type');
  assert.equal(read({ merchant: 'NET009' }), 'none:merchant');
});

test('中台出金：付款成功的才核对，看源币种与目标币种', () => {
  const read = (values) => judge('payout', flowOf('test', 'USD'), payoutRow({ recon: 'R1', ...values }));
  assert.equal(read({}), 'plain');
  assert.equal(read({ target: 'HKD' }), 'fx');
  assert.equal(read({ source: 'HKD', target: 'USD' }), 'pending:undetermined');
  assert.equal(read({ source: '' }), 'pending:undetermined');
  assert.equal(read({ status: '付款失败', target: 'HKD' }), 'pending:payout-status');
});

test('一行流水对几张订单：结论一致才采用；类型不同的不算；都不是这一行的按没找到，写明原因', () => {
  const flow = flowOf('inbound', 'USD');
  const match = (values, extra = {}) => ({ ...orderColumns('inbound', inboundRow({ recon: 'R1', ...values })), flows: 1, mixed: false, ...extra });
  const read = (matches) => combineOrders('inbound', flow, matches);
  assert.equal(read([]).kind, 'none');
  assert.equal(read([match({ origin: 'HKD' })]).kind, 'fx');
  const two = read([match({ origin: 'HKD' }), match({ origin: 'EUR', no: 'X2' })]);
  assert.equal(two.kind, 'fx');
  assert.match(two.text, /共 2 张单/);
  assert.equal(read([match({ origin: 'HKD' }), match({ no: 'X2' })]).reason, 'orders-disagree');
  const unclear = read([match({ origin: 'HKD' }), match({ origin: '', no: 'X2' })]);
  assert.deepEqual([unclear.reason, /对上订单 X2（共 2 张单），/.test(unclear.text)], ['undetermined', true], '有一张判不出的，原因写那一张');
  assert.equal(read([match({}), match({ type: 'WireReturn', no: 'X2' })]).kind, 'plain');
  const others = read([match({ type: 'WireReturn' }), match({ merchant: 'NET9' })]);
  assert.equal(others.kind, 'none');
  assert.match(others.text, /对上的 2 张单都不是这一行的/);
  assert.equal(read([match({ origin: 'HKD' }, { flows: 3, mixed: true })]).reason, 'flows-disagree');
  assert.match(read([match({ origin: 'HKD' }, { flows: 3 })]).text, /对上 3 行流水，结论一致/);
});

const account = (bankNo, nature, currency, extra = {}) => ({ bankNo, systemNo: '', status: '正常', nature, currency, ...extra });
test('账户类：一个自有账户加一个非自有账户，币种不同为换汇', () => {
  const index = buildAccountIndex([account('100200300', '自有', 'USD'), account('555666777', '客资', 'HKD'), account('555666888', '客资', 'USD', { systemNo: 'SYS-9' }),
    account('999000111', '自有', 'USD', { status: '停用' })]);
  const read = (...fields) => judgeAccounts(index, fields).kind;
  assert.equal(read('AC 100200300 / X', '555666777', ''), 'fx');
  assert.equal(read('100200300', 'ref SYS-9', ''), 'plain');
  assert.equal(read('100200300', '', ''), 'none');
  assert.equal(read('', '555666777', ''), 'none');
  assert.equal(read('999000111', '555666777', ''), 'none', '停用的账户不算');
  assert.equal(read('100200300', '555666777', '555666888'), 'pending', '两个非自有账户');
  assert.equal(read('100200300 555666777', '', ''), 'none', '与自有账户同一个字段里的不算');
  const conflicted = buildAccountIndex([account('100200300', '自有', 'USD'), account('100200300', '自有', 'HKD'), account('555666777', '客资', 'HKD')]);
  assert.equal(judgeAccounts(conflicted, ['100200300', '555666777', '']).kind, 'pending', '自有账户币种不唯一');
  const mixedNature = buildAccountIndex([account('1002', '自有', 'USD', { systemNo: 'S1' }), account('1003', '客资', 'USD', { systemNo: 'S1' }), account('5556', '客资', 'HKD')]);
  assert.match(judgeAccounts(mixedNature, ['1002', '5556', '']).text, /账户性质不唯一/, '系统账号相同的并成一组');
  const sameCurrency = buildAccountIndex([account('1002003', '自有', 'CNY'), account('1002003', '自有', 'CNH'), account('5556667', '客资', 'CNH')]);
  assert.equal(judgeAccounts(sameCurrency, ['1002003', '5556667', '']).kind, 'plain', 'CNY 与 CNH 相同');
  assert.equal(judgeAccounts(buildAccountIndex([account('1002003', '自有', 'CNY'), account('5556667', '客资', 'CNH')]), ['1002003', '5556667', '']).kind, 'plain', '两边各写一种');
  const unsure = judgeAccounts(buildAccountIndex([account('1002003', '自有', 'USD'), account('5556667', '客资', 'USD'), account('5556667', '客资', 'HKD')]), ['1002003', '5556667', '']);
  assert.deepEqual([unsure.kind, /非自有账户 5556667 币种不唯一/.test(unsure.text)], ['pending', true]);
});

test('账户类：账号互相包含时只算最长的；写的是停用账户，不当成账号更短的另一个账户', () => {
  // 主账号 7950001，另有以它开头的虚拟账号。
  const nested = [account('7950001', '自有', 'USD'), account('7950001001', '客资', 'HKD'), account('7950001002', '自有', 'USD')];
  const read = (rows, ...fields) => judgeAccounts(buildAccountIndex(rows), fields);
  const others = read(nested, '7950001', 'AC7950001001', '');
  assert.deepEqual([others.kind, /自有账户 7950001（自有，USD）、非自有账户 7950001001（客资，HKD）/.test(others.text)], ['fx', true], '对方写的虚拟账号里不再命中主账号');
  assert.match(read(nested, '7950001002', '7950001001', '').text, /自有账户 7950001002（自有，USD）、非自有账户 7950001001/, '自己写的是另一个更长的账号');
  assert.equal(read(nested, '7950001 / 7950001002', '7950001001', '').kind, 'pending', '两个都单独写出来的，两个都算');
  // 长账号停用了：不能当成主账号，更不能因此判出结论。
  const closed = [account('7950001', '自有', 'USD'), account('7950001001', '自有', 'HKD', { status: '停用' }), account('555666777', '客资', 'HKD')];
  assert.deepEqual([read(closed, '7950001001', '555666777', '').kind, read(closed, '7950001', '555666777', '').kind], ['none', 'fx']);
  // 同一个账号既有停用的、又有正常的，按正常的算。
  assert.equal(read([...closed, account('7950001001', '自有', 'HKD')], '7950001001', '555666777', '').kind, 'plain');
});

test('配置：校验、规范化与读回；调拨类不能设为不校验', () => {
  assert.deepEqual(normalizeConfig(null), defaultConfig());
  const config = normalizeConfig({ skipCheck: { enabled: true, types: [' Inbound ', 'inbound', 'WireReturn&FX'] },
    customRules: [{ conditions: [{ field: 'Payment Detail', operator: '包含', value: ' FX ' }], conclusion: 'fx' }] });
  assert.deepEqual(config.skipCheck, { enabled: true, types: ['Inbound', 'WireReturn&FX'] });
  assert.deepEqual([true, false].map((enabled) => compileConfig(normalizeConfig({ skipCheck: { enabled, types: ['Inbound'] } })).skip.size), [1, 0], '没有勾选的，选了什么都照样校验');
  assert.equal(config.customRules[0].conditions[0].value, 'FX');
  assert.deepEqual(parseStoredConfig(JSON.stringify(config)), config);
  const rule = (conditions, conclusion = 'fx') => ({ customRules: [{ conditions, conclusion }] });
  for (const [raw, message] of [
    [{ skipCheck: { enabled: true, types: [] } }, /请选择 FundType/], [{ skipCheck: { enabled: false, types: ['Fundtransfer-in&FX'] } }, /调拨类始终校验/],
    [{ customRules: [{ conditions: [], conclusion: 'fx' }] }, /没有条件/], [rule([{ field: 'Payment Detail', operator: '包含', value: '' }]), /填写内容/],
    [rule([{ field: '不存在', operator: '等于', value: '1' }]), /字段不存在/], [rule([{ field: 'BizId', operator: '大于', value: '1' }]), /比较方式无效/],
    [rule([{ field: 'BizId', operator: '等于', value: '1' }], ''), /请选择结论/], ['x', /格式不正确/]]) {
    assert.throws(() => normalizeConfig(raw), (error) => error.code === 'POSITION_RECON_CONFIG_INVALID' && message.test(error.message), String(message));
  }
  assert.throws(() => parseStoredConfig('{"skipCheck":{"enabled":false}}'), /不完整/);
  assert.throws(() => parseStoredConfig('{'), /无法读取/);
});

test('自定义规则：一组内全部满足才算；金额按数值、币种不分大小写、填的值按字面比', () => {
  const compile = (...groups) => compileConfig(normalizeConfig({ customRules: groups.map(([conclusion, ...conditions]) => ({ conclusion,
    conditions: conditions.map(([field, operator, value]) => ({ field, operator, value })) })) }));
  const row = bankRow({ currency: 'cnh', credit: 1234.5, 'Payment Detail': 'FX deal 77' });
  assert.deepEqual(compile(['fx', ['Payment Detail', '包含', 'FX']]).match(row), { conclusion: 'fx', groups: [1] });
  assert.equal(compile(['fx', ['Payment Detail', '包含', 'fx']]).match(row), null, '文字区分大小写');
  assert.deepEqual(compile(['no-fx', ['Credit Amount', '等于', '1,234.50'], ['Currency', '等于', 'CNH']]).match(row), { conclusion: 'no-fx', groups: [1] });
  assert.equal(compile(['fx', ['Currency', '等于', 'CNY']]).match(row), null, 'CNY 不命中 CNH');
  assert.equal(compile(['fx', ['Payment Detail', '包含', 'FX'], ['Currency', '等于', 'USD']]).match(row), null);
  assert.deepEqual(compile(['fx', ['Payment Detail', '包含', 'FX']], ['no-fx', ['Payment Detail', '包含', 'deal']]).match(row), { conclusion: 'conflict', groups: [1, 2] });
  assert.equal(compile(['fx', ['Remark-BU', '包含', 'x']]).match(row), null, '空单元格不成立');
  // Excel 另存后多出来的尾差不影响按数值比；写成文本的按所写的数位。
  const tail = (cell) => compile(['fx', ['Credit Amount', '等于', '8.2']]).match(bankRow({ 'Credit Amount': cell }));
  assert.deepEqual([tail({ v: 8.2, f: null, t: '8.1999999999999993' }), tail('8.1999999999999993')], [{ conclusion: 'fx', groups: [1] }, null]);
});

// —— 去向 ——
const mineChannel = { owner: OWNER.MINE, fxChannel: 'FX-A', fxChannels: ['FX-A'], label: 'HSBC-SG' };
const conflictChannel = { owner: OWNER.CONFLICT, fxChannel: '', fxChannels: ['FX-A', 'FX-B'], label: 'SCB-GB' };
function decide(fundType, { fx = '', direction = DIRECTION.CREDIT, skip = false, owner = mineChannel, transfer, evidence, rule = null, outside = false } = {}) {
  const outcome = decideFlow({ flow: { type: classifyType(fundType), fundType, direction, fxChannel: fx, skip }, owner, transfer, outside,
    evidence: () => { if (!evidence) throw new Error('这一行不该去查订单'); return { reason: '', text: '依据', ...evidence }; }, rules: () => rule });
  return outcome;
}
const brief = (...args) => { const { outcome, reason, newType, newFx } = decide(...args); return [outcome, reason, newType, newFx]; };
const RULE = (conclusion) => ({ conclusion, groups: [1] });

test('去向·订单有结论：换汇填本渠道，不换汇清空，已有渠道不同的待确认', () => {
  const fx = { evidence: { kind: 'fx' } };
  const plain = { evidence: { kind: 'plain' } };
  assert.deepEqual(brief('Inbound', fx), ['changed', '', 'Inbound&FX', 'FX-A']);
  assert.deepEqual(brief('Inbound', { ...fx, fx: 'FX-A' }), ['changed', '', 'Inbound&FX', 'FX-A']);
  assert.deepEqual(brief('Inbound', { ...fx, fx: 'FX-B' }), ['pending', REASON.DIFFERS, 'Inbound&FX', 'FX-A']);
  assert.deepEqual(brief('inbound & fx', fx), ['changed', '', 'inbound & fx', 'FX-A'], '原来就是换汇值的保持原写法');
  assert.deepEqual(brief('Inbound&FX', { ...fx, fx: 'FX-A' })[0], 'verified');
  assert.deepEqual(brief('Inbound&FX', { ...fx, fx: 'FX-B' }), ['pending', REASON.DIFFERS, 'Inbound&FX', 'FX-A']);
  assert.deepEqual(brief('Inbound&FX', { ...plain, fx: 'FX-B' }), ['changed', '', 'Inbound', '']);
  assert.deepEqual(brief('Wire Return', plain)[0], 'verified');
  assert.deepEqual(brief('Inbound', { ...plain, fx: 'FX-A' }), ['pending', REASON.NOT_FX, 'Inbound', '']);
  assert.deepEqual(brief('Inbound', { ...fx, owner: conflictChannel }), ['pending', REASON.MAPPING, 'Inbound&FX', '']);
  assert.deepEqual(brief('Inbound', { ...plain, owner: conflictChannel })[0], 'verified', '不需要填的不受映射冲突影响');
  assert.deepEqual(brief('Ach Return', { ...fx, direction: DIRECTION.DEBIT }), ['changed', '', 'AchReturn&FX', 'FX-A']);
  assert.deepEqual(brief('Inbound', { evidence: { kind: 'pending', reason: REASON.UNDETERMINED } }), ['pending', REASON.UNDETERMINED, '', '']);
});

test('去向·方向不符、不认识的换汇写法待确认；测试付款只要 Debit 不为 0', () => {
  assert.equal(brief('Inbound', { direction: DIRECTION.DEBIT })[1], REASON.DIRECTION);
  assert.equal(brief('outbound', { direction: DIRECTION.UNKNOWN })[1], REASON.DIRECTION);
  assert.equal(brief('outbound', { direction: DIRECTION.DEBIT_ONLY_KNOWN })[1], REASON.DIRECTION);
  assert.equal(brief('Test', { direction: DIRECTION.DEBIT_ONLY_KNOWN, evidence: { kind: 'plain' } })[0], 'verified');
  assert.equal(brief('Test', { direction: DIRECTION.CREDIT })[1], REASON.DIRECTION);
  assert.equal(brief('Payment&FX')[1], REASON.UNKNOWN_TYPE);
  assert.equal(brief('Others', { direction: DIRECTION.UNKNOWN, evidence: { kind: 'fx' } })[0], 'changed', '账户类不看方向');
});

test('去向·FX-buy / FX-sell 填本渠道；不校验的只回填换汇渠道；没有来源的不判定', () => {
  assert.deepEqual(brief('FX-buy'), ['changed', '', 'FX-buy', 'FX-A']);
  assert.deepEqual(brief('FX-sell', { fx: 'FX-A' })[0], 'verified');
  assert.deepEqual(brief('FX-sell', { fx: 'FX-B' })[1], REASON.DIFFERS);
  assert.deepEqual(brief('Inbound', { skip: true })[0], 'none');
  assert.deepEqual(brief('Inbound&FX', { skip: true }), ['changed', '', 'Inbound&FX', 'FX-A']);
  assert.deepEqual(brief('Payment&FX', { skip: true }), ['changed', '', 'Payment&FX', 'FX-A']);
  assert.deepEqual(brief('Inbound', { skip: true, transfer: { matched: true, kind: 'fx', fxChannel: 'FX-A', basis: '' } })[0], 'none', '不校验的不管调拨单');
  for (const type of ['HX-in', '', 'Reversal']) assert.equal(brief(type)[0], 'none', type);
  assert.deepEqual(brief('Reversal&FX'), ['changed', '', 'Reversal&FX', 'FX-A']);
  assert.equal(brief('Reversal&FX', { fx: 'FX-A' })[0], 'verified');
});

test('去向·调拨：发起方是我填付款渠道的，是别人标由发起方回填，不换汇改回普通值', () => {
  const transfer = (kind, extra = {}) => ({ matched: true, mine: kind === 'fx', kind, reason: '', fxChannel: kind === 'plain' ? '' : 'FX-PAY', basis: '调拨单 T1', ...extra });
  assert.deepEqual(brief('FundTransfer-in', { transfer: transfer('fx') }), ['changed', '', 'Fundtransfer-in&FX', 'FX-PAY']);
  assert.deepEqual(brief('FundTransfer-out', { transfer: transfer('fx'), direction: DIRECTION.DEBIT }), ['changed', '', 'Fundtransfer-out&FX', 'FX-PAY']);
  assert.deepEqual(brief('FundTransfer-in', { transfer: transfer('initiator') }), ['initiator', '', 'Fundtransfer-in&FX', 'FX-PAY']);
  assert.deepEqual(brief('Fundtransfer-in&FX', { transfer: transfer('initiator') })[0], 'initiator');
  assert.deepEqual(brief('Fundtransfer-in&FX', { transfer: transfer('initiator'), fx: 'FX-PAY' })[0], 'verified');
  assert.deepEqual(brief('Fundtransfer-in&FX', { transfer: transfer('initiator'), fx: 'FX-A' })[1], REASON.DIFFERS);
  assert.deepEqual(brief('Fundtransfer-in&FX', { transfer: transfer('plain'), fx: 'FX-A' }), ['changed', '', 'FundTransfer-in', '']);
  assert.deepEqual(brief('FundTransfer-in', { transfer: transfer('plain') })[0], 'verified');
  assert.deepEqual(brief('Inbound', { transfer: transfer('fx') }), ['pending', REASON.TYPE, 'Fundtransfer-in&FX', 'FX-PAY']);
  assert.deepEqual(brief('FundTransfer-in', { transfer: transfer('fx'), direction: DIRECTION.DEBIT })[1], REASON.TYPE, '方向与 FundType 相反');
  assert.deepEqual(brief('FundTransfer-in', { transfer: transfer('pending', { reason: REASON.BANK }) })[1], REASON.BANK);
  // 对上了、FundType 又不是调拨的：原因写 FundType 不符；只有渠道核对不了的，先要理清调拨单，写那个。
  assert.deepEqual([REASON.BANK, REASON.ACCOUNT_NAME].map((reason) => brief('Inbound', { transfer: transfer('pending', { reason }) })), [['pending', REASON.TYPE, '', ''], ['pending', REASON.ACCOUNT_NAME, '', '']]);
  // 是调拨单的流水但没对上的：不论 FundType 是不是调拨都待确认，不去查订单（算不算这张单的由 transfers.js 定）。由我回填的收款才有建议值。
  const near = (owed = null) => ({ matched: false, kind: 'pending', reason: REASON.MISMATCH, fxChannel: '', basis: '差 5', owed });
  assert.deepEqual(brief('FundTransfer-in', { transfer: near() }), ['pending', REASON.MISMATCH, '', '']);
  assert.deepEqual(brief('FX-buy', { transfer: near() }), ['pending', REASON.MISMATCH, '', '']);
  assert.equal(decide('FX-buy', { transfer: near() }).basis, '差 5。FundType 是「FX-buy」，不是调拨');
  const owed = (fundType, fxChannel) => decide(fundType, { transfer: near({ text: '由你回填', fxChannel }) });
  for (const [fundType, wanted] of [['FundTransfer-in', 'Fundtransfer-in&FX'], ['fundtransfer-in & fx', 'fundtransfer-in & fx'], ['Inbound', 'Fundtransfer-in&FX'], ['HX-in', 'Fundtransfer-in&FX']]) {
    assert.deepEqual([owed(fundType, 'FX-PAY').newType, owed(fundType, 'FX-PAY').newFx], [wanted, 'FX-PAY'], fundType);
  }
  assert.deepEqual([owed('FundTransfer-in', '').newType, owed('FundTransfer-in', '').newFx, owed('FundTransfer-in', '').basis], ['', '', '差 5。由你回填'], '定不下来的不给建议值');
  // 范围外由我回填的：只看调拨单，设了不校验也一样。
  assert.deepEqual(brief('FundTransfer-in', { transfer: transfer('fx'), outside: true, skip: true }), ['changed', '', 'Fundtransfer-in&FX', 'FX-PAY']);
  assert.deepEqual(brief('Inbound', { transfer: transfer('fx'), outside: true, skip: true })[1], REASON.TYPE);
});

test('去向·没有结论：普通值未命中，换汇值填本渠道；调拨入账不知道发起方待确认', () => {
  const none = { evidence: { kind: 'none', text: '没找到' } };
  assert.deepEqual(brief('Inbound', none), ['missed', '', '', '']);
  assert.deepEqual(brief('Inbound&FX', none), ['changed', '', 'Inbound&FX', 'FX-A']);
  assert.match(decide('Inbound&FX', none).basis, /没找到，按原有 FundType 填/);
  assert.equal(brief('Inbound&FX', { ...none, fx: 'FX-A' })[0], 'missed');
  assert.equal(brief('Inbound&FX', { ...none, fx: 'FX-B' })[1], REASON.DIFFERS);
  assert.equal(brief('FundTransfer-in')[0], 'missed');
  assert.deepEqual(brief('Fundtransfer-in&FX'), ['pending', REASON.NO_TRANSFER, 'Fundtransfer-in&FX', '']);
  assert.equal(brief('Fundtransfer-in&FX', { fx: 'FX-Z' })[0], 'missed');
  assert.deepEqual(brief('Fundtransfer-out&FX', { direction: DIRECTION.DEBIT }), ['changed', '', 'Fundtransfer-out&FX', 'FX-A']);
});

test('去向·自定义规则：只处理没有结论的；与订单相反时以订单为准并标出', () => {
  const none = { evidence: { kind: 'none', text: '没找到' } };
  assert.deepEqual(brief('Inbound', { ...none, rule: RULE('fx') }), ['changed', '', 'Inbound&FX', 'FX-A']);
  assert.deepEqual(brief('Inbound&FX', { ...none, rule: RULE('no-fx'), fx: 'FX-A' }), ['changed', '', 'Inbound', '']);
  assert.equal(brief('Inbound', { ...none, rule: RULE('no-fx') })[0], 'verified');
  assert.equal(brief('Inbound', { ...none, rule: RULE('conflict') })[1], REASON.RULES);
  assert.equal(brief('FundTransfer-in', { rule: RULE('fx') })[1], REASON.NO_TRANSFER);
  const kept = decide('Fundtransfer-in&FX', { rule: RULE('fx'), fx: 'FX-Z' });
  assert.deepEqual([kept.outcome, kept.newType, kept.newFx], ['missed', '', '']);
  assert.match(kept.basis, /；自定义规则第 1 组判为换汇，换汇值和换汇渠道原来就有，不知道发起方，没法判断填得对不对$/);
  assert.deepEqual(brief('Reversal', { rule: RULE('fx') }), ['changed', '', 'Reversal&FX', 'FX-A']);
  assert.equal(brief('HX-in', { rule: RULE('fx') })[1], REASON.RULE_TYPE);
  assert.equal(brief('HX-in', { rule: RULE('no-fx') })[0], 'verified');
  const opposed = decide('Inbound', { evidence: { kind: 'plain' }, rule: RULE('fx') });
  assert.deepEqual([opposed.outcome, opposed.ruleConflict], ['verified', true]);
  const unsure = decide('Inbound', { evidence: { kind: 'plain' }, rule: RULE('conflict') });
  assert.deepEqual([unsure.outcome, unsure.ruleConflict, unsure.basis], ['verified', false, '依据'], '几组规则自己就相反的，不算与订单相反');
  const agreed = decide('Inbound', { evidence: { kind: 'fx' }, rule: RULE('fx') });
  assert.deepEqual([agreed.outcome, agreed.ruleConflict], ['changed', false]);
  assert.match(decide('Inbound', { evidence: { kind: 'fx' }, rule: RULE('no-fx') }).basis, /自定义规则第 1 组的结论相反/);
  // 由别人发起的调拨入账同样标出：等发起方填的、已经填好的都算。
  const theirs = (fundType, conclusion, fx = '') => { const { outcome, ruleConflict } = decide(fundType, { fx, transfer: { matched: true, kind: 'initiator', reason: '', fxChannel: 'FX-PAY', basis: '调拨单 T1' }, rule: RULE(conclusion) }); return [outcome, ruleConflict]; };
  assert.deepEqual([theirs('FundTransfer-in', 'no-fx'), theirs('Fundtransfer-in&FX', 'no-fx', 'FX-PAY'), theirs('FundTransfer-in', 'fx')], [['initiator', true], ['verified', true], ['initiator', false]]);
  assert.equal(brief('Inbound', { skip: true, rule: RULE('fx') })[0], 'none', '不校验的不看自定义规则');
  assert.equal(brief('FX-buy', { rule: RULE('no-fx') })[0], 'changed', 'FX-buy 不看自定义规则');
});

test('去向·自定义规则：对上了订单却判不出是否换汇的仍待确认，规则的结论写进依据并作为建议值', () => {
  const unclear = (fundType, conclusion, extra = {}) => decide(fundType, { evidence: { kind: 'pending', reason: REASON.UNDETERMINED, text: '订单 N1 原始币种为空' }, rule: conclusion && RULE(conclusion), ...extra });
  const seen = ({ outcome, reason, newType, newFx }) => [outcome, reason, newType, newFx];
  const fx = unclear('Inbound', 'fx');
  assert.deepEqual(seen(fx), ['pending', REASON.UNDETERMINED, 'Inbound&FX', 'FX-A']);
  assert.equal(fx.basis, '订单 N1 原始币种为空；自定义规则第 1 组判为换汇，已经对上的不按规则改，供参考');
  assert.deepEqual(seen(unclear('Inbound&FX', 'no-fx', { fx: 'FX-A' })), ['pending', REASON.UNDETERMINED, 'Inbound', '']);
  assert.deepEqual(seen(unclear('Inbound', 'no-fx')), ['pending', REASON.UNDETERMINED, 'Inbound', '']);
  assert.deepEqual(seen(unclear('Inbound', 'fx', { owner: conflictChannel })), ['pending', REASON.UNDETERMINED, 'Inbound&FX', ''], '渠道映射有冲突的不给换汇渠道');
  for (const conclusion of ['conflict', null]) assert.deepEqual([seen(unclear('Inbound', conclusion)), unclear('Inbound', conclusion).basis], [['pending', REASON.UNDETERMINED, '', ''], '订单 N1 原始币种为空']);
});

test('去向·每个待确认原因都有名称；不判定与已核对能事后分清', () => {
  for (const reason of Object.values(REASON)) assert.ok(REASON_LABELS[reason], reason);
  const flow = (type, skip = false) => ({ type: classifyType(type), skip });
  assert.equal(isUnjudged(flow('HX-in'), () => null), true);
  assert.equal(isUnjudged(flow('HX-in'), () => RULE('no-fx')), false);
  assert.equal(isUnjudged(flow('Reversal'), () => null), true);
  assert.equal(isUnjudged(flow('Inbound'), () => null), false);
  assert.equal(isUnjudged(flow('Inbound', true), () => null), true);
  assert.equal(isUnjudged(flow('Inbound&FX', true), () => null), false);
  assert.equal(isUnjudged(flow('FX-buy'), () => null), false);
});

test('回导调整：按 BizId 认行；看不出意图的、填不合格的整份不接受', () => {
  const flows = new Map(Object.entries({
    B1: { src: 0, seq: 2, scope: 0, fundType: 'Inbound', fxChannel: '' }, B2: { src: 0, seq: 3, scope: 0, fundType: 'inbound & fx', fxChannel: '' },
    B3: { src: 0, seq: 4, scope: 0, fundType: 'FundTransfer-in', fxChannel: '' }, B4: { src: 1, seq: 5, scope: 1, fundType: 'FundTransfer-in', fxChannel: '', byMe: true },
    B5: { src: 0, seq: 6, scope: 0, fundType: 'Inbound', fxChannel: 'FX-A' }, B6: { src: 0, seq: 7, scope: 0, fundType: '', fxChannel: '' },
    B7: { src: 0, seq: 8, scope: 0, fundType: 'FundTransfer-in', fxChannel: '', byMe: true }, B8: { src: 0, seq: 9, scope: 0, fundType: 'Payment&FX', fxChannel: '' }
  }));
  const parse = (...rows) => parseAdjustments(rows.map(([bizId, action, fundType, fxChannel], index) => ({ rowNumber: index + 2, bizId, action, fundType, fxChannel })),
    { flowOf: (bizId) => flows.get(bizId) || null, enumValues: ['HX-in'], channels: new Set(['FX-A', 'FX-B']) });
  const ok = parse(['B1', '', 'inbound&fx', 'FX-A'], ['B2', '', 'Inbound&FX', 'FX-B'], ['B3', '由发起方回填', 'FundTransfer-in', ''], ['B4', '', 'fundtransfer-in&fx', 'FX-A'], ['B5', '保持原值', 'x', 'y'], ['B6', '', 'hx-in', '']);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.adjustments.map((item) => [item.bizId, item.outcome, item.newType, item.newFx]), [['B1', 'changed', 'Inbound&FX', 'FX-A'], ['B2', 'changed', 'inbound & fx', 'FX-B'],
    ['B3', 'initiator', 'Fundtransfer-in&FX', ''], ['B4', 'changed', 'Fundtransfer-in&FX', 'FX-A'], ['B5', 'kept', 'Inbound', 'FX-A'], ['B6', 'changed', 'HX-in', '']]);
  for (const [row, message] of [
    [['', '', 'Inbound', ''], /BizId 不能为空/], [['B9', '', 'Inbound', ''], /不在本次运行的范围内/], [['B1', '改', 'Inbound', ''], /处理方式「改」不认识/],
    [['B1', '', 'Inbound', ''], /都与原值相同/], [['B1', '', '', ''], /FundType 不能为空/], [['B1', '', '不存在', ''], /不认识 FundType/], [['B1', '', 'Inbound&FX', ''], /须填 fxChannel/],
    [['B1', '', 'Inbound&FX', 'FX-Q'], /都没有换汇渠道/], [['B5', '', 'Wire Return', 'FX-A'], /fxChannel 须留空/], [['B2', '保持原值', '', ''], /不能保持原值/],
    [['B1', '由发起方回填', '', ''], /只有调拨入账/], [['B4', '由发起方回填', '', ''], /由你作为发起方回填/], [['B7', '由发起方回填', '', ''], /由你作为发起方回填/],
    [['B8', '', 'Payment&FX', 'FX-A'], /不认识 FundType「Payment&FX」/]]) {
    const result = parse(row);
    assert.equal(result.ok, false, String(message));
    assert.match(result.errors[0].message, message);
  }
  assert.match(parse(['B1', '', 'Inbound&FX', 'FX-A'], ['B1', '保持原值', '', '']).errors[0].message, /与第 2 行重复/);
});
