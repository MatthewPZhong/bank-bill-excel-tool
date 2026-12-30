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
    assert.deepEqual(splitTemplateName('DB-LU'), { bankName: 'DB', location: 'LU' });
  });

  test('无连字符 → 全为 bankName', () => {
    assert.deepEqual(splitTemplateName('DBANK'), { bankName: 'DBANK', location: '' });
  });

  test('多连字符 → 取前 2 段', () => {
    const r = splitTemplateName('DB-LU-人民币');
    assert.equal(r.bankName, 'DB');
    assert.equal(r.location, 'LU');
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
      getBalanceSeedFilePath(tmpRoot, 'DB'),
      path.join(tmpRoot, 'balance-seeds', 'DB.json')
    );
  });

  test('文件名 sanitize：剥非法字符（< > : " / \\ | ? *）', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB/LU');
    assert.match(filePath, /DB-LU\.json$/);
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
    fs.writeFileSync(path.join(dir, 'DB.json'), '[]');
    fs.writeFileSync(path.join(dir, 'HSBC.json'), '[]');
    fs.writeFileSync(path.join(dir, '其它.txt'), '[]'); // 非 json 跳过
    const r = listBalanceSeedBankNames(tmpRoot);
    assert.deepEqual(r.sort(), ['DB', 'HSBC']);
  });
});

// ========================================================================
// readBalanceSeedRecords
// ========================================================================

test.describe('readBalanceSeedRecords', () => {
  test('文件不存在 → 空数组', () => {
    assert.deepEqual(readBalanceSeedRecords(tmpRoot, 'DB'), []);
  });

  test('合法 JSON → 反序列化 + 字段归一', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify([
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 1000.5, templateName: 'DB-LU' }
    ]));
    const r = readBalanceSeedRecords(tmpRoot, 'DB');
    assert.equal(r.length, 1);
    assert.equal(r[0].merchantId, 'M001');
    assert.equal(r[0].endBalance, 1000.5);
  });

  test('过滤无效行（缺 merchantId / billDate / endBalance）', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify([
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 100 },
      { merchantId: '', currency: 'CNY', billDate: '2026-05-22', endBalance: 100 }, // 无 merchantId
      { merchantId: 'M002', currency: 'CNY', billDate: '', endBalance: 100 }, // 无 billDate
      { merchantId: 'M003', currency: 'CNY', billDate: '2026-05-22', endBalance: null } // 无 endBalance
    ]));
    const r = readBalanceSeedRecords(tmpRoot, 'DB');
    assert.equal(r.length, 1);
  });

  test('文件非数组 → 空数组', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ not: 'array' }));
    assert.deepEqual(readBalanceSeedRecords(tmpRoot, 'DB'), []);
  });

  test('文件损坏 → 抛 FileValidationError', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{not json');
    assert.throws(
      () => readBalanceSeedRecords(tmpRoot, 'DB'),
      /本地余额种子文件损坏/
    );
  });

  test('"生成方式" 中文字段 / generationMethod 英文字段都支持', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify([
      { merchantId: 'M1', billDate: '2026-05-22', endBalance: 100, '生成方式': '账单里的余额' },
      { merchantId: 'M2', billDate: '2026-05-22', endBalance: 200, generationMethod: '通过发生额计算' }
    ]));
    const r = readBalanceSeedRecords(tmpRoot, 'DB');
    assert.equal(r[0].generationMethod, '账单里的余额');
    assert.equal(r[1].generationMethod, '通过发生额计算');
  });
});

// ========================================================================
// writeBalanceSeedRecords
// ========================================================================

test.describe('writeBalanceSeedRecords', () => {
  test('写入 + 按 merchantId|currency|billDate 排序', () => {
    writeBalanceSeedRecords(tmpRoot, 'DB', [
      { merchantId: 'M002', currency: 'CNY', billDate: '2026-05-22', endBalance: 200 },
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 100 }
    ]);
    const r = readBalanceSeedRecords(tmpRoot, 'DB');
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
    writeBalanceSeedRecords(tmpRoot, 'DB', [
      { merchantId: 'M001', billDate: '2026-05-22', endBalance: 100 },
      { merchantId: '', billDate: '2026-05-22', endBalance: 100 } // 无 merchantId
    ]);
    const r = readBalanceSeedRecords(tmpRoot, 'DB');
    assert.equal(r.length, 1);
  });
});

// ========================================================================
// upsertBalanceSeedRecord
// ========================================================================

test.describe('upsertBalanceSeedRecord', () => {
  test('新记录 → status=success', () => {
    const r = upsertBalanceSeedRecord(tmpRoot, {
      templateName: 'DB-LU',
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
      templateName: 'DB-LU',
      merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 100
    });
    const r = upsertBalanceSeedRecord(tmpRoot, {
      templateName: 'DB-LU',
      merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 200
    });
    assert.equal(r.status, 'confirm-overwrite');
    assert.equal(r.existingRecord.endBalance, 100);
    assert.equal(r.incomingRecord.endBalance, 200);
  });

  test('已存在 + overwrite=true → 覆盖成功', () => {
    upsertBalanceSeedRecord(tmpRoot, {
      templateName: 'DB-LU',
      merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 100
    });
    const r = upsertBalanceSeedRecord(tmpRoot, {
      templateName: 'DB-LU',
      merchantId: 'M001', currency: 'CNY', billDate: '2026-05-22', endBalance: 200,
      overwrite: true
    });
    assert.equal(r.status, 'success');
    assert.equal(r.record.endBalance, 200);
  });

  test('默认 generationMethod = 人工录入', () => {
    const r = upsertBalanceSeedRecord(tmpRoot, {
      templateName: 'DB-LU',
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
    writeBalanceSeedRecords(tmpRoot, 'DB', [
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-03-01', endBalance: 100 },
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-01', endBalance: 200 },
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-05-01', endBalance: 300 }
    ]);
    const r = findPreviousBalanceSeed(tmpRoot, {
      bankName: 'DB',
      merchantId: 'M001',
      currency: 'CNY',
      beforeBillDate: '2026-05-01'
    });
    assert.equal(r.billDate, '2026-04-01');
    assert.equal(r.endBalance, 200);
  });

  test('无符合条件 → null', () => {
    writeBalanceSeedRecords(tmpRoot, 'DB', [
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-05-01', endBalance: 100 }
    ]);
    const r = findPreviousBalanceSeed(tmpRoot, {
      bankName: 'DB', merchantId: 'M001', currency: 'CNY', beforeBillDate: '2026-04-01'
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
    writeBalanceSeedRecords(tmpRoot, 'DB', [
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-01', endBalance: 100 },
      { merchantId: 'M001', currency: 'USD', billDate: '2026-04-01', endBalance: 50 } // 不同 currency
    ]);
    const r = findPreviousBalanceSeed(tmpRoot, {
      bankName: 'DB', merchantId: 'M001', currency: 'USD', beforeBillDate: '2026-05-01'
    });
    assert.equal(r.currency, 'USD');
    assert.equal(r.endBalance, 50);
  });

  test('指定 generationMethod 时只取该生成方式的最新记录，未指定时行为不变', () => {
    writeBalanceSeedRecords(tmpRoot, 'DB', [
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-01', endBalance: 100, generationMethod: '人工录入' },
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-02', endBalance: 200, generationMethod: '通过发生额计算' }
    ]);
    const query = { bankName: 'DB', merchantId: 'M001', currency: 'CNY', beforeBillDate: '2026-05-01' };
    assert.equal(findPreviousBalanceSeed(tmpRoot, query).endBalance, 200);
    assert.equal(findPreviousBalanceSeed(tmpRoot, { ...query, generationMethod: '人工录入' }).endBalance, 100);
    assert.equal(findPreviousBalanceSeed(tmpRoot, { ...query, generationMethod: '账单里的余额' }), null);
  });

  // v3.2.24：断档锚点按银行原值口径的多种生成方式查找
  test('generationMethod 传数组时取其中任一生成方式的最新记录；空数组等同未指定', () => {
    writeBalanceSeedRecords(tmpRoot, 'DB', [
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-01', endBalance: 100, generationMethod: '人工录入' },
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-02', endBalance: 150, generationMethod: '余额账单' },
      { merchantId: 'M001', currency: 'CNY', billDate: '2026-04-03', endBalance: 200, generationMethod: '通过发生额计算' }
    ]);
    const query = { bankName: 'DB', merchantId: 'M001', currency: 'CNY', beforeBillDate: '2026-05-01' };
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
    upsertBalanceSeedRecord(tmpRoot, { templateName: 'DB-GB', merchantId: 'M001', currency: 'CNY', billDate: '2026-04-01', endBalance: 1,
      generationMethod: BALANCE_SEED_GENERATION_METHODS.statement, overwrite: true });
    upsertBalanceSeedRecord(tmpRoot, { templateName: 'DB-GB', merchantId: 'M001', currency: 'CNY', billDate: '2026-04-02', endBalance: 2,
      generationMethod: BALANCE_SEED_GENERATION_METHODS.balanceStatement, overwrite: true });
    const raw = JSON.parse(fs.readFileSync(getBalanceSeedFilePath(tmpRoot, 'DB'), 'utf8'));
    assert.deepEqual(raw.map((record) => record['生成方式']), ['账单里的余额', '余额账单']);
    assert.deepEqual(readBalanceSeedRecords(tmpRoot, 'DB').map((record) => record.generationMethod), ['账单里的余额', '余额账单']);
  });
});

// ========================================================================
// v3.2.24 余额校验：无损读取与批量补入
// ========================================================================

test.describe('appendMissingBalanceSeedRecords / readBalanceSeedRecordsStrict（v3.2.24）', () => {
  const {
    appendMissingBalanceSeedRecords,
    describeOriginalValueSeedSource,
    getBalanceSeedBackupPath,
    getBalanceSeedPendingBackupPath,
    getBalanceSeedFileIdentity,
    readBalanceSeedRecordsStrict
  } = require('../../../src/backend/balance-seed-store');
  const incoming = (merchantId, billDate, endBalance, currency = 'USD') => ({ templateName: 'DB-GB', merchantId, currency, billDate, endBalance });

  // release/v3.2.24（Codex 审查第 2 轮 P1）：写入前复查按大写比较币种，已有 usd 记录时不再追加 USD
  test('写入前复查：币种按大写比较，已有 usd 记录时交回调用方、不追加', () => {
    upsertBalanceSeedRecord(tmpRoot, { ...incoming('6222', '2026-11-26', 100, 'usd'), generationMethod: '人工录入', overwrite: true });
    const outcome = appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6222', '2026-11-26', 110, 'USD')], { generationMethod: '余额账单' });
    assert.deepEqual(outcome.written, []);
    assert.deepEqual(outcome.existing.map((item) => [item.record.currency, item.record.endBalance, item.recordCount]), [['usd', 100, 1]]);
    assert.deepEqual(readBalanceSeedRecords(tmpRoot, 'DB').map((record) => record.currency), ['usd']);
  });

  test('只追加缺失的记录，已有记录与本批内重复的交回调用方；一次写入', () => {
    upsertBalanceSeedRecord(tmpRoot, { ...incoming('6222', '2026-11-26', 100), generationMethod: '人工录入', overwrite: true });
    const before = readBalanceSeedRecords(tmpRoot, 'DB')[0];
    const records = [incoming('6222', '2026-11-26', 999), incoming('6222', '2026-11-27', 5), incoming(' 6222 ', '2026-11-27', 6), incoming('6223', '2026-11-27', 0)];
    const outcome = appendMissingBalanceSeedRecords(tmpRoot, 'DB', records, { generationMethod: '余额账单' });
    assert.deepEqual(outcome.written.map(({ incoming: source, record }) => [records.indexOf(source), record.merchantId, record.endBalance, record.generationMethod, record.templateName]), [
      [1, '6222', 5, '余额账单', 'DB-GB'], [3, '6223', 0, '余额账单', 'DB-GB']
    ]);
    assert.deepEqual(outcome.existing.map(({ incoming: source, record }) => [records.indexOf(source), record.endBalance, record.generationMethod]), [
      [0, 100, '人工录入'], [2, 5, '余额账单']
    ]);
    const stored = readBalanceSeedRecordsStrict(tmpRoot, 'DB');
    assert.equal(stored.length, 3);
    assert.deepEqual(stored.find((record) => record.billDate === '2026-11-26'), before);
    assert.equal(outcome.filePath, getBalanceSeedFilePath(tmpRoot, 'DB'));
  });

  test('没有可追加的记录时不写文件；文件不存在时无损读取为空', () => {
    assert.deepEqual(readBalanceSeedRecordsStrict(tmpRoot, 'DB'), []);
    const outcome = appendMissingBalanceSeedRecords(tmpRoot, 'DB', [], { generationMethod: '余额账单' });
    assert.deepEqual([outcome.written, outcome.existing], [[], []]);
    assert.equal(fs.existsSync(getBalanceSeedFilePath(tmpRoot, 'DB')), false);
  });

  test('文件里有读不出来的内容时报错且不改文件；缺字段的补入记录直接拒绝', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    for (const content of ['{ 损坏', '{"a":1}', '[null]', '[{"merchantId":"6222","billDate":"2026-11-26","endBalance":"待定"}]']) {
      fs.writeFileSync(filePath, content, 'utf8');
      assert.throws(
        () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
        (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE',
        content
      );
      assert.equal(fs.readFileSync(filePath, 'utf8'), content);
    }
    fs.rmSync(filePath);
    assert.throws(() => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('', '2026-11-27', 1)], { generationMethod: '余额账单' }), TypeError);
    assert.equal(fs.existsSync(filePath), false);
  });

  test('余额读成非有限数值的旧记录写回会丢：无损读取报错，不改文件', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const content = `[{"merchantId":"6222","currency":"USD","billDate":"2026-11-26","endBalance":"${'9'.repeat(310)}"}]`;
    fs.writeFileSync(filePath, content, 'utf8');
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && error.detailLines.some((line) => line.includes('余额无法按原值写回的记录：1 条'))
    );
    assert.equal(fs.readFileSync(filePath, 'utf8'), content);
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, '建设', [incoming('6223', '2026-11-27', Infinity)], { generationMethod: '余额账单' }),
      TypeError
    );
  });

  // 第 8 轮审查：账号写成 JSON 数字、位数存不下（123456789012345678 读成 …680）：补入一条无关记录会改写已有记录的主键，报错不改文件；
  //   能按原样写回的数字账号照常读取
  test('账号写成存不下全部位数的 JSON 数字：无损读取报错，补入不改文件', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const content = '[{"merchantId":123456789012345678,"currency":"USD","billDate":"2026-11-26","endBalance":1}]';
    fs.writeFileSync(filePath, content, 'utf8');
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && error.detailLines.some((line) => line.includes('账户号、币种或日期写成数字') && line.includes('1 条'))
    );
    assert.equal(fs.readFileSync(filePath, 'utf8'), content);
    fs.writeFileSync(filePath, '[{"merchantId":6222,"currency":"USD","billDate":"2026-11-26","endBalance":1}]', 'utf8');
    assert.deepEqual(readBalanceSeedRecordsStrict(tmpRoot, 'DB').map((record) => record.merchantId), ['6222']);
  });

  // 第 3 轮审查：旧记录的余额原文位数超出数值能精确保存的范围（100000000000000.01 读成 …00.02），只补另一天也会改动它
  test('余额原文存不下全部位数的旧记录：无损读取报错，补入不改文件；可精确保存的写法照常读取', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    for (const literal of ['100000000000000.01', '"100000000000000.01"', '"100,000,000,000,000.01"']) {
      const content = `[{"merchantId":"6222","currency":"USD","billDate":"2026-11-26","endBalance":${literal}}]`;
      fs.writeFileSync(filePath, content, 'utf8');
      assert.throws(
        () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
        (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && error.detailLines.some((line) => line.includes('余额无法按原值写回的记录：1 条')),
        literal
      );
      assert.equal(fs.readFileSync(filePath, 'utf8'), content, literal);
    }
    // 末尾的 0、千分位、很小的数（String 用指数表示）、指数写法都是同一个数，照常读取与补入
    for (const literal of ['1200.50', '"1,200.50"', '0.00000011920928955078125', '1.5e-7', '-0']) {
      fs.writeFileSync(filePath, `[{"merchantId":"6222","currency":"USD","billDate":"2026-11-26","endBalance":${literal}}]`, 'utf8');
      assert.equal(readBalanceSeedRecordsStrict(tmpRoot, 'DB').length, 1, literal);
    }
    const outcome = appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' });
    assert.equal(outcome.written.length, 1);
    assert.deepEqual(readBalanceSeedRecordsStrict(tmpRoot, 'DB').map((record) => record.endBalance), [0, 1]);
  });

  // 第 3 轮审查：合并用的内容与落盘前读到的不是同一版本（其间被其他程序写入）时不写，不丢掉期间新增的记录
  test('补入期间余额文件被改动：不写入，文件保持被改动后的内容，不留备份', (t) => {
    upsertBalanceSeedRecord(tmpRoot, { ...incoming('6222', '2026-11-26', 100), generationMethod: '人工录入', overwrite: true });
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const changed = `${fs.readFileSync(filePath, 'utf8').trimEnd().replace(/\]$/, '')},{"merchantId":"6224","currency":"USD","billDate":"2026-11-25","endBalance":7}]\n`;
    const originalRead = fs.readFileSync;
    let reads = 0;
    t.mock.method(fs, 'readFileSync', (target, ...rest) => {
      const result = originalRead(target, ...rest);
      if (target === filePath && (reads += 1) === 1) fs.writeFileSync(filePath, changed, 'utf8');
      return result;
    });
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_CHANGED'
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(filePath, 'utf8'), changed);
    assert.equal(fs.existsSync(getBalanceSeedBackupPath(filePath)), false);
  });

  // 第 3 轮审查：新内容已落盘、只是备份删不掉（Windows 上被占用）时照常报告写入的记录，并带出留下的备份
  test('补入完成但备份没能删除：照常返回写入的记录与备份路径', (t) => {
    upsertBalanceSeedRecord(tmpRoot, { ...incoming('6222', '2026-11-26', 100), generationMethod: '人工录入', overwrite: true });
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const backupPath = getBalanceSeedBackupPath(filePath);
    const originalRm = fs.rmSync;
    t.mock.method(fs, 'rmSync', (target, ...rest) => {
      if (target === backupPath) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return originalRm(target, ...rest);
    });
    const outcome = appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' });
    t.mock.restoreAll();
    assert.equal(outcome.written.length, 1);
    assert.equal(outcome.backupLeftPath, backupPath);
    assert.equal(fs.existsSync(backupPath), true);
    assert.equal(readBalanceSeedRecords(tmpRoot, 'DB').length, 2);
  });

  // 落盘时在指定的第几次写入处失败（先写一半内容再抛错，模拟磁盘满）。落盘都经文件句柄按 fs.writeSync 写入
  function failWriteAt(t, failingCalls) {
    const original = fs.writeSync;
    let call = 0;
    t.mock.method(fs, 'writeSync', (fd, buffer, offset, length, position) => {
      call += 1;
      if (failingCalls.includes(call)) {
        original(fd, buffer, offset, Math.min(5, length), position);
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return original(fd, buffer, offset, length, position);
    });
  }

  // 第 4 轮审查：备份写完、截断前余额文件被改动（同步盘在备份落盘期间写入）时不截断，保留对方写入的内容
  test('备份落盘期间余额文件被改动：不截断、不写入，保留被改动后的内容，不留备份', (t) => {
    upsertBalanceSeedRecord(tmpRoot, { ...incoming('6222', '2026-11-26', 100), generationMethod: '人工录入', overwrite: true });
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const changed = `${fs.readFileSync(filePath, 'utf8').trimEnd().replace(/\]$/, '')},{"merchantId":"6224","currency":"USD","billDate":"2026-11-25","endBalance":7}]\n`;
    const originalFsync = fs.fsyncSync;
    let calls = 0;
    t.mock.method(fs, 'fsyncSync', (fd) => {
      const result = originalFsync(fd);
      if ((calls += 1) === 1) fs.writeFileSync(filePath, changed, 'utf8');
      return result;
    });
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_CHANGED'
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(filePath, 'utf8'), changed);
    assert.equal(fs.existsSync(getBalanceSeedBackupPath(filePath)), false);
  });

  // Windows 不允许在文件打开期间用 rename 替换它（EPERM），别的程序也做不到这种替换，只在 POSIX 上模拟
  test('改写期间余额文件被整个替换：按被改动报错，路径上保留对方的文件，不留备份', { skip: process.platform === 'win32' }, (t) => {
    upsertBalanceSeedRecord(tmpRoot, { ...incoming('6222', '2026-11-26', 100), generationMethod: '人工录入', overwrite: true });
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const replacement = '[{"merchantId":"6229","currency":"USD","billDate":"2026-11-20","endBalance":9}]\n';
    const originalFsync = fs.fsyncSync;
    let calls = 0;
    t.mock.method(fs, 'fsyncSync', (fd) => {
      const result = originalFsync(fd);
      if ((calls += 1) === 2) {
        fs.writeFileSync(`${filePath}.other`, replacement, 'utf8');
        fs.renameSync(`${filePath}.other`, filePath);
      }
      return result;
    });
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_CHANGED'
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(filePath, 'utf8'), replacement);
    assert.equal(fs.existsSync(getBalanceSeedBackupPath(filePath)), false);
  });

  test('首次补入时余额文件被别的程序抢先创建：排他创建失败，按被改动报错，不覆盖也不删除对方的文件', (t) => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const other = '[{"merchantId":"6229","currency":"USD","billDate":"2026-11-20","endBalance":9}]\n';
    const originalOpen = fs.openSync;
    t.mock.method(fs, 'openSync', (target, flag, ...rest) => {
      if (target === filePath && flag === 'wx') {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, other, 'utf8');
      }
      return originalOpen(target, flag, ...rest);
    });
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_CHANGED'
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(filePath, 'utf8'), other);
  });

  // 第 5 轮审查：首次创建时写入期间路径被替换，不报补入成功
  test('首次创建余额文件时路径被替换：按被改动报错，路径上保留对方的文件', (t) => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const other = '[{"merchantId":"6229","currency":"USD","billDate":"2026-11-20","endBalance":9}]\n';
    const originalFsync = fs.fsyncSync;
    t.mock.method(fs, 'fsyncSync', (fd) => {
      const result = originalFsync(fd);
      fs.writeFileSync(`${filePath}.other`, other, 'utf8');
      fs.renameSync(`${filePath}.other`, filePath);
      return result;
    });
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_CHANGED'
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(filePath, 'utf8'), other);
  });

  // 第 5 轮审查：备份排他取得、写完才发布
  test('另一次补入正在写备份：不改写余额文件，不删除对方的备份', (t) => {
    upsertBalanceSeedRecord(tmpRoot, { ...incoming('6222', '2026-11-26', 100), generationMethod: '人工录入', overwrite: true });
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const pendingPath = getBalanceSeedPendingBackupPath(filePath);
    const before = fs.readFileSync(filePath, 'utf8');
    const originalOpen = fs.openSync;
    t.mock.method(fs, 'openSync', (target, flag, ...rest) => {
      if (target === pendingPath && flag === 'wx' && !fs.existsSync(pendingPath)) fs.writeFileSync(pendingPath, '对方', 'utf8');
      return originalOpen(target, flag, ...rest);
    });
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_CHANGED' && /另一次补入/.test(error.message)
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(filePath, 'utf8'), before);
    assert.equal(fs.readFileSync(pendingPath, 'utf8'), '对方');
    // 留下的「写入中」副本让之后的无损读取报错（余额文件没有被改动）
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /没有被改动/.test(error.message) && error.detailLines.some((line) => line.includes(pendingPath)));
  });

  // 第 9 轮审查：新建余额文件与已有文件的补入使用同一把互斥，持有到写完落盘
  test('新建余额文件同样持有互斥：另一次补入正在进行时不创建；创建期间「写入中」副本在，完成后删除', (t) => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const pendingPath = getBalanceSeedPendingBackupPath(filePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(pendingPath, '对方', 'utf8');
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => /另一次补入|没有写完的备份/.test(error.message)
    );
    assert.equal(fs.existsSync(filePath), false);
    assert.equal(fs.readFileSync(pendingPath, 'utf8'), '对方');
    fs.rmSync(pendingPath);
    const lockHeldWhileCreating = [];
    const originalOpen = fs.openSync;
    t.mock.method(fs, 'openSync', (target, flag, ...rest) => {
      if (target === filePath && flag === 'wx') lockHeldWhileCreating.push(fs.existsSync(pendingPath));
      return originalOpen(target, flag, ...rest);
    });
    const outcome = appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' });
    t.mock.restoreAll();
    assert.equal(outcome.written.length, 1);
    assert.deepEqual(lockHeldWhileCreating, [true]);
    assert.equal(fs.existsSync(pendingPath), false);
    assert.equal(readBalanceSeedRecordsStrict(tmpRoot, 'DB').length, 1);
  });

  // 第 10 轮审查：首次创建中断的恢复提示、标记删不掉时带出路径、文件系统不提供文件编号时不改动、带 BOM 的种子文件
  test('首次创建：中断留下的标记按首次补入提示；成功但标记删不掉时带出路径', (t) => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const pendingPath = getBalanceSeedPendingBackupPath(filePath);
    const originalWrite = fs.writeSync;
    let interrupted = false;
    t.mock.method(fs, 'writeSync', (fd, buffer, ...rest) => {
      if (!interrupted && Buffer.isBuffer(buffer) && buffer.toString('utf8').startsWith('[')) {
        interrupted = true;
        throw Object.assign(new Error('模拟中断'), { code: 'EIO' });
      }
      return originalWrite(fd, buffer, ...rest);
    });
    const originalRm = fs.rmSync;
    t.mock.method(fs, 'rmSync', (target, ...rest) => {
      if (target === pendingPath) throw Object.assign(new Error('模拟进程退出'), { code: 'EBUSY' });
      return originalRm(target, ...rest);
    });
    assert.throws(() => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }), /模拟中断/);
    t.mock.restoreAll();
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /首次补入/.test(error.message) && /记录完整就只删除「写入中」标记/.test(error.message));
    fs.rmSync(pendingPath, { force: true });
    fs.rmSync(filePath, { force: true });
    t.mock.method(fs, 'rmSync', (target, ...rest) => {
      if (target === pendingPath) throw Object.assign(new Error('被占用'), { code: 'EBUSY' });
      return originalRm(target, ...rest);
    });
    const outcome = appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' });
    t.mock.restoreAll();
    assert.equal(outcome.written.length, 1);
    assert.deepEqual(outcome.backupLeftPaths || [outcome.backupLeftPath], [pendingPath]);
    // release/v3.2.24（Codex 审查第 1 轮 P1）：写完后标记改为「已完成」，下次读取不再提示删除余额种子文件（之后可能已加了记录）
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /已完整写入/.test(error.message)
        && /请不要删除它，只删除这个标记/.test(error.message) && !/删除余额种子文件（如有）/.test(error.message));
    assert.equal(readBalanceSeedRecords(tmpRoot, 'DB').length, 1, '余额种子文件完整');
  });

  // release/v3.2.24（Codex 审查第 2 轮 P2 ⚠️ 资金口径）：首次创建写盘失败、写了一半的文件删不掉时保留「写入中」标记，
  //   下次严格读取不接受这份不完整的文件
  test('首次创建写盘失败且新文件删不掉：保留标记并带出两个路径，下次读取按中断提示', (t) => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const pendingPath = getBalanceSeedPendingBackupPath(filePath);
    const originalFsync = fs.fsyncSync;
    t.mock.method(fs, 'fsyncSync', (fd) => {
      originalFsync(fd);
      if (fs.existsSync(filePath) && fs.fstatSync(fd).ino === fs.statSync(filePath).ino) throw Object.assign(new Error('模拟写盘失败'), { code: 'EIO' });
    });
    const originalRm = fs.rmSync;
    t.mock.method(fs, 'rmSync', (target, ...rest) => {
      if (target === filePath) throw Object.assign(new Error('被占用'), { code: 'EBUSY' });
      return originalRm(target, ...rest);
    });
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /模拟写盘失败/.test(error.message) && /没能删除/.test(error.message)
        && error.detailLines.some((line) => line.includes(filePath)) && error.detailLines.some((line) => line.includes(pendingPath))
    );
    t.mock.restoreAll();
    assert.equal(fs.existsSync(filePath), true);
    assert.equal(fs.existsSync(pendingPath), true);
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /首次补入/.test(error.message));
    // 删得掉时照常清理：不留文件和标记
    fs.rmSync(pendingPath);
    fs.rmSync(filePath);
    t.mock.method(fs, 'fsyncSync', (fd) => {
      originalFsync(fd);
      if (fs.existsSync(filePath) && fs.fstatSync(fd).ino === fs.statSync(filePath).ino) throw Object.assign(new Error('模拟写盘失败'), { code: 'EIO' });
    });
    assert.throws(() => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }), /模拟写盘失败/);
    t.mock.restoreAll();
    assert.equal(fs.existsSync(filePath), false);
    assert.equal(fs.existsSync(pendingPath), false);
  });

  // release/v3.2.24（Codex 审查第 3 轮 P2）：写盘失败后读不到路径的文件编号（权限瞬断等），无法确认路径上是不是本次的文件：保留标记
  test('首次创建写盘失败且无法确认路径上的文件：保留标记，按不完整报错', (t) => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const pendingPath = getBalanceSeedPendingBackupPath(filePath);
    const originalWrite = fs.writeSync;
    let failed = false;
    t.mock.method(fs, 'writeSync', (fd, buffer, ...rest) => {
      if (!failed && Buffer.isBuffer(buffer) && buffer.toString('utf8').startsWith('[')) {
        failed = true;
        throw Object.assign(new Error('模拟写盘失败'), { code: 'EIO' });
      }
      return originalWrite(fd, buffer, ...rest);
    });
    const originalStat = fs.statSync;
    t.mock.method(fs, 'statSync', (target, ...rest) => {
      if (failed && target === filePath) throw Object.assign(new Error('权限瞬断'), { code: 'EACCES' });
      return originalStat(target, ...rest);
    });
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      // 第 4 轮 P2：无法确认路径上是不是本次的文件时不断言「不完整，请删除」，提示先备份核对
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /模拟写盘失败/.test(error.message)
        && /先备份并核对/.test(error.message) && !error.detailLines.some((line) => /请删除/.test(line))
    );
    t.mock.restoreAll();
    assert.equal(fs.existsSync(pendingPath), true);
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'), (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE');
  });

  // release/v3.2.24（Codex 审查第 6 轮 P2/P3）：空的「写入中」标记按阶段未知处理；残留备份提示先另存当前文件；读不到余额文件时
  //   不提示删除
  test('恢复提示：空标记按阶段未知、残留备份先另存核对、读不到文件时不提示删除', (t) => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const pendingPath = getBalanceSeedPendingBackupPath(filePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(pendingPath, '', 'utf8');
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /标记不完整/.test(error.message) && !/没有被改动/.test(error.message));
    // 第 7 轮 P3：标记截断在汉字的 UTF-8 字节中间（「首次」只留前 4 个字节）同样按阶段未知处理
    fs.writeFileSync(pendingPath, Buffer.from('首次补入', 'utf8').subarray(0, 4));
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /标记不完整/.test(error.message) && !/没有被改动/.test(error.message));
    fs.rmSync(pendingPath);
    fs.writeFileSync(getBalanceSeedBackupPath(filePath), '[]', 'utf8');
    // 第 7 轮 P2：先把当前文件和备份各另存一份；缺的记录用文本编辑器复制回去（余额管理不能补回）
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /先把当前的余额种子文件和备份各另存一份/.test(error.message)
        && /用文本编辑器/.test(error.message) && !/余额管理」中补回/.test(error.message));
    fs.rmSync(getBalanceSeedBackupPath(filePath));
    fs.writeFileSync(filePath, '[]', 'utf8');
    const originalRead = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (target, ...rest) => {
      if (target === filePath) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return originalRead(target, ...rest);
    });
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'FILE_READ' && /permission denied/.test(error.message) && /不要删除/.test(error.message)
        && !/损坏/.test(error.message));
  });

  // release/v3.2.24（Codex 审查第 5 轮 P2）：「写入中」标记读不出来时，不断言余额种子文件没有被改动
  test('「写入中」标记读不出来：提示先另存核对，不按没写完的备份处理', (t) => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const pendingPath = getBalanceSeedPendingBackupPath(filePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(pendingPath, 'x', 'utf8');
    const originalRead = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (target, ...rest) => {
      if (target === pendingPath) throw Object.assign(new Error('被占用'), { code: 'EBUSY' });
      return originalRead(target, ...rest);
    });
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /读不出来/.test(error.message) && !/没有被改动/.test(error.message));
  });

  // release/v3.2.24（Codex 审查第 5 轮 P2）：改写与写回都失败、路径又已被替换时，不提示直接用备份覆盖
  //   同上，Windows 上无法在文件打开期间替换，只在 POSIX 上模拟
  test('改写与写回都失败且路径已被替换：保留备份，提示先另存核对再决定是否覆盖', { skip: process.platform === 'win32' }, (t) => {
    upsertBalanceSeedRecord(tmpRoot, { ...incoming('6222', '2026-11-26', 100), generationMethod: '人工录入', overwrite: true });
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const replacement = '[{"merchantId":"6229","currency":"USD","billDate":"2026-11-20","endBalance":9}]\n';
    const originalWrite = fs.writeSync;
    let failing = false;
    t.mock.method(fs, 'writeSync', (fd, buffer, ...rest) => {
      const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer);
      if (!failing && text.includes('"6223"')) {
        failing = true;
        fs.writeFileSync(`${filePath}.other`, replacement, 'utf8');
        fs.renameSync(`${filePath}.other`, filePath);
        throw Object.assign(new Error('模拟写盘失败'), { code: 'EIO' });
      }
      if (failing && text.includes('"6222"')) throw Object.assign(new Error('模拟写回失败'), { code: 'EIO' });
      return originalWrite(fd, buffer, ...rest);
    });
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_WRITE_INTERRUPTED' && /无法确认/.test(error.message) && /先把当前的余额种子文件和备份各另存一份/.test(error.message)
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(filePath, 'utf8'), replacement);
    assert.equal(fs.existsSync(getBalanceSeedBackupPath(filePath)), true);
  });

  // release/v3.2.24（Codex 审查第 4 轮 P2）：余额已写完并落盘，写后核对时读不到路径的文件信息（权限瞬断等）：不报「没有改动」，
  //   首次创建保留「写入中」标记，改写已有文件保留补入前的备份
  test('写入成功后无法确认路径上的文件：首次创建保留标记，改写已有文件保留备份，均提示核对', (t) => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const pendingPath = getBalanceSeedPendingBackupPath(filePath);
    const originalWrite = fs.writeSync;
    const originalStat = fs.statSync;
    let written = false;
    const injectStatFailure = () => {
      written = false;
      t.mock.method(fs, 'writeSync', (fd, buffer, ...rest) => {
        const result = originalWrite(fd, buffer, ...rest);
        if (Buffer.isBuffer(buffer) && buffer.toString('utf8').includes('"6223"')) written = true;
        return result;
      });
      t.mock.method(fs, 'statSync', (target, ...rest) => {
        if (written && target === filePath) throw Object.assign(new Error('权限瞬断'), { code: 'EACCES' });
        return originalStat(target, ...rest);
      });
    };
    injectStatFailure();
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /无法确认/.test(error.message) && /先另存一份余额种子文件/.test(error.message) && /记录完整就只删除「写入中」标记/.test(error.message)
    );
    t.mock.restoreAll();
    assert.equal(fs.existsSync(pendingPath), true);
    assert.match(fs.readFileSync(filePath, 'utf8'), /"6223"/);

    fs.rmSync(pendingPath);
    fs.writeFileSync(filePath, '[{"merchantId":"6222","currency":"USD","billDate":"2026-11-26","endBalance":100}]\n', 'utf8');
    injectStatFailure();
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /先把当前的余额种子文件和备份各另存一份/.test(error.message)
        && error.context.balanceSeedBackupPath === getBalanceSeedBackupPath(filePath)
    );
    t.mock.restoreAll();
    assert.equal(fs.existsSync(getBalanceSeedBackupPath(filePath)), true);
    assert.match(fs.readFileSync(getBalanceSeedBackupPath(filePath), 'utf8'), /"6222"/);
  });

  test('文件系统不提供文件编号（ino 为 0）：不改动余额文件；带 BOM 的种子文件无损读取报错', (t) => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const originalStat = fs.statSync;
    t.mock.method(fs, 'statSync', (target, options) => {
      const stat = originalStat(target, options);
      return options && options.bigint ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: 0n }) : stat;
    });
    assert.throws(() => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /不提供文件编号/.test(error.message));
    t.mock.restoreAll();
    assert.equal(fs.existsSync(filePath), false);
    assert.equal(fs.existsSync(getBalanceSeedPendingBackupPath(filePath)), false);
    fs.writeFileSync(filePath, '\uFEFF[{"merchantId":"6222","currency":"USD","billDate":"2026-11-26","endBalance":1}]', 'utf8');
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /BOM/.test(error.message));
  });

  test('另一次补入已发布备份：不改写余额文件，保留对方的备份，本次的副本删除', (t) => {
    upsertBalanceSeedRecord(tmpRoot, { ...incoming('6222', '2026-11-26', 100), generationMethod: '人工录入', overwrite: true });
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const backupPath = getBalanceSeedBackupPath(filePath);
    const before = fs.readFileSync(filePath, 'utf8');
    const originalLink = fs.linkSync;
    t.mock.method(fs, 'linkSync', (from, to) => {
      if (to === backupPath && !fs.existsSync(backupPath)) fs.writeFileSync(backupPath, '对方的备份', 'utf8');
      return originalLink(from, to);
    });
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_CHANGED' && /另一次补入/.test(error.message)
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(filePath, 'utf8'), before);
    assert.equal(fs.readFileSync(backupPath, 'utf8'), '对方的备份');
    assert.equal(fs.existsSync(getBalanceSeedPendingBackupPath(filePath)), false);
  });

  // 第 6 轮审查：硬链接发布后「写入中」副本删不掉时不改写余额文件，提示与实际一致
  test('发布备份后「写入中」副本删不掉：撤回正式备份、不改写余额文件，下次读取的提示与实际一致', (t) => {
    upsertBalanceSeedRecord(tmpRoot, { ...incoming('6222', '2026-11-26', 100), generationMethod: '人工录入', overwrite: true });
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const pendingPath = getBalanceSeedPendingBackupPath(filePath);
    const before = fs.readFileSync(filePath, 'utf8');
    const originalRm = fs.rmSync;
    t.mock.method(fs, 'rmSync', (target, ...rest) => {
      if (target === pendingPath) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return originalRm(target, ...rest);
    });
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && /没有改动余额种子文件/.test(error.message)
        && error.detailLines.some((line) => line.includes(pendingPath))
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(filePath, 'utf8'), before);
    assert.equal(fs.existsSync(getBalanceSeedBackupPath(filePath)), false);
    assert.equal(fs.readFileSync(pendingPath, 'utf8'), before);
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'), (error) => /没有被改动/.test(error.message));
  });

  test('写备份时磁盘满：余额文件不动，不留下没写完的备份', (t) => {
    upsertBalanceSeedRecord(tmpRoot, { ...incoming('6222', '2026-11-26', 100), generationMethod: '人工录入', overwrite: true });
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const before = fs.readFileSync(filePath, 'utf8');
    failWriteAt(t, [1]);
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'ENOSPC'
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(filePath, 'utf8'), before);
    assert.equal(fs.existsSync(getBalanceSeedBackupPath(filePath)), false);
    assert.equal(fs.existsSync(getBalanceSeedPendingBackupPath(filePath)), false);
    assert.equal(readBalanceSeedRecordsStrict(tmpRoot, 'DB').length, 1);
  });

  // 第 5 轮审查：非法 UTF-8 字节不能被静默换成替换字符后写回
  test('余额文件里有非法 UTF-8 字节：无损读取报错，补入不改写原文', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const content = Buffer.concat([
      Buffer.from('[{"merchantId":"62', 'utf8'), Buffer.from([0xFF]), Buffer.from('22","currency":"USD","billDate":"2026-11-26","endBalance":1}]', 'utf8')
    ]);
    fs.writeFileSync(filePath, content);
    assert.throws(() => readBalanceSeedRecordsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && error.detailLines.some((line) => /UTF-8/.test(line)));
    assert.throws(() => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE');
    assert.deepEqual(fs.readFileSync(filePath), content);
  });

  test('补入时文件里同键有多条记录：交回已有记录并带出条数，不追加', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify([
      { merchantId: '6223', currency: 'USD', billDate: '2026-11-27', endBalance: 5, generationMethod: '人工录入' },
      { merchantId: '6223', currency: 'USD', billDate: '2026-11-27', endBalance: 1, generationMethod: '人工录入' }
    ]), 'utf8');
    const before = fs.readFileSync(filePath, 'utf8');
    const outcome = appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' });
    assert.equal(outcome.written.length, 0);
    assert.equal(outcome.existing.length, 1);
    assert.equal(outcome.existing[0].recordCount, 2);
    assert.equal(fs.readFileSync(filePath, 'utf8'), before);
  });

  test('补入写到一半失败：原有余额原样恢复，文件身份不变，不留备份', (t) => {
    upsertBalanceSeedRecord(tmpRoot, {
      templateName: 'DB-LU', merchantId: '6222', currency: 'USD', billDate: '2026-11-26', endBalance: 100, generationMethod: '人工录入'
    });
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const before = fs.readFileSync(filePath, 'utf8');
    const identity = getBalanceSeedFileIdentity(tmpRoot, 'DB');
    // 第 1 次写备份，第 2 次改写余额文件（失败），第 3 次写回原内容
    failWriteAt(t, [2]);
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'ENOSPC'
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(filePath, 'utf8'), before);
    assert.equal(getBalanceSeedFileIdentity(tmpRoot, 'DB'), identity);
    assert.equal(fs.existsSync(getBalanceSeedBackupPath(filePath)), false);
    assert.equal(readBalanceSeedRecordsStrict(tmpRoot, 'DB').length, 1);
    // 成功写入同样原地改写，文件身份不变
    appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' });
    assert.equal(getBalanceSeedFileIdentity(tmpRoot, 'DB'), identity);
    assert.equal(fs.existsSync(getBalanceSeedBackupPath(filePath)), false);
  });

  test('补入失败且原内容也写不回去：备份保留补入前的余额，之后的无损读取报错并指向备份', (t) => {
    upsertBalanceSeedRecord(tmpRoot, {
      templateName: 'DB-LU', merchantId: '6222', currency: 'USD', billDate: '2026-11-26', endBalance: 100, generationMethod: '人工录入'
    });
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const backupPath = getBalanceSeedBackupPath(filePath);
    const before = fs.readFileSync(filePath, 'utf8');
    failWriteAt(t, [2, 3]);
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'BALANCE_SEED_WRITE_INTERRUPTED' && error.detailLines.some((line) => line.includes(backupPath))
    );
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(backupPath, 'utf8'), before);
    assert.throws(
      () => readBalanceSeedRecordsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_SEED_FILE_UNSAFE' && error.detailLines.some((line) => line.includes(backupPath))
    );
    // 备份不以 .json 结尾，不会被列成一家银行的余额文件
    assert.deepEqual(listBalanceSeedBankNames(tmpRoot), ['DB']);
    // 用备份覆盖余额文件并删除备份后恢复正常
    fs.copyFileSync(backupPath, filePath);
    fs.rmSync(backupPath);
    assert.equal(readBalanceSeedRecordsStrict(tmpRoot, 'DB').length, 1);
  });

  test('新建余额文件写到一半失败：不留下写了一半的文件', (t) => {
    failWriteAt(t, [1]);
    assert.throws(
      () => appendMissingBalanceSeedRecords(tmpRoot, 'DB', [incoming('6223', '2026-11-27', 1)], { generationMethod: '余额账单' }),
      (error) => error.code === 'ENOSPC'
    );
    t.mock.restoreAll();
    assert.equal(fs.existsSync(getBalanceSeedFilePath(tmpRoot, 'DB')), false);
  });

  test('银行原值记录在替换提示里的来源说法', () => {
    assert.equal(describeOriginalValueSeedSource(['人工录入', '']), '人工补录');
    assert.equal(describeOriginalValueSeedSource(['余额账单', '余额账单']), '余额账单补入');
    assert.equal(describeOriginalValueSeedSource(['人工录入', '余额账单']), '人工补录或余额账单补入');
    assert.equal(describeOriginalValueSeedSource([]), '人工补录');
    assert.equal(describeOriginalValueSeedSource('余额账单'), '余额账单补入');
  });
});

test.describe('readBalanceAdjustmentsStrict（v3.2.24）', () => {
  const {
    getBalanceAdjustmentFilePath,
    readBalanceAdjustmentsStrict
  } = require('../../../src/backend/balance-adjustment-store');
  const write = (records) => {
    const filePath = getBalanceAdjustmentFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, typeof records === 'string' ? records : JSON.stringify(records), 'utf8');
    return filePath;
  };
  const record = (overrides = {}) => ({
    merchantId: '6222', currency: 'USD', effectiveDate: '2026-11-01', adjustmentValue: 5, templateName: 'DB-LU', ...overrides
  });

  // 第 4 轮审查：只有文件不存在按没有附加值；附加值文件夹的位置是普通文件（ENOTDIR）等读不了的情况报错
  test('附加值文件读不了（所在文件夹的位置是普通文件）：报错，不按没有附加值处理', () => {
    const filePath = getBalanceAdjustmentFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(path.dirname(filePath)), { recursive: true });
    fs.writeFileSync(path.dirname(filePath), 'not a directory', 'utf8');
    assert.throws(
      () => readBalanceAdjustmentsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_ADJUSTMENT_FILE_UNSAFE' && error.detailLines.some((line) => line.includes('ENOTDIR'))
    );
    fs.rmSync(path.dirname(filePath));
    assert.deepEqual(readBalanceAdjustmentsStrict(tmpRoot, 'DB'), []);
  });

  // Windows 上路径中某一级是普通文件时读取报 ENOENT（不是 ENOTDIR）：向上核对，第一个存在的上级不是文件夹时同样报错
  test('附加值文件读取报「不存在」、所在文件夹的位置却是普通文件（Windows 的报错方式）：报错，真的不存在时仍按没有附加值', (t) => {
    const filePath = getBalanceAdjustmentFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(path.dirname(filePath)), { recursive: true });
    fs.writeFileSync(path.dirname(filePath), 'not a directory', 'utf8');
    const originalRead = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (target, ...rest) => {
      if (target === filePath) throw Object.assign(new Error('模拟 Windows 的报错'), { code: 'ENOENT' });
      return originalRead(target, ...rest);
    });
    assert.throws(
      () => readBalanceAdjustmentsStrict(tmpRoot, 'DB'),
      (error) => error.code === 'BALANCE_ADJUSTMENT_FILE_UNSAFE' && error.detailLines.some((line) => line.includes('ENOTDIR'))
    );
    fs.rmSync(path.dirname(filePath));
    assert.deepEqual(readBalanceAdjustmentsStrict(tmpRoot, 'DB'), []);
  });

  // 第 5 轮审查：非法 UTF-8 字节报错，不被换成替换字符后由页面保存写回
  test('附加值文件里有非法 UTF-8 字节：两级读取都报错', () => {
    const filePath = getBalanceAdjustmentFilePath(tmpRoot, 'DB');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, Buffer.concat([
      Buffer.from('[{"merchantId":"62', 'utf8'), Buffer.from([0xFF]),
      Buffer.from('22","currency":"USD","effectiveDate":"2026-11-01","adjustmentValue":1}]', 'utf8')
    ]));
    for (const valueChecks of [true, false]) {
      assert.throws(() => readBalanceAdjustmentsStrict(tmpRoot, 'DB', { valueChecks }),
        (error) => error.code === 'BALANCE_ADJUSTMENT_FILE_UNSAFE' && error.detailLines.some((line) => /UTF-8/.test(line)));
    }
  });

  test('读不出来的记录：两级读取都报错（页面读取与保存据此拒绝，不会把它们覆盖掉）', () => {
    for (const content of ['{ 损坏', '{"a":1}', [null], [record(), record({ adjustmentValue: '待定' })]]) {
      write(content);
      for (const options of [undefined, { valueChecks: false }]) {
        assert.throws(
          () => readBalanceAdjustmentsStrict(tmpRoot, 'DB', options),
          (error) => error.code === 'BALANCE_ADJUSTMENT_FILE_UNSAFE' && /请先修复该文件或用备份恢复/.test(error.message)
        );
      }
    }
  });

  test('附加值不是有限数值、生效日期无效：余额校验报错；页面仍读得出来，可以在页面上改正', () => {
    for (const invalid of [{ adjustmentValue: '1e309' }, { effectiveDate: '2026-02-30' }, { effectiveDate: '20261101' }, { effectiveDate: '下月' }]) {
      write([record(), record(invalid)]);
      assert.throws(
        () => readBalanceAdjustmentsStrict(tmpRoot, 'DB'),
        (error) => error.code === 'BALANCE_ADJUSTMENT_FILE_UNSAFE' && /【余额附加值】中改正/.test(error.message),
        JSON.stringify(invalid)
      );
      assert.equal(readBalanceAdjustmentsStrict(tmpRoot, 'DB', { valueChecks: false }).length, 2);
    }
    write([record(), record({ effectiveDate: '2026-11-30', adjustmentValue: -2.5 })]);
    assert.equal(readBalanceAdjustmentsStrict(tmpRoot, 'DB').length, 2);
    assert.deepEqual(readBalanceAdjustmentsStrict(tmpRoot, '没有文件的银行'), []);
  });
});

// v3.2.25 Billflow 自动化的无交易结转（spec：changes/v3.2.25/feat/billflow-automation/spec.md §4.6、A5）
test('结转标记：只在为 true 时写入与读出；持久化的生成方式仍是「通过发生额计算」，界面显示「自动结转」', () => {
  const {
    BALANCE_SEED_CARRY_FORWARD_LABEL,
    appendMissingBalanceSeedRecords,
    formatBalanceSeedRecordMethod,
    isCarryForwardSeedRecord
  } = require('../../../src/backend/balance-seed-store');
  const outcome = appendMissingBalanceSeedRecords(tmpRoot, 'CITI', [
    { templateName: 'CITI-GB', merchantId: 'A001', currency: 'USD', billDate: '2026-11-25', endBalance: 100, carryForward: true },
    { templateName: 'CITI-GB', merchantId: 'A002', currency: 'USD', billDate: '2026-11-25', endBalance: 200 }
  ], { generationMethod: BALANCE_SEED_GENERATION_METHODS.calculated });
  assert.equal(outcome.written.length, 2);

  const persisted = JSON.parse(fs.readFileSync(getBalanceSeedFilePath(tmpRoot, 'CITI'), 'utf8'));
  assert.deepEqual(persisted.map((record) => [record.merchantId, record['生成方式'], record.carryForward]), [
    ['A001', '通过发生额计算', true],
    ['A002', '通过发生额计算', undefined]
  ]);

  const records = readBalanceSeedRecords(tmpRoot, 'CITI');
  assert.equal(records[0].carryForward, true);
  assert.equal(Object.hasOwn(records[1], 'carryForward'), false, '没有标记的记录读出时不多出字段');
  assert.equal(isCarryForwardSeedRecord(records[0]), true);
  assert.equal(isCarryForwardSeedRecord(records[1]), false);
  assert.equal(BALANCE_SEED_CARRY_FORWARD_LABEL, '自动结转');
  assert.equal(formatBalanceSeedRecordMethod(records[0]), '自动结转');
  assert.equal(formatBalanceSeedRecordMethod(records[1]), '通过发生额计算');
  // 结转记录按生成的记录处理：不是银行原值口径，不作断档后的锚点
  assert.equal(isOriginalValueSeedMethod(records[0].generationMethod), false);
});

test('结转标记：其他记录被写入时保留；本条被生成或修改覆盖后不再带标记', () => {
  const { appendMissingBalanceSeedRecords, formatBalanceSeedRecordMethod } = require('../../../src/backend/balance-seed-store');
  appendMissingBalanceSeedRecords(tmpRoot, 'CITI', [
    { templateName: 'CITI-GB', merchantId: 'A001', currency: 'USD', billDate: '2026-11-25', endBalance: 100, carryForward: true }
  ], { generationMethod: BALANCE_SEED_GENERATION_METHODS.calculated });
  // 另一条记录写入（整份文件重写）：结转标记仍在
  upsertBalanceSeedRecord(tmpRoot, {
    templateName: 'CITI-GB', merchantId: 'A002', currency: 'USD', billDate: '2026-11-25', endBalance: 5,
    generationMethod: BALANCE_SEED_GENERATION_METHODS.statement, overwrite: true
  });
  let record = readBalanceSeedRecords(tmpRoot, 'CITI').find((item) => item.merchantId === 'A001');
  assert.equal(record.carryForward, true);
  // 本条被当天的交易重新生成覆盖：标记去掉
  upsertBalanceSeedRecord(tmpRoot, {
    templateName: 'CITI-GB', merchantId: 'A001', currency: 'USD', billDate: '2026-11-25', endBalance: 130,
    generationMethod: BALANCE_SEED_GENERATION_METHODS.calculated, overwrite: true
  });
  record = readBalanceSeedRecords(tmpRoot, 'CITI').find((item) => item.merchantId === 'A001');
  assert.equal(Object.hasOwn(record, 'carryForward'), false);
  assert.equal(formatBalanceSeedRecordMethod(record), '通过发生额计算');
  // 标记不能挂在其他生成方式上：人工录入带着标记写入时不持久化
  writeBalanceSeedRecords(tmpRoot, 'CITI', [{
    templateName: 'CITI-GB', merchantId: 'A003', currency: 'USD', billDate: '2026-11-25', endBalance: 1,
    generationMethod: BALANCE_SEED_GENERATION_METHODS.manual, carryForward: true
  }]);
  const [manual] = readBalanceSeedRecords(tmpRoot, 'CITI');
  assert.equal(Object.hasOwn(manual, 'carryForward'), false);
  assert.equal(formatBalanceSeedRecordMethod(manual), '人工录入');
});

// v3.2.38 当天余额由哪些文件算出（spec：changes/v3.2.38/fix/statement-same-day-balance/spec.md §5）
test('来源文件：只写在工具生成、不是自动结转的记录上；其他记录被写入时原样保留，本条被改写后去掉', () => {
  const { appendMissingBalanceSeedRecords, importBalanceSeedRecords, readBalanceSeedRecordsStrict } = require('../../../src/backend/balance-seed-store');
  const sourceFiles = [
    { name: '上午 (1).csv', sha256: '0123456789abcdef'.repeat(2), rowCount: 3, rowsDigest: '00000000000000ff' },
    { name: '下午.csv', sha256: 'f'.repeat(32), rowCount: 1, rowsDigest: 'a'.repeat(16) }
  ];
  const upsert = (merchantId, fields) => upsertBalanceSeedRecord(tmpRoot, {
    templateName: 'CITI-GB', merchantId, currency: 'USD', billDate: '2026-12-01', endBalance: 100,
    generationMethod: BALANCE_SEED_GENERATION_METHODS.calculated, overwrite: true, ...fields
  });
  const sourcesOf = (merchantId) => {
    const pick = (records) => records.find((record) => record.merchantId === merchantId).sourceFiles;
    assert.deepEqual(pick(readBalanceSeedRecordsStrict(tmpRoot, 'CITI')), pick(readBalanceSeedRecords(tmpRoot, 'CITI')));
    return pick(readBalanceSeedRecords(tmpRoot, 'CITI'));
  };
  upsert('A001', { sourceFiles });
  upsert('A002', { sourceFiles: [], generationMethod: BALANCE_SEED_GENERATION_METHODS.statement });
  const [persisted] = JSON.parse(fs.readFileSync(getBalanceSeedFilePath(tmpRoot, 'CITI'), 'utf8'));
  assert.deepEqual([persisted.sourceFiles, persisted['生成方式']], [sourceFiles, '通过发生额计算']);
  assert.deepEqual([sourcesOf('A001'), sourcesOf('A002')], [sourceFiles, []], '没有取自文件的交易时为空数组，与没有这一项不同');

  // 其他记录被生成、结转、导入时，这两条的来源仍在
  upsert('A003', {});
  appendMissingBalanceSeedRecords(tmpRoot, 'CITI', [
    { templateName: 'CITI-GB', merchantId: 'A004', currency: 'USD', billDate: '2026-12-01', endBalance: 1, carryForward: true, sourceFiles }
  ], { generationMethod: BALANCE_SEED_GENERATION_METHODS.calculated });
  importBalanceSeedRecords(tmpRoot, 'CITI', [
    { templateName: 'CITI-GB', merchantId: 'A005', currency: 'USD', billDate: '2026-12-01', endBalance: 1, expected: null }
  ], { generationMethod: BALANCE_SEED_GENERATION_METHODS.manual, now: new Date('2026-12-02T00:00:00.000Z') });
  assert.deepEqual([sourcesOf('A001'), sourcesOf('A002'), sourcesOf('A003'), sourcesOf('A004')], [sourceFiles, [], undefined, undefined]);

  // 本条被人工修改、或由说不清来源的生成改写
  upsert('A001', { generationMethod: BALANCE_SEED_GENERATION_METHODS.manual, sourceFiles });
  upsert('A002', {});
  assert.deepEqual([sourcesOf('A001'), sourcesOf('A002')], [undefined, undefined]);
});

// ========================================================================
// v3.2.25 余额管理【导入余额】：整批导入（新增 + 替换，要么全部写入要么一条不写）
// ========================================================================

test.describe('importBalanceSeedRecords（v3.2.25）', () => {
  const {
    getBalanceSeedBackupPath,
    importBalanceSeedRecords,
    readBalanceSeedRecordsStrict
  } = require('../../../src/backend/balance-seed-store');
  const entry = (merchantId, billDate, endBalance, expected = null) => ({
    merchantId, currency: 'USD', billDate, endBalance, templateName: 'DB-GB', expected
  });
  const expectedOf = (record) => ({
    endBalance: record.endBalance, generationMethod: record.generationMethod, templateName: record.templateName, updatedAt: record.updatedAt
  });
  const now = new Date('2026-11-29T08:00:00.000Z');

  test('新增与替换一次写入：记为指定的生成方式，其余记录原样，结转标记不保留', () => {
    upsertBalanceSeedRecord(tmpRoot, { templateName: 'DB-GB', merchantId: '6222', currency: 'USD', billDate: '2026-11-26', endBalance: 100, generationMethod: '通过发生额计算', overwrite: true });
    upsertBalanceSeedRecord(tmpRoot, { templateName: 'DB-GB', merchantId: '6223', currency: 'USD', billDate: '2026-11-26', endBalance: 7, generationMethod: '账单里的余额', overwrite: true });
    const [first, untouched] = readBalanceSeedRecordsStrict(tmpRoot, 'DB');
    const outcome = importBalanceSeedRecords(tmpRoot, 'DB', [
      entry('6222', '2026-11-26', 120, expectedOf(first)),
      entry(' 6222 ', '2026-11-27', 130)
    ], { generationMethod: '人工录入', now });

    assert.deepEqual(outcome.added.map((record) => [record.merchantId, record.billDate, record.endBalance]), [['6222', '2026-11-27', 130]]);
    assert.deepEqual(outcome.replaced.map(({ previous, record }) => [previous.endBalance, record.endBalance]), [[100, 120]]);
    assert.deepEqual(outcome.conflicts, []);
    assert.equal(outcome.filePath, getBalanceSeedFilePath(tmpRoot, 'DB'));
    assert.equal(outcome.backupLeftPath, '');
    assert.equal(fs.existsSync(getBalanceSeedBackupPath(outcome.filePath)), false);
    const stored = readBalanceSeedRecordsStrict(tmpRoot, 'DB');
    assert.deepEqual(
      stored.filter((record) => record.merchantId === '6222').map((record) => [record.billDate, record.endBalance, record.generationMethod, record.updatedAt]),
      [['2026-11-26', 120, '人工录入', now.toISOString()], ['2026-11-27', 130, '人工录入', now.toISOString()]]
    );
    assert.deepEqual(stored.find((record) => record.merchantId === '6223'), untouched);
  });

  test('任何一条与预检时不同即整批不写：新增的键已有记录、替换的记录已变或已不存在', () => {
    upsertBalanceSeedRecord(tmpRoot, { templateName: 'DB-GB', merchantId: '6222', currency: 'USD', billDate: '2026-11-26', endBalance: 100, generationMethod: '人工录入', overwrite: true });
    const [record] = readBalanceSeedRecordsStrict(tmpRoot, 'DB');
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    const before = fs.readFileSync(filePath, 'utf8');
    const cases = [
      [entry('6222', '2026-11-27', 1), entry('6222', '2026-11-26', 5)],
      [entry('6222', '2026-11-27', 1), entry('6222', '2026-11-26', 5, { ...expectedOf(record), endBalance: 99 })],
      [entry('6222', '2026-11-27', 1), entry('6222', '2026-11-28', 5, expectedOf(record))]
    ];
    cases.forEach((entries) => {
      const outcome = importBalanceSeedRecords(tmpRoot, 'DB', entries, { generationMethod: '人工录入', now });
      assert.equal(outcome.conflicts.length, 1);
      assert.deepEqual([outcome.added, outcome.replaced], [[], []]);
      assert.equal(fs.readFileSync(filePath, 'utf8'), before);
    });
  });

  test('没有要写的记录时不写文件；缺字段、余额不是有限数值或本批同键重复时报错', () => {
    const filePath = getBalanceSeedFilePath(tmpRoot, 'DB');
    assert.deepEqual(importBalanceSeedRecords(tmpRoot, 'DB', []).added, []);
    assert.equal(fs.existsSync(filePath), false);
    assert.throws(() => importBalanceSeedRecords(tmpRoot, 'DB', [entry('', '2026-11-26', 1)]), /缺账户号、日期/);
    assert.throws(() => importBalanceSeedRecords(tmpRoot, 'DB', [entry('6222', '2026-11-26', Infinity)]), /不是有限数值/);
    assert.throws(() => importBalanceSeedRecords(tmpRoot, 'DB', [entry('6222', '2026-11-26', 1), entry('6222', '2026-11-26', 2)]), /出现多次/);
    assert.equal(fs.existsSync(filePath), false);
  });
});
