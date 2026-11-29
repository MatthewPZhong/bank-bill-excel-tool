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
  ['resolveSavedTemplateType', 'pickBalanceTemplateMappings', 'validateBalanceTemplateMappings', 'pickTemplateMatchesByType'],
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

test('余额账单模板字段校验：Balance、BillDate、MerchantId 必填，Currency 可不映射；Balance 须取余额列，MerchantId 不支持自己输入', () => {
  const replace = (field, value) => VALID.map((item) => (item.templateField === field ? mapping(field, value) : item));
  assert.equal(rejectedCode(VALID), null);
  assert.equal(rejectedCode(replace('MerchantId', MERCHANT_ID_CURRENCY_ONLY_MARKER)), null, '按币种取大账号可用');
  // 余额账单没有币种列时 Currency 不映射，币种取账户映射里该账户号的无币种兜底币种
  assert.equal(rejectedCode(replace('Currency', '')), null, 'Currency 可留空');
  assert.equal(rejectedCode(VALID.filter((item) => item.templateField !== 'Currency')), null, 'Currency 可缺失');
  for (const field of ['Balance', 'BillDate', 'MerchantId']) {
    assert.equal(rejectedCode(replace(field, '')), 'BALANCE_TEMPLATE_FIELD_REQUIRED', `${field} 留空`);
    assert.equal(rejectedCode(VALID.filter((item) => item.templateField !== field)), 'BALANCE_TEMPLATE_FIELD_REQUIRED', `${field} 缺失`);
  }
  assert.equal(rejectedCode(replace('Balance', CONSTANTS.BALANCE_DISABLED_OPTION)), 'BALANCE_TEMPLATE_FIELD_REQUIRED');
  assert.equal(rejectedCode(replace('Balance', CONSTANTS.BALANCE_CALCULATED_OPTION)), 'BALANCE_TEMPLATE_FIELD_REQUIRED');
  assert.equal(rejectedCode(replace('MerchantId', `${FIXED_FIELD_VALUE_PREFIX}MerchantId=NET001`)), 'BALANCE_TEMPLATE_MERCHANT_ID_UNSUPPORTED');
  assert.equal(rejectedCode(replace('MerchantId', `${FIXED_FIELD_VALUE_PREFIX}${CONSTANTS.MERCHANT_ID_MULTI_ACCOUNT_MARKER}`)),
    'BALANCE_TEMPLATE_MERCHANT_ID_UNSUPPORTED');
});

test('导入匹配：两类模板一起识别后按模式取用；最精确的命中属于另一类时不读入，提示切换模式', () => {
  const detail = { id: 1, name: '明细', templateType: 'detail' };
  const legacy = { id: 2, name: '存量' };
  const balance = { id: 3, name: '余额', templateType: 'balance' };
  const pick = (best, wantedType) => {
    const { wanted, other } = fns.pickTemplateMatchesByType(best, wantedType);
    return [wanted.map((item) => item.id), other.map((item) => item.id)];
  };
  // 最精确的命中就是所需类型
  assert.deepEqual(pick([balance], 'balance'), [[3], []]);
  assert.deepEqual(pick([detail, legacy], 'detail'), [[1, 2], []]);
  // 余额账单模板的表头是明细账单开头的几列：最精确的命中是明细模板，余额校验不读入
  assert.deepEqual(pick([detail], 'balance'), [[], [1]]);
  // 反过来：制作网银账单时最精确的命中是余额账单模板
  assert.deepEqual(pick([balance], 'detail'), [[], [3]]);
  // 两类并列最精确：按所选模式读取
  assert.deepEqual(pick([detail, balance], 'balance'), [[3], []]);
  assert.deepEqual(pick([detail, balance], 'detail'), [[1], []]);
  assert.deepEqual(pick([], 'balance'), [[], []]);
  assert.deepEqual(pick(null, 'detail'), [[], []]);
});

test('main.js：两个导入入口都在全部模板中识别后按类型取用，余额校验三个 IPC 按登记方式注册', () => {
  assert.match(MAIN_SOURCE, /matchFileToTemplatesByType\(\s*filePath, allTemplates, TEMPLATE_TYPES\.detail\s*\)/);
  assert.match(MAIN_SOURCE, /matchFileToTemplatesByType\(\s*filePath, allTemplates, TEMPLATE_TYPES\.balance\s*\)/);
  assert.match(MAIN_SOURCE, /ipcMain\.handle\('balance-check:import'/);
  assert.match(MAIN_SOURCE, /supportIpcHandle\('balance-check:run', '余额校验'/);
  assert.match(MAIN_SOURCE, /supportIpcHandle\('balance-check:export', '导出余额校验结果'/);
  // 补入只走「只追加缺失记录」的写入：余额校验模块不调用会覆盖的 upsert
  const moduleSource = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'src', 'main-process', 'balance-check', 'index.js'), 'utf8');
  assert.match(moduleSource, /appendMissingBalanceSeedRecords/);
  assert.doesNotMatch(moduleSource, /upsertBalanceSeedRecord|writeBalanceSeedRecords|overwrite/);
});
