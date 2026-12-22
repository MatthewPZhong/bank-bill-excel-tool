'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const XLSX = require('xlsx');
const definitions = require('../../../../src/backend/position-recon/definitions');
const { encodeCell, textOf, amountOf, dayOf, outputOf } = require('../../../../src/backend/position-recon/cells');
const { normalizeConfig, defaultConfig, compileProfile, extractFeature, ConfigError } = require('../../../../src/backend/position-recon/match-rules');
const { parseAdjustments, applyAdjustments, summarizeAdjustments } = require('../../../../src/backend/position-recon/adjustments');

const { WRITEOFF_HEADERS, HIT } = definitions;
const ASSET_DIR = path.join(__dirname, '../../../../assets/平盘对账数据处理');
function templateHeaders(name) {
  const workbook = XLSX.readFile(path.join(ASSET_DIR, `${name}.xlsx`));
  return XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, defval: '' })[0];
}

test('内置表头与随包模板逐列一致', () => {
  assert.deepEqual(templateHeaders('平盘订单销账表'), [...definitions.WRITEOFF_HEADERS]);
  assert.deepEqual(templateHeaders('差错中心(平盘交易资金流)导出全量表'), [...definitions.WRITEOFF_HEADERS]);
  assert.deepEqual(templateHeaders('平盘交易对账单'), [...definitions.STATEMENT_HEADERS]);
  assert.deepEqual(templateHeaders('账单修复表'), [...definitions.REPAIR_HEADERS]);
  assert.deepEqual(templateHeaders('平盘渠道分工表'), [...definitions.ASSIGNMENT_TEMPLATE_HEADERS]);
  assert.equal(definitions.MATCH_FIELDS.length, 26);
  assert.equal(definitions.batchNo('2026-12', 3), '2026-12v3');
});

const cell = (cellType, values = {}) => ({ columnIndex: 0, cellType, rawLexicalValue: null, decodedSemanticValue: null,
  sourceFormat: 'General', sourceDateSystem: 1900, hasFormula: false, ...values });

test('单元格存取：文本原样，数值保留十进制写法与格式，日期格式数值转成日期文本', () => {
  assert.equal(encodeCell(cell('blank')), null);
  assert.equal(encodeCell(cell('text', { decodedSemanticValue: ' 00123 ' })), ' 00123 ');
  assert.deepEqual(outputOf(' 00123 '), { value: ' 00123 ', numFmt: '@' });
  const amount = encodeCell(cell('number', { rawLexicalValue: '1234.50', sourceFormat: '#,##0.00' }));
  assert.deepEqual(amount, { v: 1234.5, f: '#,##0.00', t: '1234.50' });
  assert.equal(amountOf(amount), '1234.5');
  const plain = encodeCell(cell('number', { rawLexicalValue: '7' }));
  assert.deepEqual(outputOf(plain), { value: 7, numFmt: '0' });
  const date = encodeCell(cell('number', { rawLexicalValue: '46357', sourceFormat: 'yyyy-mm-dd' }));
  assert.equal(textOf(date), '2026-12-01');
  assert.equal(outputOf(date).value, 46357);
  const dateTime = encodeCell(cell('number', { rawLexicalValue: '46357.5', sourceFormat: 'yyyy/m/d h:mm' }));
  assert.equal(textOf(dateTime), '2026-12-01 12:00:00');
  assert.equal(dayOf(dateTime), dayOf('2026-12-01'));
});

test('金额与日期取值：无法确认的值返回 null', () => {
  assert.equal(amountOf('1,000.50'), '1000.5');
  assert.equal(amountOf('-0.00'), '0');
  for (const value of ['', null, 'abc', '1,00', '１００']) assert.equal(amountOf(value), null);
  assert.equal(dayOf('2026/12/1') - dayOf('20261130'), 1);
  assert.equal(dayOf('2026-12-01 23:59:59'), dayOf('2026-12-01'));
  for (const value of ['', '2026-02-30', '12/01/2026', '1899-12-31', '2026-13-01']) assert.equal(dayOf(value), null);
});

test('配置：缺省值与规范化', () => {
  const config = normalizeConfig(undefined);
  assert.deepEqual(config, defaultConfig());
  assert.deepEqual(config.general.backfill, { 平盘交易单: { writeoffType: '交易对冲', linkIdField: '业务主键' },
    渠道账单: { writeoffType: '资金关联销账', linkIdField: '业务主键' } });
  assert.equal(config.general.fuzzy.dateTolerance, null);
  assert.equal(normalizeConfig({ general: { fuzzy: { dateTolerance: ' 3 ' } } }).general.fuzzy.dateTolerance, 3);
  assert.equal(compileProfile(normalizeConfig({ channels: { 'JPM-US': {} } }), 'JPM-US').usesChannelProfile, true);
  assert.equal(compileProfile(config, 'JPM-US').usesChannelProfile, false);
});

test('配置：不合格时给出原因', () => {
  const invalid = (raw, pattern) => assert.throws(() => normalizeConfig(raw), (error) => error instanceof ConfigError && pattern.test(error.message));
  invalid({ general: { backfill: { 平盘交易单: { writeoffType: '资金关联销账' } } } }, /平盘交易单」的销账类型无效/);
  invalid({ general: { backfill: { 渠道账单: { linkIdField: '主对账单号' } } } }, /关联ID 取值无效/);
  invalid({ general: { fuzzy: { dateTolerance: -1 } } }, /日期差额边界/);
  invalid({ general: { fuzzy: { dateTolerance: 1.5 } } }, /日期差额边界/);
  invalid({ general: { precise: { featureValueMatchEnabled: true } } }, /请先设置匹配规则/);
  invalid({ general: { precise: { featureValues: [{ id: '1', name: 'A', sourceField: '不存在', separator: '', length: 3 }] } } }, /取值字段不存在/);
  invalid({ general: { precise: { featureValues: [{ id: '1', name: 'A', sourceField: '备注', separator: 'partial', partialStart: 0 }] } } }, /起始位/);
  invalid({ general: { precise: { featureValues: [{ id: '1', name: 'A', sourceField: '备注', separator: '', length: 3 }],
    featureValueMatchRule: { targetField: '订单号', operator: '不等于', featureValueId: '1' } } } }, /比较方式无效/);
  invalid({ general: { precise: { customRules: [{ conditions: [] }] } } }, /没有条件/);
  invalid({ general: { precise: { customRules: [{ conditions: [{ field: '订单号', operator: '等于', otherField: '' }] }] } } }, /请选择/);
  invalid({ channels: { 'CITI-SG': { fuzzy: { dateTolerance: 'x' } } } }, /换汇渠道「CITI-SG」：日期差额边界/);
});

test('特征值取值：拆分取符合条件的一段，或从第 N 位取到末尾', () => {
  assert.equal(extractFeature('pay REF-AB12345 ok', { separator: 'space', length: null, letterPrefixCount: null, digitsOnly: false, sample: '' }), 'pay');
  assert.equal(extractFeature('x/AB12345/y', { separator: 'slash', length: 7, letterPrefixCount: 2, digitsOnly: true }), 'AB12345');
  assert.equal(extractFeature(' HEDGE-0099 ', { separator: 'partial', partialStart: 7 }), '0099');
  assert.equal(extractFeature('', { separator: 'partial', partialStart: 1 }), '');
});

const adjustRow = (rowNumber, values) => ({ rowNumber, cells: WRITEOFF_HEADERS.map((header) => values[header] ?? null) });
const participants = new Map([['K1', 1], ['K2', 2], ['K3', 3], ['K4', 4]]);

test('调整：按业务主键认行，都填为销账、都空为取消', () => {
  const parsed = parseAdjustments([adjustRow(2, { 业务主键: 'K3', 销账类型: '其他', 关联ID: 'X-1' }), adjustRow(3, { 业务主键: ' K1 ' })], participants);
  assert.deepEqual(parsed, { ok: true, adjustments: [
    { seq: 3, bizKey: 'K3', action: 'set', writeoffType: '其他', linkId: 'X-1' },
    { seq: 1, bizKey: 'K1', action: 'cancel', writeoffType: '', linkId: '' }] });
});

test('调整：任一行不合格整份不接受', () => {
  const parsed = parseAdjustments([adjustRow(2, { 销账类型: '其他', 关联ID: 'X' }), adjustRow(3, { 业务主键: 'K9', 销账类型: '其他', 关联ID: 'X' }),
    adjustRow(4, { 业务主键: 'K1', 销账类型: '其他' }), adjustRow(5, { 业务主键: 'K2', 销账类型: '其他', 关联ID: 'X' }),
    adjustRow(6, { 业务主键: 'K2' })], participants);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.errorCount, 4);
  assert.deepEqual(parsed.errors.map((item) => item.row), [2, 3, 4, 6]);
  assert.match(parsed.errors[3].message, /与第 5 行重复/);
});

test('调整合并：覆盖保留原命中类型，新增为人工调整，取消后不再销账', () => {
  const outcomes = new Map([
    [1, { hit: HIT.PRECISE, pairNo: 1, partnerSeq: 2, writeoffType: '交易对冲', linkId: 'K1' }],
    [2, { hit: HIT.PRECISE, pairNo: 1, partnerSeq: 1, writeoffType: '交易对冲', linkId: 'K1' }]]);
  const adjustments = [{ seq: 1, bizKey: 'K1', action: 'cancel', writeoffType: '', linkId: '' },
    { seq: 2, bizKey: 'K2', action: 'set', writeoffType: '其他', linkId: 'K3' },
    { seq: 3, bizKey: 'K3', action: 'set', writeoffType: '其他', linkId: 'K3' }];
  const final = applyAdjustments(outcomes, adjustments);
  assert.equal(final.has(1), false);
  assert.deepEqual(final.get(2), { hit: HIT.PRECISE, pairNo: 1, writeoffType: '其他', linkId: 'K3', adjusted: true });
  assert.deepEqual(final.get(3), { hit: HIT.MANUAL, pairNo: null, writeoffType: '其他', linkId: 'K3', adjusted: true });
  assert.deepEqual(summarizeAdjustments(outcomes, adjustments), { rows: 3, added: 1, changed: 1, cancelled: 1, unchanged: 0, halfPairs: 0 });
  assert.equal(summarizeAdjustments(outcomes, adjustments.slice(0, 1)).halfPairs, 1);
  assert.deepEqual(applyAdjustments(outcomes, []).get(1), { hit: HIT.PRECISE, pairNo: 1, writeoffType: '交易对冲', linkId: 'K1', adjusted: false });
});
