const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  readOwnAccounts,
  writeOwnAccounts,
  sanitizeBankName
} = require('../../../src/backend/own-account-store');

let tmpRoot;

test.beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'own-account-test-'));
});

test.afterEach(() => {
  if (tmpRoot) { fs.rmSync(tmpRoot, { recursive: true, force: true }); tmpRoot = null; }
});

test.describe('sanitizeBankName', () => {
  test('合法字符不动', () => {
    assert.equal(sanitizeBankName('DB-LU'), 'DB-LU');
  });

  test('非法字符替换为 -', () => {
    assert.equal(sanitizeBankName('DB/LU'), 'DB-LU');
    assert.equal(sanitizeBankName('DB:LU'), 'DB-LU');
  });

  test('空白合并为单 -', () => {
    assert.equal(sanitizeBankName('DB LU'), 'DB-LU');
  });

  test('空值 → unknown-bank', () => {
    assert.equal(sanitizeBankName(''), 'unknown-bank');
    assert.equal(sanitizeBankName(null), 'unknown-bank');
    assert.equal(sanitizeBankName(undefined), 'unknown-bank');
  });
});

test.describe('readOwnAccounts', () => {
  test('文件不存在 → 空数组', () => {
    assert.deepEqual(readOwnAccounts(tmpRoot, 'DB'), []);
  });

  test('合法 JSON 数组 → 返回', () => {
    writeOwnAccounts(tmpRoot, 'DB', [{ merchantId: 'OWN-001' }]);
    const r = readOwnAccounts(tmpRoot, 'DB');
    assert.equal(r.length, 1);
    assert.equal(r[0].merchantId, 'OWN-001');
  });

  test('文件损坏 → 空数组', () => {
    const filePath = path.join(tmpRoot, 'own-accounts', 'DB.json');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{bad');
    assert.deepEqual(readOwnAccounts(tmpRoot, 'DB'), []);
  });

  test('文件非数组 → 空数组', () => {
    const filePath = path.join(tmpRoot, 'own-accounts', 'DB.json');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({}));
    assert.deepEqual(readOwnAccounts(tmpRoot, 'DB'), []);
  });
});

test.describe('writeOwnAccounts', () => {
  test('自动创建目录', () => {
    writeOwnAccounts(tmpRoot, 'HSBC', [{ merchantId: 'OWN' }]);
    assert.ok(fs.existsSync(path.join(tmpRoot, 'own-accounts', 'HSBC.json')));
  });

  test('写入空数组', () => {
    writeOwnAccounts(tmpRoot, 'DB', []);
    assert.deepEqual(readOwnAccounts(tmpRoot, 'DB'), []);
  });

  test('文件名 sanitize', () => {
    writeOwnAccounts(tmpRoot, 'DB/LU', [{ merchantId: 'X' }]);
    assert.ok(fs.existsSync(path.join(tmpRoot, 'own-accounts', 'DB-LU.json')));
  });
});
