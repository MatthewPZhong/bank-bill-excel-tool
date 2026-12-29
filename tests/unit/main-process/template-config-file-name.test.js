'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { TEMPLATE_CONFIG_MODULES, templateConfigFileName } = require('../../../src/main-process/template-config-file-name');

test('导出模板配置的默认文件名：日期_模块名-template.json，日期按本机当天、月日补零', () => {
  const date = new Date(2026, 0, 5, 23, 59, 59);
  assert.deepEqual(Object.values(TEMPLATE_CONFIG_MODULES).map((name) => templateConfigFileName(name, date)), [
    '2026-01-05_网银账单生成-template.json', '2026-01-05_资金对账数据处理-template.json', '2026-01-05_线下调拨单制作-template.json'
  ]);
  assert.match(templateConfigFileName(TEMPLATE_CONFIG_MODULES.STATEMENT), /^\d{4}-\d{2}-\d{2}_网银账单生成-template\.json$/);
});

test('网银账单、资金对账的导出处理器都用这个默认文件名', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../../src/main.js'), 'utf8');
  [['template:export-bundle', 'STATEMENT'], ['scenarios:export-bundle', 'FUND_RECON']].forEach(([channel, key]) => {
    const start = source.indexOf(`trackedIpcHandle('${channel}'`);
    assert.ok(start >= 0, channel);
    const defaultPath = source.slice(start).match(/defaultPath: ([^\n]+?),?\n/);
    assert.equal(defaultPath[1], `templateConfigFileName(TEMPLATE_CONFIG_MODULES.${key})`, channel);
  });
});
