'use strict';

// v3.2.25 Billflow 自动化：自动化日志与脱敏。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createAutomationLog,
  describeAccount,
  formatLogLine,
  maskAccount,
  maskSensitiveText
} = require('../../../../src/main-process/billflow-automation/automation-log');

test('账号只留末 4 位；币种只写 3 位字母代码', () => {
  assert.equal(maskAccount('6222020012345678'), '****5678');
  assert.equal(maskAccount('1234'), '****');
  assert.equal(maskAccount(''), '（空）');
  assert.equal(describeAccount('6222020012345678', 'usd'), '****5678（USD）');
  assert.equal(describeAccount('6222020012345678', '6222020012345678'), '****5678（未识别币种）');
  assert.equal(describeAccount('6222020012345678', ''), '****5678');
});

test('说明文字脱敏：已知账号整体替换，其余连续数字只写位数，日期保留', () => {
  assert.equal(
    maskSensitiveText('银行账号 6222020012345678（USD）2026-11-25 的期末余额无法根据收支金额推导', ['6222020012345678']),
    '银行账号 ****5678（USD）2026-11-25 的期末余额无法根据收支金额推导'
  );
  // 未知账号、金额（含千分位）、按四位一组书写的号码、全角数字
  assert.equal(maskSensitiveText('账户 998877665544 余额 1,234,567.89'), '账户 （12位数字） 余额 （9位数字）');
  assert.equal(maskSensitiveText('卡号 6222 0200 1234 5678'), '卡号 （16位数字）');
  assert.equal(maskSensitiveText('账号１２３４５６'), '账号（6位数字）');
  // 日期区间保留；紧贴其他数字的不当作日期
  assert.equal(maskSensitiveText('缺 2026-11-22~2026-11-24'), '缺 2026-11-22~2026-11-24');
  assert.equal(maskSensitiveText('编号 12026-11-25'), '编号 （9位数字）');
  assert.equal(maskSensitiveText('第 12 行、第 345 行'), '第 12 行、第 345 行');
  assert.equal(maskSensitiveText(null), '');
});

test('日志行：字段以竖线分隔，说明合并成一行，换行被压平', () => {
  assert.equal(formatLogLine({
    timestamp: '2026-11-25 15:15:02',
    level: 'error',
    folder: '2026-11-25_Citi_d55dd374_151500',
    institutionCode: 'CITI',
    billType: 'B',
    event: '任务失败',
    details: ['第一条\n换行', '', '第二条']
  }), '2026-11-25 15:15:02 | 失败 | 2026-11-25_Citi_d55dd374_151500 | CITI | B | 任务失败 | 第一条 换行；第二条');
  assert.equal(
    formatLogLine({ timestamp: 't', level: 'info', event: '启用自动化' }),
    't | 信息 | - | - | - | 启用自动化 | -'
  );
});

test('日志文件：不存在时创建并带表头；追加一行，同时写一条现有活动日志（domain automation）', (t) => {
  const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'automation-log-'));
  t.after(() => fs.rmSync(storageRoot, { recursive: true, force: true }));
  const activity = [];
  const log = createAutomationLog({
    getStorageRoot: () => storageRoot,
    appendActivityLogEntry: (entry) => activity.push(entry),
    now: () => new Date(2026, 10, 25, 15, 15, 2)
  });
  const filePath = path.join(storageRoot, 'automation', 'automation_activity_log.txt');
  assert.equal(log.getLogFilePath(), filePath);
  assert.equal(fs.existsSync(filePath), false);
  assert.equal(log.ensureLogFile(), filePath);
  assert.equal(fs.readFileSync(filePath, 'utf8'), '时间 | 级别 | 任务文件夹 | 银行代码 | 类型 | 事件 | 说明\n');

  log.append({ level: 'info', folder: 'F', institutionCode: 'CITI', billType: 'D', event: '交付', details: ['BALANCE 3 行'] });
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[1], '2026-11-25 15:15:02 | 信息 | F | CITI | D | 交付 | BALANCE 3 行');
  assert.deepEqual(activity, [{
    level: 'info',
    source: 'main',
    domain: 'automation',
    message: '自动化：交付',
    details: ['任务文件夹：F', '银行代码：CITI', '类型：D', 'BALANCE 3 行']
  }]);
});

test('日志写入失败不抛错（不影响任务本身）', () => {
  const log = createAutomationLog({
    getStorageRoot: () => '/nonexistent-root',
    appendActivityLogEntry: () => { throw new Error('activity log down'); },
    fsImpl: {
      mkdirSync() { throw new Error('read-only'); },
      existsSync: () => false,
      writeFileSync() {},
      appendFileSync() {}
    }
  });
  assert.doesNotThrow(() => log.append({ event: '启用自动化' }));
  assert.equal(log.append({ event: '启用自动化' }), false, '写不进自动化日志时告诉调用方');
});
