const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  BALANCE_SEED_GENERATION_METHODS,
  ORIGINAL_VALUE_SEED_GENERATION_METHODS,
  findPreviousBalanceSeed,
  formatBalanceSeedGenerationMethod,
  isOriginalValueSeedMethod,
  getBalanceSeedFilePath,
  getBalanceSeedsDir,
  listBalanceSeedBankNames,
  readBalanceSeedRecords,
  splitTemplateName,
  upsertBalanceSeedRecord,
  writeBalanceSeedRecords
} = require('../../../src/backend/balance-seed-store');

let tmpRoot;

test.beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'balance-seed-test-'));
});

test.afterEach(() => {
  if (tmpRoot) { fs.rmSync(tmpRoot, { recursive: true, force: true }); tmpRoot = null; }
});

// ========================================================================
// 常量
// ========================================================================

test.describe('BALANCE_SEED_GENERATION_METHODS 常量', () => {
  test('包含 statement / calculated / manual 三种', () => {
    assert.equal(BALANCE_SEED_GENERATION_METHODS.statement, '账单里的余额');
    assert.equal(BALANCE_SEED_GENERATION_METHODS.calculated, '通过发生额计算');
    assert.equal(BALANCE_SEED_GENERATION_METHODS.manual, '人工录入');
  });

  test('Object.freeze 锁死', () => {
    assert.ok(Object.isFrozen(BALANCE_SEED_GENERATION_METHODS));
  });
});

// ========================================================================
// splitTemplateName
// ========================================================================

test.describe('splitTemplateName', () => {
  test('单连字符 → bankName / location', () => {
    assert.deepEqual(splitTemplateName('工商-北京'), { bankName: '工商', location: '北京' });
  });

  test('无连字符 → 全为 bankName', () => {
    assert.deepEqual(splitTemplateName('工商银行'), { bankName: '工商银行', location: '' });
  });

  test('多连字符 → 取前 2 段', () => {
    const r = splitTemplateName('工商-北京-人民币');
    assert.equal(r.bankName, '工商');
    assert.equal(r.location, '北京');
  });

  test('空 / null → 空 bankName + location', () => {
    assert.deepEqual(splitTemplateName(''), { bankName: '', location: '' });
    assert.deepEqual(splitTemplateName(null), { bankName: '', location: '' });
    assert.deepEqual(splitTemplateName(undefined), { bankName: '', location: '' });
  });
});

// ========================================================================
// getBalanceSeedsDir / getBalanceSeedFilePath
// ========================================================================

test.describe('路径函数', () => {
  test('getBalanceSeedsDir = <root>/balance-seeds', () => {
    assert.equal(getBalanceSeedsDir(tmpRoot), path.join(tmpRoot, 'balance-seeds'));
  });

  test('getBalanceSeedFilePath = <root>/balance-seeds/<bank>.json', () => {
    assert.equal(
      getBalanceSeedFilePath(tmpRoot, '工商'),
      path.join(tmpRoot, 'balance-seeds', '工商.json')
    );
  });

  test('文件名 sanitize：剥非法字符（< > : " / \\ | ? *）', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, '工商/北京');
    assert.match(filePath, /工商-北京\.json$/);
  });

  test('空 bankName → unknown-bank 兜底', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, '');
    assert.match(filePath, /unknown-bank\.json$/);
  });
});

// ========================================================================
// listBalanceSeedBankNames
// ========================================================================

test.describe('listBalanceSeedBankNames', () => {
  test('目录不存在 → 空数组', () => {
    assert.deepEqual(listBalanceSeedBankNames(tmpRoot), []);
  });

  test('多个 *.json → 返回去扩展名的列表', () => {
    const dir = getBalanceSeedsDir(tmpRoot);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '工商.json'), '[]');
    fs.writeFileSync(path.join(dir, '建行.json'), '[]');
    fs.writeFileSync(path.join(dir, '其它.txt'), '[]'); // 非 json 跳过
    const r = listBalanceSeedBankNames(tmpRoot);
    assert.deepEqual(r.sort(), ['工商', '建行']);
  });
});

// ========================================================================
// readBalanceSeedRecords
// ========================================================================

test.describe('readBalanceSeedRecords', () => {
  test('文件不存在 → 空数组', () => {
    assert.deepEqual(readBalanceSeedRecords(tmpRoot, '工商'), []);
  });

  test('合法 JSON → 反序列化 + 字段归一', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, '工商');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify([
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 1000.5, templateName: '工商-北京' }
    ]));
    const r = readBalanceSeedRecords(tmpRoot, '工商');
    assert.equal(r.length, 1);
    assert.equal(r[0].merchantId, 'M001');
    assert.equal(r[0].endBalance, 1000.5);
  });

  test('过滤无效行（缺 merchantId / billDate / endBalance）', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, '工商');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify([
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 100 },
      { merchantId: '', currency: 'CNY', billDate: '2026-05-22', endBalance: 100 }, // 无 merchantId
      { merchantId: 'M002', currency: 'CNY', billDate: '', endBalance: 100 }, // 无 billDate
      { merchantId: 'M003', currency: 'CNY', billDate: '2026-05-22', endBalance: null } // 无 endBalance
    ]));
    const r = readBalanceSeedRecords(tmpRoot, '工商');
    assert.equal(r.length, 1);
  });

  test('文件非数组 → 空数组', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, '工商');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ not: 'array' }));
    assert.deepEqual(readBalanceSeedRecords(tmpRoot, '工商'), []);
  });

  test('文件损坏 → 抛 FileValidationError', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, '工商');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{not json');
    assert.throws(
      () => readBalanceSeedRecords(tmpRoot, '工商'),
      /本地余额种子文件损坏/
    );
  });

  test('"生成方式" 中文字段 / generationMethod 英文字段都支持', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, '工商');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify([
      { merchantId: 'M1', billDate: '2026-05-22', endBalance: 100, '生成方式': '账单里的余额' },
      { merchantId: 'M2', billDate: '2026-05-22', endBalance: 200, generationMethod: '通过发生额计算' }
    ]));
    const r = readBalanceSeedRecords(tmpRoot, '工商');
    assert.equal(r[0].generationMethod, '账单里的余额');
    assert.equal(r[1].generationMethod, '通过发生额计算');
  });
});

// ========================================================================
// writeBalanceSeedRecords
// ========================================================================

test.describe('writeBalanceSeedRecords', () => {
  test('写入 + 按 merchantId|currency|billDate 排序', () => {
    writeBalanceSeedRecords(tmpRoot, '工商', [
      { merchantId: 'M002', currency: 'CNY', billDate: '2026-05-22', endBalance: 200 },
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 100 }
    ]);
    const r = readBalanceSeedRecords(tmpRoot, '工商');
    assert.equal(r[0].merchantId, 'M001');
    assert.equal(r[1].merchantId, 'M002');
  });

  test('自动创建目录', () => {
    const filePath = writeBalanceSeedRecords(tmpRoot, '新银行', [
      { merchantId: 'M', currency: 'CNY', billDate: '2026-05-22', endBalance: 1 }
    ]);
    assert.ok(fs.existsSync(filePath));
  });

  test('过滤无效行（与 read 同规则）', () => {
    writeBalanceSeedRecords(tmpRoot, '工商', [
      { merchantId: 'M001', billDate: '2026-05-22', endBalance: 100 },
      { merchantId: '', billDate: '2026-05-22', endBalance: 100 } // 无 merchantId
    ]);
    const r = readBalanceSeedRecords(tmpRoot, '工商');
    assert.equal(r.length, 1);
  });
});

// ========================================================================
// upsertBalanceSeedRecord
// ========================================================================

test.describe('upsertBalanceSeedRecord', () => {
  test('新记录 → status=success', () => {
    const r = upsertBalanceSeedRecord(tmpRoot, {
      templateName: '工商-北京',
      merchantId: 'M001',
      currency: 'CNY',
      billDate: '2026-05-22',
      endBalance: 100
    });
    assert.equal(r.status, 'success');
    assert.ok(r.filePath);
    assert.equal(r.record.merchantId, 'M001');
  });

  test('已存在 + overwrite=false → status=confirm-overwrite', () => {
    upsertBalanceSeedRecord(tmpRoot, {
      templateName: '工商-北京',
      merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 100
    });
    const r = upsertBalanceSeedRecord(tmpRoot, {
      templateName: '工商-北京',
      merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 200
    });
    assert.equal(r.status, 'confirm-overwrite');
    assert.equal(r.existingRecord.endBalance, 100);
    assert.equal(r.incomingRecord.endBalance, 200);
  });

  test('已存在 + overwrite=true → 覆盖成功', () => {
    upsertBalanceSeedRecord(tmpRoot, {
      templateName: '工商-北京',
      merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 100
    });
    const r = upsertBalanceSeedRecord(tmpRoot, {
      templateName: '工商-北京',
      merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 200,
      overwrite: true
    });
    assert.equal(r.status, 'success');
    assert.equal(r.record.endBalance, 200);
  });

  test('默认 generationMethod = 人工录入', () => {
    const r = upsertBalanceSeedRecord(tmpRoot, {
      templateName: '工商-北京',
      merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 100
    });
    assert.equal(r.record.generationMethod, '人工录入');
  });
});

// ========================================================================
// findPreviousBalanceSeed
// ========================================================================

test.describe('findPreviousBalanceSeed', () => {
  test('返回 billDate 严格小于 beforeBillDate 的最新记录', () => {
    writeBalanceSeedRecords(tmpRoot, '工商', [
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-03-01', endBalance: 100 },
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-01', endBalance: 200 },
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-05-01', endBalance: 300 }
    ]);
    const r = findPreviousBalanceSeed(tmpRoot, {
      bankName: '工商',
      merchantId: 'M001',
      currency: 'CNY',
      beforeBillDate: '2026-05-01'
    });
    assert.equal(r.billDate, '2026-04-01');
    assert.equal(r.endBalance, 200);
  });

  test('无符合条件 → null', () => {
    writeBalanceSeedRecords(tmpRoot, '工商', [
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-05-01', endBalance: 100 }
    ]);
    const r = findPreviousBalanceSeed(tmpRoot, {
      bankName: '工商', merchantId: 'M001', currency: 'CNY', beforeBillDate: '2026-04-01'
    });
    assert.equal(r, null);
  });

  test('文件不存在 → null', () => {
    const r = findPreviousBalanceSeed(tmpRoot, {
      bankName: 'no-bank', merchantId: 'M001', currency: 'CNY', beforeBillDate: '2026-05-01'
    });
    assert.equal(r, null);
  });

  test('匹配 merchantId + currency 复合 key', () => {
    writeBalanceSeedRecords(tmpRoot, '工商', [
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-01', endBalance: 100 },
      { merchantId: 'M001', currency: 'USD', billDate: '2026-04-01', endBalance: 50 } // 不同 currency
    ]);
    const r = findPreviousBalanceSeed(tmpRoot, {
      bankName: '工商', merchantId: 'M001', currency: 'USD', beforeBillDate: '2026-05-01'
    });
    assert.equal(r.currency, 'USD');
    assert.equal(r.endBalance, 50);
  });

  test('指定 generationMethod 时只取该生成方式的最新记录，未指定时行为不变', () => {
    writeBalanceSeedRecords(tmpRoot, '工商', [
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-01', endBalance: 100, generationMethod: '人工录入' },
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-02', endBalance: 200, generationMethod: '通过发生额计算' }
    ]);
    const query = { bankName: '工商', merchantId: 'M001', currency: 'CNY', beforeBillDate: '2026-05-01' };
    assert.equal(findPreviousBalanceSeed(tmpRoot, query).endBalance, 200);
    assert.equal(findPreviousBalanceSeed(tmpRoot, { ...query, generationMethod: '人工录入' }).endBalance, 100);
    assert.equal(findPreviousBalanceSeed(tmpRoot, { ...query, generationMethod: '账单里的余额' }), null);
  });

  // v3.2.24：断档锚点按银行原值口径的多种生成方式查找
  test('generationMethod 传数组时取其中任一生成方式的最新记录；空数组等同未指定', () => {
    writeBalanceSeedRecords(tmpRoot, '工商', [
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-01', endBalance: 100, generationMethod: '人工录入' },
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-02', endBalance: 150, generationMethod: '余额账单' },
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-03', endBalance: 200, generationMethod: '通过发生额计算' }
    ]);
    const query = { bankName: '工商', merchantId: 'M001', currency: 'CNY', beforeBillDate: '2026-05-01' };
    assert.equal(findPreviousBalanceSeed(tmpRoot, { ...query, generationMethod: ORIGINAL_VALUE_SEED_GENERATION_METHODS }).endBalance, 150);
    assert.equal(findPreviousBalanceSeed(tmpRoot, { ...query, generationMethod: ['人工录入'] }).endBalance, 100);
    assert.equal(findPreviousBalanceSeed(tmpRoot, { ...query, generationMethod: [] }).endBalance, 200);
  });
});

// v3.2.24（spec：changes/v3.2.24/feat/balance-check/spec.md §3.2、§3.3）
test.describe('生成方式：余额账单与显示名', () => {
  test('持久化值不变，新增「余额账单」；银行原值口径为人工录入与余额账单', () => {
    assert.deepEqual({ ...BALANCE_SEED_GENERATION_METHODS }, {
      statement: '账单里的余额', calculated: '通过发生额计算', manual: '人工录入', balanceStatement: '余额账单'
    });
    assert.deepEqual([...ORIGINAL_VALUE_SEED_GENERATION_METHODS], ['人工录入', '余额账单']);
    assert.deepEqual(['人工录入', ' 余额账单 ', '账单里的余额', '通过发生额计算', '', null, '明细账单里的余额'].map(isOriginalValueSeedMethod),
      [true, true, false, false, false, false, false]);
  });

  test('显示名：只把「账单里的余额」显示为「明细账单里的余额」，其余原样；种子文件里的值不随显示名改变', () => {
    assert.deepEqual(['账单里的余额', '通过发生额计算', '人工录入', '余额账单', '未知方式', '', null].map(formatBalanceSeedGenerationMethod),
      ['明细账单里的余额', '通过发生额计算', '人工录入', '余额账单', '未知方式', '', '']);
    upsertBalanceSeedRecord(tmpRoot, { templateName: '工商-上海', merchantId: 'M001', currency: 'CNY', billDate: '2026-04-01', endBalance: 1,
      generationMethod: BALANCE_SEED_GENERATION_METHODS.statement, overwrite: true });
    upsertBalanceSeedRecord(tmpRoot, { templateName: '工商-上海', merchantId: 'M001', currency: 'CNY', billDate: '2026-04-02', endBalance: 2,
      generationMethod: BALANCE_SEED_GENERATION_METHODS.balanceStatement, overwrite: true });
    const raw = JSON.parse(fs.readFileSync(getBalanceSeedFilePath(tmpRoot, '工商'), 'utf8'));
    assert.deepEqual(raw.map((record) => record['生成方式']), ['账单里的余额', '余额账单']);
    assert.deepEqual(readBalanceSeedRecords(tmpRoot, '工商').map((record) => record.generationMethod), ['账单里的余额', '余额账单']);
  });
});

// ========================================================================
// v3.2.24 余额校验：无损读取与批量补入
// ========================================================================

test.describe('appendMissingBalanceSeedRecords / readBalanceSeedRecordsStrict（v3.2.24）', () => {
  const {
    appendMissingBalanceSeedRecords,
    readBalanceSeedRecordsStrict
  } = require('../../../src/backend/balance-seed-store');
  const incoming = (merchantId, billDate, endBalance, currency = 'USD') => ({ templateName: '工商-上海', merchantId, currency, billDate, endBalance });

  test('只追加缺失的记录，已有记录与本批内重复的交回调用方；一次写入', () => {
    upsertBalanceSeedRecord(tmpRoot, { ...incoming('6222', '2026-11-26', 100), generationMethod: '人工录入', overwrite: true });
    const before = readBalanceSeedRecords(tmpRoot, '工商')[0];
    const records = [incoming('6222', '2026-11-26', 999), incoming('6222', '2026-11-27', 5), incoming(' 6222 ', '2026-11-27', 6), incoming('6223', '2026-11-27', 0)];
    const outcome = appendMissingBalanceSeedRecords(tmpRoot, '工商', records, { generationMethod: '余额账单' });
    assert.deepEqual(outcome.written.map(({ incoming: source, record }) => [records.indexOf(source), record.merchantId, record.endBalance, record.generationMethod, record.templateName]), [
      [1, '6222', 5, '余额账单', '工商-上海'], [3, '6223', 0, '余额账单', '工商-上海']
    ]);
    assert.deepEqual(outcome.existing.map(({ incoming: source, record }) => [records.indexOf(source), record.endBalance, record.generationMethod]), [
      [0, 100, '人工录入'], [2, 5, '余额账单']
    ]);
    const stored = readBalanceSeedRecordsStrict(tmpRoot, '工商');
    assert.equal(stored.length, 3);
    assert.deepEqual(stored.find((record) => record.billDate === '2026-11-26'), before);
    assert.equal(outcome.filePath, getBalanceSeedFilePath(tmpRoot, '工商'));
  });

  test('没有可追加的记录时不写文件；文件不存在时无损读取为空', () => {
    assert.deepEqual(readBalanceSeedRecordsStrict(tmpRoot, '工商'), []);
    const outcome = appendMissingBalanceSeedRecords(tmpRoot, '工商', [], { generationMethod: '余额账单' });
    assert.deepEqual([outcome.written, outcome.existing], [[], []]);
    assert.equal(fs.existsSync(getBalanceSeedFilePath(tmpRoot, '工商')), false);
  });

  test('文件里有读不出来的内容时报错且不改文件；缺字段的补入记录直接拒绝', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, '工商');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    for (const content of ['{ 损坏', '{"a":1}', '[null]', '[{"merchantId":"6222","billDate":"2026-11-26","endBalance":"待定"}]']) {
      fs.writeFileSync(filePath, content, 'utf8');
      assert.throws(
        () => appendMissingBalanceSeedRecords(tmpRoot, '工商', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
        (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE',
        content
      );
      assert.equal(fs.readFileSync(filePath, 'utf8'), content);
    }
    fs.rmSync(filePath);
    assert.throws(() => appendMissingBalanceSeedRecords(tmpRoot, '工商', [incoming('', '2026-11-27', 1)], { generationMethod: '余额账单' }), TypeError);
    assert.equal(fs.existsSync(filePath), false);
  });
});
