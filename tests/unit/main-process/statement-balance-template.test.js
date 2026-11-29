'use strict';

// v3.2.24 余额账单模板（spec：changes/v3.2.24/feat/balance-check/spec.md §3.1、§3.4）：保存时的类型判定与字段校验、
// 导入匹配按模板类型分开。取 main.js 中的真实函数（按源码抽取），不抄实现。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const acorn = require('acorn');

const { FileValidationError, normalizeCell } = require('../../../src/backend/file-service');
const { FIXED_FIELD_VALUE_PREFIX, MERCHANT_ID_CURRENCY_ONLY_MARKER } = require('../../../src/backend/file-service/common');
const { BALANCE_TEMPLATE_FIELDS, TEMPLATE_TYPES, normalizeTemplateType } = require('../../../src/backend/database/utils');

const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'main.js'), 'utf8');
const MAIN_AST = acorn.parse(MAIN_SOURCE, { ecmaVersion: 'latest', sourceType: 'script' });

function readTopLevelLiteralConstants() {
  const constants = {};
  MAIN_AST.body.forEach((node) => {
    if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return;
    node.declarations.forEach((declaration) => {
      if (declaration.id.type === 'Identifier' && declaration.init && declaration.init.type === 'Literal') {
        constants[declaration.id.name] = declaration.init.value;
      }
    });
  });
  return constants;
}

function loadMainFunctions(names, deps) {
  const sources = names.map((name) => {
    const node = MAIN_AST.body.find((item) => item.type === 'FunctionDeclaration' && item.id && item.id.name === name);
    if (!node) throw new Error(`未找到 main.js 函数：${name}`);
    return MAIN_SOURCE.slice(node.start, node.end);
  });
  const depNames = Object.keys(deps);
  return Function(...depNames, `${sources.join('\n')}\nreturn { ${names.join(', ')} };`)(...depNames.map((key) => deps[key]));
}

const CONSTANTS = readTopLevelLiteralConstants();
const fns = loadMainFunctions(
  ['resolveSavedTemplateType', 'pickBalanceTemplateMappings', 'validateBalanceTemplateMappings', 'splitTemplatesByType'],
  { ...CONSTANTS, FIXED_FIELD_VALUE_PREFIX, BALANCE_TEMPLATE_FIELDS, TEMPLATE_TYPES, normalizeTemplateType, normalizeCell, FileValidationError }
);

const mapping = (templateField, mappedField) => ({ templateField, mappedField, mappedFields: mappedField ? [mappedField] : [] });
const VALID = [mapping('Balance', '日终余额'), mapping('BillDate', '日期'), mapping('MerchantId', '账户'), mapping('Currency', '币别')];

function rejectedCode(mappings) {
  try {
    fns.validateBalanceTemplateMappings(mappings);
  } catch (error) {
    assert.ok(error instanceof FileValidationError);
    return error.code;
  }
  return null;
}

test('保存后的模板类型：余额账单须在保存后属于渠道；移出渠道回落；未指定时沿用原类型', () => {
  const resolve = (template, requestedType, channelAssignment) => fns.resolveSavedTemplateType({ template, requestedType, channelAssignment });
  const child = { channelId: 7, templateType: 'balance' };
  const standalone = { channelId: null, templateType: 'detail' };
  assert.equal(resolve(standalone, 'balance', { mode: 'join', channelId: 7 }), 'balance');
  assert.equal(resolve(standalone, 'balance', { mode: 'create' }), 'balance');
  assert.equal(resolve(child, 'balance', null), 'balance');
  assert.equal(resolve(child, undefined, null), 'balance', '未指定类型时沿用原类型');
  assert.equal(resolve(child, 'detail', null), 'detail');
  assert.equal(resolve(child, undefined, { mode: 'none' }), 'detail', '移出渠道时回落为明细账单');
  assert.equal(resolve(standalone, undefined, null), 'detail');
  assert.throws(() => resolve(standalone, 'balance', null), (error) => error.code === 'TEMPLATE_TYPE_REQUIRES_CHANNEL');
  assert.throws(() => resolve(child, 'balance', { mode: 'none' }), (error) => error.code === 'TEMPLATE_TYPE_REQUIRES_CHANNEL');
});

test('余额账单模板只保存四个字段的映射', () => {
  const picked = fns.pickBalanceTemplateMappings([...VALID, mapping('Remark', '备注'), mapping('Credit Amount', '收入'),
    mapping('是否拆分/合并明细账单', '是'), mapping(' Currency ', '币别2')]);
  assert.deepEqual(picked.map((item) => normalizeCell(item.templateField)), ['Balance', 'BillDate', 'MerchantId', 'Currency', 'Currency']);
  assert.deepEqual(fns.pickBalanceTemplateMappings(null), []);
});

test('余额账单模板字段校验：四个字段必填，Balance 须取余额列，MerchantId 不支持自己输入', () => {
  const replace = (field, value) => VALID.map((item) => (item.templateField === field ? mapping(field, value) : item));
  assert.equal(rejectedCode(VALID), null);
  assert.equal(rejectedCode(replace('MerchantId', MERCHANT_ID_CURRENCY_ONLY_MARKER)), null, '按币种取大账号可用');
  assert.equal(rejectedCode(replace('Currency', `${FIXED_FIELD_VALUE_PREFIX}Currency=USD`)), null, '固定币种可用');
  for (const field of ['Balance', 'BillDate', 'MerchantId', 'Currency']) {
    assert.equal(rejectedCode(replace(field, '')), 'BALANCE_TEMPLATE_FIELD_REQUIRED', `${field} 留空`);
    assert.equal(rejectedCode(VALID.filter((item) => item.templateField !== field)), 'BALANCE_TEMPLATE_FIELD_REQUIRED', `${field} 缺失`);
  }
  assert.equal(rejectedCode(replace('Balance', CONSTANTS.BALANCE_DISABLED_OPTION)), 'BALANCE_TEMPLATE_FIELD_REQUIRED');
  assert.equal(rejectedCode(replace('Balance', CONSTANTS.BALANCE_CALCULATED_OPTION)), 'BALANCE_TEMPLATE_FIELD_REQUIRED');
  assert.equal(rejectedCode(replace('MerchantId', `${FIXED_FIELD_VALUE_PREFIX}MerchantId=NET001`)), 'BALANCE_TEMPLATE_MERCHANT_ID_UNSUPPORTED');
  assert.equal(rejectedCode(replace('MerchantId', `${FIXED_FIELD_VALUE_PREFIX}${CONSTANTS.MERCHANT_ID_MULTI_ACCOUNT_MARKER}`)),
    'BALANCE_TEMPLATE_MERCHANT_ID_UNSUPPORTED');
});

test('导入匹配按模板类型分开：余额账单模板只供余额校验，其余（含未带类型的存量模板）用于制作网银账单', () => {
  const templates = [{ id: 1, name: 'A' }, { id: 2, name: 'B', templateType: 'balance' }, { id: 3, name: 'C', templateType: 'detail' },
    { id: 4, name: 'D', templateType: '未知' }];
  const { detailTemplates, balanceTemplates } = fns.splitTemplatesByType(templates);
  assert.deepEqual(detailTemplates.map((item) => item.id), [1, 3, 4]);
  assert.deepEqual(balanceTemplates.map((item) => item.id), [2]);
  assert.deepEqual(fns.splitTemplatesByType(null), { detailTemplates: [], balanceTemplates: [] });
});

// 余额校验的导入与制作网银账单的导入各自只在自己的模板类型里识别：两个入口都经 splitTemplatesByType 取候选
test('main.js：两个导入入口都按模板类型取候选，余额校验三个 IPC 按登记方式注册', () => {
  assert.match(MAIN_SOURCE, /const \{ detailTemplates: allTemplates, balanceTemplates \} = splitTemplatesByType\(database\.listTemplates\(\)\);/);
  assert.match(MAIN_SOURCE, /const candidates = matchFileToTemplate\(filePath, balanceTemplates\);/);
  assert.match(MAIN_SOURCE, /ipcMain\.handle\('balance-check:import'/);
  assert.match(MAIN_SOURCE, /supportIpcHandle\('balance-check:run', '余额校验'/);
  assert.match(MAIN_SOURCE, /supportIpcHandle\('balance-check:export', '导出余额校验结果'/);
  // 补入只走不覆盖的写入：余额校验模块里没有 overwrite: true
  const moduleSource = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'main-process', 'balance-check', 'index.js'), 'utf8');
  assert.match(moduleSource, /overwrite: false/);
  assert.doesNotMatch(moduleSource, /overwrite: true/);
});
