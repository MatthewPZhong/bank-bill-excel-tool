'use strict';

// v3.2.25 Billflow 自动化：交换目录文件契约（request.json 校验、幂等判定、回执）。
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  AutomationTaskError,
  buildDeliveryFingerprint,
  buildErrorResult,
  buildOkResult,
  buildTaskKey,
  decideDelivery,
  isSafeSingleName,
  isValidDateLabel,
  listDateLabels,
  parseRequest,
  shiftDateLabel
} = require('../../../../src/main-process/billflow-automation/exchange-protocol');

const FOLDER = '2026-11-25_Citi_d55dd374_151500';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function requestText(overrides = {}) {
  return JSON.stringify({
    version: 1,
    taskId: 'd55dd374-37cb-49e1-bc66-6f3f94316aae',
    folder: FOLDER,
    institutionCode: 'CITI',
    institutionName: 'Citi',
    billType: 'B',
    branch: 'B',
    operations: ['CONVERT_TRANSACTION', 'GENERATE_BALANCE'],
    expectedFiles: 2,
    startDate: '2026-11-25',
    endDate: '2026-11-25',
    createdAt: '2026-11-25T07:15:00.000Z',
    files: [{ name: '1-CITI_TXN.xls', billType: 'TRANSACTION', bytes: 21504, sha256: SHA_A, rows: 12 }],
    ...overrides
  });
}

function assertRejected(text, pattern, code = 'AUTOMATION_REQUEST_INVALID') {
  assert.throws(() => parseRequest(text, { folderName: FOLDER }), (error) => {
    assert.ok(error instanceof AutomationTaskError);
    assert.equal(error.code, code);
    assert.match(error.message, pattern);
    return true;
  });
}

test('request.json：按契约读出任务标识、类型、日期与文件清单，其余字段忽略', () => {
  const request = parseRequest(requestText(), { folderName: FOLDER });
  assert.deepEqual(request, {
    version: 1,
    taskId: 'd55dd374-37cb-49e1-bc66-6f3f94316aae',
    folder: FOLDER,
    institutionCode: 'CITI',
    institutionName: 'Citi',
    billType: 'B',
    startDate: '2026-11-25',
    endDate: '2026-11-25',
    files: [{ name: '1-CITI_TXN.xls', bytes: 21504, sha256: SHA_A, billType: 'TRANSACTION', rows: 12 }]
  });
  // D 类不带文件
  assert.deepEqual(parseRequest(requestText({ billType: 'd', files: [] }), { folderName: FOLDER }).files, []);
  assert.equal(parseRequest(requestText({ billType: 'd', files: [] }), { folderName: FOLDER }).billType, 'D');
});

test('request.json：结构、版本、类型、日期不合契约时拒绝', () => {
  assertRejected('{not json', /不是有效的 JSON/);
  assertRejected('[]', /内容不是对象/);
  assertRejected(requestText({ version: 2 }), /不支持的版本/);
  assertRejected(requestText({ taskId: ' ' }), /缺少 taskId/);
  assertRejected(requestText({ institutionCode: '' }), /缺少 institutionCode/);
  assertRejected(requestText({ folder: 'other' }), /folder 与任务文件夹名不一致/);
  assertRejected(requestText({ billType: 'E' }), /不是 A \/ B \/ C \/ D/);
  assertRejected(requestText({ startDate: '2026-02-30' }), /startDate 不是有效日期/);
  assertRejected(requestText({ endDate: '20261125' }), /endDate 不是有效日期/);
  assertRejected(requestText({ startDate: '2026-11-26' }), /startDate 晚于 endDate/);
  assertRejected(requestText({ startDate: '2025-01-01' }), /超过上限/);
  assertRejected(requestText({ files: {} }), /files 不是数组/);
});

test('request.json：文件名必须是单层文件名，不能占用契约文件名，不能重名', () => {
  const file = (overrides) => ({ name: 'a.xls', bytes: 1, sha256: SHA_A, ...overrides });
  for (const name of ['../a.xls', 'sub/a.xls', 'sub\\a.xls', '..', ' a.xls', 'a.xls ', '']) {
    assertRejected(requestText({ files: [file({ name })] }), /不是单层文件名/);
  }
  for (const name of ['request.json', 'READY', 'processed']) {
    assertRejected(requestText({ files: [file({ name })] }), /不能使用/);
  }
  assertRejected(requestText({ files: [file(), file({ name: 'A.XLS', sha256: SHA_B })] }), /重名/);
  assertRejected(requestText({ files: [file({ bytes: -1 })] }), /bytes/);
  assertRejected(requestText({ files: [file({ sha256: 'xyz' })] }), /sha256/);
});

test('request.json：批内内容相同的文件判失败（界面上会询问是否重复导入）', () => {
  assertRejected(
    requestText({ files: [
      { name: 'a.xls', bytes: 1, sha256: SHA_A },
      { name: 'b.xls', bytes: 1, sha256: SHA_A.toUpperCase() }
    ] }),
    /内容相同的文件/,
    'AUTOMATION_DUPLICATE_INPUT'
  );
});

test('单层文件名与日期工具', () => {
  assert.equal(isSafeSingleName('1-CITI_TXN_Reord_20261125.xls'), true);
  assert.equal(isSafeSingleName('a\u0000b'), false);
  assert.equal(isSafeSingleName(null), false);
  assert.equal(isValidDateLabel('2026-11-25'), true);
  assert.equal(isValidDateLabel('2026-13-01'), false);
  assert.equal(shiftDateLabel('2026-03-01', -1), '2026-02-28');
  assert.deepEqual(listDateLabels('2026-12-30', '2027-01-02'), ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
});

test('投递指纹：内容不变则不变，request.json 或任一文件内容变化即不同；与文件顺序无关', () => {
  const files = [{ name: 'a.xls', sha256: SHA_A }, { name: 'b.xls', sha256: SHA_B }];
  const base = buildDeliveryFingerprint({ requestText: 'x', files });
  assert.equal(buildDeliveryFingerprint({ requestText: 'x', files: files.slice().reverse() }), base);
  assert.notEqual(buildDeliveryFingerprint({ requestText: 'y', files }), base);
  assert.notEqual(buildDeliveryFingerprint({ requestText: 'x', files: [files[0], { name: 'b.xls', sha256: SHA_A }] }), base);
  assert.equal(buildTaskKey('task', FOLDER), `task|${FOLDER}`);
  assert.equal(buildTaskKey('', FOLDER), `|${FOLDER}`);
});

test('幂等判定：同一次投递只处理一次；重新投递且内容相同、产物仍在只重写回执；其余重新处理', () => {
  const ok = { status: 'ok', readyMtimeMs: 100, fingerprint: 'fp' };
  const failed = { status: 'error', readyMtimeMs: 100, fingerprint: 'fp' };
  assert.equal(decideDelivery({ entry: null, readyMtimeMs: 100 }), 'process');
  // 同一次投递：成功、失败都不重复处理（失败后等 Billflow 重新投递）
  assert.equal(decideDelivery({ entry: ok, readyMtimeMs: 100 }), 'skip');
  assert.equal(decideDelivery({ entry: failed, readyMtimeMs: 100 }), 'skip');
  // 重新投递
  assert.equal(decideDelivery({ entry: ok, readyMtimeMs: 200, fingerprint: 'fp', outputsIntact: true }), 'reissue');
  assert.equal(decideDelivery({ entry: ok, readyMtimeMs: 200, fingerprint: 'fp', outputsIntact: false }), 'process');
  assert.equal(decideDelivery({ entry: ok, readyMtimeMs: 200, fingerprint: 'changed', outputsIntact: true }), 'process');
  assert.equal(decideDelivery({ entry: failed, readyMtimeMs: 200, fingerprint: 'fp', outputsIntact: true }), 'process');
  // 余额已提交但回执没写成：产物仍在则补写回执，不在了则重新处理
  const pending = { ...ok, resultPending: true };
  assert.equal(decideDelivery({ entry: pending, readyMtimeMs: 100, fingerprint: 'fp', outputsIntact: true }), 'reissue');
  assert.equal(decideDelivery({ entry: pending, readyMtimeMs: 100, fingerprint: 'fp', outputsIntact: false }), 'process');
});

test('回执：成功带版本与产物清单（只有 name / billType / rows），失败只有状态与原因', () => {
  assert.deepEqual(buildOkResult({
    ruleVersion: '3.2.25',
    files: [{ name: 'a.xlsx', billType: 'TRANSACTION', rows: 12, bytes: 9, sha256: SHA_A }]
  }), {
    status: 'ok',
    message: '',
    ruleVersion: '3.2.25',
    files: [{ name: 'a.xlsx', billType: 'TRANSACTION', rows: 12 }]
  });
  assert.deepEqual(buildErrorResult('具体原因'), { status: 'error', message: '具体原因' });
});

test('回执 warning（v3.2.35）：只有状态与说明不同，其余字段不变；其他取值一律按 ok', () => {
  const input = { ruleVersion: '3.2.35', message: '存在 pending 记录：1 笔', files: [{ name: 'a.xlsx', billType: 'TRANSACTION', rows: 39, channel: 'DEMO-NG' }] };
  assert.deepEqual(buildOkResult({ ...input, status: 'warning' }), { status: 'warning', ...input });
  ['ok', '', undefined, 'WARNING', 'error'].forEach((status) => assert.equal(buildOkResult({ ...input, status }).status, 'ok'));
});
