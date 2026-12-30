'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const current = require('../../../../src/backend/xlsx/shared-strings-provider');

// v3.2.26：平盘后端清空，旧入口 backend/position-reconciliation-import/shared-strings-provider.js 随之退役。
const LEGACY_ENTRY = path.join(__dirname, '../../../../src/backend/position-reconciliation-import/shared-strings-provider.js');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xlsx-sst-contract-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'spill');
}

test('旧入口已退役；错误 constructor 的名称、错误码与明细快照保持不变', () => {
  assert.equal(fs.existsSync(LEGACY_ENTRY), false, '已退役的旧入口不得恢复');
  const lines = ['原始证据'];
  const error = new current.PositionSharedStringsError('读取失败', lines);
  lines.push('后加');
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'PositionSharedStringsError');
  assert.equal(error.code, 'position-import-parser-parity-unproven');
  assert.deepEqual(error.detailLines, ['原始证据']);
  assert.equal(current.INDEX_RECORD_BYTES, 12);
  assert.equal(current.LENGTH_PREFIX_BYTES, 4);
});

test('缺 entry 不分配磁盘；Memory close 清空原数组', async (t) => {
  const tempRoot = fixture(t);
  const empty = await current.loadSharedStringsProvider(null, null, { tempRoot, memoryBudgetBytes: 1 });
  assert.ok(empty instanceof current.MemorySharedStringsProvider);
  assert.equal(empty.get(0), undefined);
  await empty.close();
  assert.equal(fs.existsSync(tempRoot), false);
  const values = ['文本'];
  const memory = new current.MemorySharedStringsProvider(values);
  await memory.close();
  assert.deepEqual(values, []);
  assert.throws(() => memory.get(0), current.PositionSharedStringsError);
});

test('公共缺省预算保持 64 MiB/8192；覆盖的 Number 转换与 cache 校验保持', async () => {
  const defaults = new current.AdaptiveSharedStringsProvider();
  assert.equal(defaults.memoryBudgetBytes, 64 * 1024 * 1024);
  assert.equal(defaults.lruMaxEntries, 8192);
  assert.equal(defaults.cacheMaxBytes, undefined);
  assert.equal(defaults.strictClose, false);
  assert.equal(defaults.tempRoot, '');
  await defaults.close();
  const converted = new current.AdaptiveSharedStringsProvider({ memoryBudgetBytes: '128', lruMaxEntries: '2' });
  assert.equal(converted.memoryBudgetBytes, 128);
  assert.equal(converted.lruMaxEntries, 2);
  await converted.close();
  for (const options of [{ memoryBudgetBytes: null }, { lruMaxEntries: null }, { cacheMaxBytes: '32' }, { cacheMaxBytes: null }]) {
    assert.throws(() => new current.AdaptiveSharedStringsProvider(options), TypeError);
  }
});

test('跨预算才独占落盘，缓存受 entry/字节预算约束，重复 close 保持成功', async (t) => {
  const tempRoot = fixture(t);
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot, memoryBudgetBytes: 100, lruMaxEntries: 1, cacheMaxBytes: 64 });
  provider.append('a');
  assert.equal(fs.existsSync(tempRoot), false);
  provider.append('第二条'.repeat(20));
  provider.append('b');
  assert.equal(provider.mode, 'disk');
  assert.equal(provider.get(0), 'a');
  assert.equal(provider.get(1), '第二条'.repeat(20));
  assert.equal(provider.get(2), 'b');
  assert.ok(provider.cache.size <= 1);
  assert.ok(provider.cacheBytes <= 64);
  assert.equal(provider.get(-1), undefined);
  await provider.close();
  await provider.close();
  assert.equal(fs.existsSync(tempRoot), false);
});

test('替换 spill 文件后只保留替换文件并持续报告原错误', async (t) => {
  const tempRoot = fixture(t);
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot, memoryBudgetBytes: 1 });
  provider.append('溢出');
  const original = fs.promises.lstat.bind(fs.promises);
  let replaced = false;
  t.mock.method(fs.promises, 'lstat', async (file, ...args) => {
    if (file === provider.binPath && !replaced) {
      assert.equal(provider.binFd, null);
      fs.renameSync(file, file + '.original');
      fs.writeFileSync(file, '外部替换内容');
      replaced = true;
    }
    return original(file, ...args);
  });
  let failure;
  await assert.rejects(provider.close(), (error) => {
    failure = error;
    return /临时文件身份已变化/.test(error.message);
  });
  await assert.rejects(provider.close(), (error) => error === failure);
  assert.equal(fs.readFileSync(provider.binPath, 'utf8'), '外部替换内容');
});

for (const strictClose of [false, true]) test(`句柄关闭失败 strictClose=${strictClose} 保留原分支`, async (t) => {
  const tempRoot = fixture(t);
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot, memoryBudgetBytes: 1, strictClose });
  provider.append('溢出');
  const binFd = provider.binFd;
  const original = fs.closeSync.bind(fs);
  const injected = Object.assign(new Error('测试关闭失败'), { code: 'EIO' });
  let unclosed = true;
  t.after(() => { if (unclosed) original(binFd); });
  t.mock.method(fs, 'closeSync', (fd) => {
    if (fd === binFd) throw injected;
    return original(fd);
  });
  if (strictClose) {
    let failure;
    await assert.rejects(provider.close(), (error) => {
      failure = error;
      assert.deepEqual(error.errors, [injected]);
      return error instanceof AggregateError;
    });
    assert.equal(fs.existsSync(provider.binPath), true);
    await assert.rejects(provider.close(), (error) => error === failure);
  } else {
    // 非 strict 分支仍尝试身份清理；释放真实句柄，使成功路径不依赖平台删除共享模式。
    const unlink = fs.promises.unlink.bind(fs.promises);
    let cleanupAttempted = false;
    t.mock.method(fs.promises, 'unlink', async (file, ...args) => {
      if (file === provider.binPath) {
        cleanupAttempted = true;
        original(binFd); unclosed = false;
      }
      return unlink(file, ...args);
    });
    await provider.close();
    assert.equal(cleanupAttempted, true);
    assert.equal(fs.existsSync(tempRoot), false);
  }
  if (unclosed) { original(binFd); unclosed = false; }
});

test('非 strict 关闭失败后，清理被拒绝时保留文件并重复报告清理错误', async (t) => {
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1 });
  provider.append('溢出');
  const binFd = provider.binFd;
  const originalClose = fs.closeSync.bind(fs);
  const originalUnlink = fs.promises.unlink.bind(fs.promises);
  const closeFailure = Object.assign(new Error('测试关闭失败'), { code: 'EIO' });
  const cleanupFailure = Object.assign(new Error('测试文件占用'), { code: 'EPERM' });
  t.mock.method(fs, 'closeSync', (fd) => {
    if (fd === binFd) throw closeFailure;
    return originalClose(fd);
  });
  t.mock.method(fs.promises, 'unlink', async (file, ...args) => {
    if (file === provider.binPath) throw cleanupFailure;
    return originalUnlink(file, ...args);
  });
  try {
    await assert.rejects(provider.close(), (error) => error === cleanupFailure);
    await assert.rejects(provider.close(), (error) => error === cleanupFailure);
    assert.equal(fs.existsSync(provider.binPath), true);
  } finally { originalClose(binFd); }
});

// ---- v3.2.27：落盘改批量读写后的等价性与性能性质 ----

// 独立于实现计算期望的落盘字节：sst.bin 为「4 字节小端长度 + UTF-8 内容」，sst.idx 为「8 字节小端内容偏移 + 4 字节小端长度」。
function expectedSpill(values) {
  const bin = [], idx = [];
  let offset = 0;
  for (const value of values) {
    const payload = Buffer.from(value, 'utf8');
    const prefix = Buffer.alloc(4); prefix.writeUInt32LE(payload.length, 0);
    const record = Buffer.alloc(12);
    record.writeBigUInt64LE(BigInt(offset + 4), 0); record.writeUInt32LE(payload.length, 8);
    bin.push(prefix, payload); idx.push(record);
    offset += 4 + payload.length;
  }
  return { bin: Buffer.concat(bin), idx: Buffer.concat(idx) };
}

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

// 空串、多字节、代理对、接近单元格上限的长串混排；长串足以跨过 256 KiB 的写缓冲与读窗口。
function mixedValues(count, seed) {
  const next = random(seed), pieces = ['', 'a', '文本', '😀', 'Zürich', '行\n内\t换行', ' 首尾空格 '];
  return Array.from({ length: count }, (_, index) => {
    const pick = next();
    if (pick < 0.05) return '';
    if (pick < 0.07) return '长'.repeat(20000 + Math.floor(next() * 12000)) + index;
    if (pick < 0.12) return 'x'.repeat(Math.floor(next() * 5000));
    return pieces[Math.floor(next() * pieces.length)] + index + pieces[Math.floor(next() * pieces.length)];
  });
}

// 按字符截断，避免把代理对切成两半（孤立代理项落盘后读回为替换字符，往返本就不相等）。
function clip(value, length) { return Array.from(value).slice(0, length).join(''); }

function countSync(t, name) {
  const original = fs[name], counter = { calls: 0 };
  t.mock.method(fs, name, function (...args) { counter.calls += 1; return original.apply(this, args); });
  return counter;
}

test('落盘文件与独立计算的期望逐字节相同；保留模式关闭时写出尚在缓冲里的记录', async (t) => {
  const tempRoot = fixture(t);
  // 6000 条跨过 4096 条的索引缓冲；孤立代理项确认直接写入缓冲与 Buffer.from 的编码一致。
  const values = [...mixedValues(6000, 20261209), '长'.repeat(32767), '\ud800孤立代理项', '', '末条'];
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot, memoryBudgetBytes: 1, preserveOnClose: true });
  for (const value of values) provider.append(value);
  assert.equal(provider.mode, 'disk');
  assert.equal(provider.count, values.length);
  await provider.close();
  const expected = expectedSpill(values);
  assert.ok(expected.bin.length > 4 * 256 * 1024, '样本须多次写满缓冲');
  assert.ok(fs.readFileSync(path.join(tempRoot, 'sst.bin')).equals(expected.bin));
  assert.ok(fs.readFileSync(path.join(tempRoot, 'sst.idx')).equals(expected.idx));
});

test('先留内存后转落盘的记录与随后追加的记录按原顺序落盘', async (t) => {
  const tempRoot = fixture(t);
  const values = mixedValues(300, 7).map((value) => clip(value, 200));
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot, memoryBudgetBytes: 4096, preserveOnClose: true });
  provider.append(values[0]);
  assert.equal(provider.mode, 'memory');
  for (const value of values.slice(1)) provider.append(value);
  assert.equal(provider.mode, 'disk');
  values.forEach((value, index) => assert.equal(provider.get(index), value));
  await provider.close();
  const expected = expectedSpill(values);
  assert.ok(fs.readFileSync(path.join(tempRoot, 'sst.bin')).equals(expected.bin));
  assert.ok(fs.readFileSync(path.join(tempRoot, 'sst.idx')).equals(expected.idx));
});

for (const cache of [{ lruMaxEntries: 3 }, { lruMaxEntries: 64, cacheMaxBytes: 4096 }, {}]) {
  test(`追加与读取交错、顺序与随机读取的往返一致 ${JSON.stringify(cache)}`, async (t) => {
    const tempRoot = fixture(t), next = random(42);
    const values = mixedValues(5000, 99);
    const provider = new current.AdaptiveSharedStringsProvider({ tempRoot, memoryBudgetBytes: 1, ...cache });
    values.forEach((value, index) => {
      provider.append(value);
      // 刚追加、尚未写出的记录必须立刻读得到；再抽一条更早的记录。
      if (index % 37 === 0) assert.equal(provider.get(index), value);
      if (index % 53 === 0) {
        const earlier = Math.floor(next() * (index + 1));
        assert.equal(provider.get(earlier), values[earlier]);
      }
    });
    values.forEach((value, index) => assert.equal(provider.get(index), value, `顺序读取 ${index}`));
    for (let index = values.length - 1; index >= 0; index -= 1) {
      assert.equal(provider.get(index), values[index], `倒序读取 ${index}`);
    }
    for (let round = 0; round < 3000; round += 1) {
      const index = Math.floor(next() * values.length);
      assert.equal(provider.get(index), values[index], `随机读取 ${index}`);
      // 随机读取中夹一小段顺序读取，覆盖窗口的建立、续接与放弃。
      if (round % 100 === 0) {
        for (let step = 1; step <= 40 && index + step < values.length; step += 1) {
          assert.equal(provider.get(index + step), values[index + step]);
        }
      }
    }
    assert.equal(provider.get(values.length), undefined);
    assert.ok(provider.cache.size <= (cache.lruMaxEntries || 8192));
    if (cache.cacheMaxBytes) assert.ok(provider.peakCacheBytes <= cache.cacheMaxBytes);
    await provider.close();
    assert.equal(fs.existsSync(tempRoot), false);
  });
}

test('系统调用次数有界：批量写出、顺序读取按块预读、随机读取每条至多两次、不保留时关闭不写盘', async (t) => {
  const tempRoot = fixture(t), total = 20000;
  const values = Array.from({ length: total }, (_, index) => `商户订单-${index}`);
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot, memoryBudgetBytes: 1, lruMaxEntries: 4 });
  const writes = countSync(t, 'writeSync'), reads = countSync(t, 'readSync');
  for (const value of values) provider.append(value);
  // 逐条写出时为 3 × 20000 次；批量写出只在缓冲满时发生。
  assert.ok(writes.calls <= 8, `追加阶段写盘 ${writes.calls} 次`);
  assert.equal(reads.calls, 0);

  values.forEach((value, index) => assert.equal(provider.get(index), value));
  assert.equal(provider.cacheMisses, total);
  // 剩余缓冲在首次读盘前写出；顺序读取每个预读窗口两次读盘，窗口由 16 条逐次翻倍到 4096 条。
  assert.ok(writes.calls <= 10, `首次读盘后写盘共 ${writes.calls} 次`);
  assert.ok(reads.calls <= 40, `顺序读取读盘 ${reads.calls} 次`);

  // 顺序读取结束时最后一个预读窗口还留着，落在窗口内的未命中不读盘。
  const windowFirst = provider.windowFirst, inWindowReads = reads.calls;
  assert.ok(provider.windowCount > 0 && windowFirst + provider.windowCount === total);
  for (let index = total - 10; index >= total - 20; index -= 1) assert.equal(provider.get(index), values[index]);
  assert.equal(reads.calls, inWindowReads, '窗口内的未命中直接从窗口取');

  // 窗口之外、互不相邻的记录不构成顺序读取：每条恰好两次读盘（索引一次、长度前缀与内容合并一次），且不预读。
  const before = reads.calls, misses = provider.cacheMisses;
  let visited = 0;
  for (let index = windowFirst - 5; index >= 3 && visited < 2000; index -= 3, visited += 1) assert.equal(provider.get(index), values[index]);
  assert.equal(visited, 2000);
  assert.equal(provider.cacheMisses - misses, 2000);
  assert.equal(reads.calls - before, 2000 * 2, '逐条读取时为每条三次');
  assert.equal(provider.windowFirst, windowFirst, '随机读取不打乱已有窗口');

  provider.append('关闭前尚未写出');
  const atClose = writes.calls;
  await provider.close();
  assert.equal(writes.calls, atClose, '落盘文件随即删除，关闭时不写出缓冲');
  assert.equal(fs.existsSync(tempRoot), false);
});

test('缓存命中只调整最近使用顺序，条数、字节计费与命中统计保持原语义', async (t) => {
  const charge = (value) => Math.max(Buffer.byteLength(value, 'utf8'), value.length * 2) + 64;
  const values = ['甲', '乙乙', '丙丙丙', '丁丁丁丁'];
  const byEntries = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1, lruMaxEntries: 2 });
  for (const value of values) byEntries.append(value);
  assert.equal(byEntries.get(0), '甲'); assert.equal(byEntries.get(1), '乙乙');
  assert.equal(byEntries.get(0), '甲');
  assert.deepEqual([...byEntries.cache.keys()], [1, 0], '命中后移到最近使用');
  assert.equal(byEntries.get(2), '丙丙丙');
  assert.deepEqual([...byEntries.cache.keys()], [0, 2], '淘汰最久未使用的一条');
  assert.equal(byEntries.get(1), '乙乙');
  assert.deepEqual([...byEntries.cache.keys()], [2, 1]);
  assert.deepEqual([byEntries.cacheHits, byEntries.cacheMisses, byEntries.cacheBytes], [1, 4, 0]);
  await byEntries.close();

  const budget = charge(values[1]) + charge(values[2]);
  const byBytes = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1, cacheMaxBytes: budget });
  for (const value of values) byBytes.append(value);
  byBytes.get(1); byBytes.get(2);
  assert.equal(byBytes.cacheBytes, budget);
  byBytes.get(1);
  assert.equal(byBytes.cacheBytes, budget, '命中不改变计费字节数');
  assert.deepEqual([...byBytes.cache.keys()], [2, 1]);
  byBytes.get(0);
  assert.deepEqual([...byBytes.cache.keys()], [1, 0], '超出字节上限时淘汰最久未使用的一条');
  assert.equal(byBytes.cacheBytes, charge(values[1]) + charge(values[0]));
  assert.equal(byBytes.peakCacheBytes, budget);
  assert.deepEqual([byBytes.cacheHits, byBytes.cacheMisses], [1, 3]);
  await byBytes.close();
});

for (const limits of [{ lruMaxEntries: 7 }, { lruMaxEntries: 50, cacheMaxBytes: 1500 }, { lruMaxEntries: 300, cacheMaxBytes: 20000 }]) {
  test(`长序列随机访问下缓存内容与顺序同最近最少使用模型逐步一致 ${JSON.stringify(limits)}`, async (t) => {
    const charge = (value) => (limits.cacheMaxBytes ? Math.max(Buffer.byteLength(value, 'utf8'), value.length * 2) + 64 : 0);
    const next = random(2026), values = mixedValues(600, 5).map((value) => clip(value, Math.floor(next() * 120)));
    const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1, ...limits });
    for (const value of values) provider.append(value);
    // 参照模型：数组头部最久未使用；命中移到末尾，未命中追加后从头部淘汰到两个上限以内，超过字节上限的单条不入缓存。
    const model = [];
    let modelBytes = 0, hits = 0, misses = 0, peak = 0;
    for (let round = 0; round < 20000; round += 1) {
      // 八成访问集中在前 60 条以制造命中，其余均匀分布以制造淘汰。
      const index = next() < 0.8 ? Math.floor(next() * 60) : Math.floor(next() * values.length);
      assert.equal(provider.get(index), values[index]);
      const at = model.indexOf(index), bytes = charge(values[index]);
      if (at >= 0) { hits += 1; model.splice(at, 1); model.push(index); } else {
        misses += 1;
        if (!limits.cacheMaxBytes || bytes <= limits.cacheMaxBytes) {
          model.push(index); modelBytes += bytes;
          while (model.length > limits.lruMaxEntries || (limits.cacheMaxBytes && modelBytes > limits.cacheMaxBytes)) {
            modelBytes -= charge(values[model.shift()]);
          }
        }
      }
      peak = Math.max(peak, modelBytes);
      if (round % 97 === 0 || round > 19990) assert.deepEqual([...provider.cache.keys()], model, `第 ${round} 次访问后`);
      assert.equal(provider.cacheBytes, modelBytes);
    }
    assert.deepEqual([provider.cacheHits, provider.cacheMisses, provider.peakCacheBytes], [hits, misses, peak]);
    assert.ok(hits > 1000 && misses > 1000);
    await provider.close();
  });
}

// ---- v3.2.29：随机读缓存（directReadCacheBytes），逐行读表时反复出现的旧值不再每行读盘 ----

const directCharge = (value) => Math.max(Buffer.byteLength(value, 'utf8'), value.length * 2) + 64;

test('随机读缓存的参数校验；不指定时仍用原缓存', async (t) => {
  for (const options of [{ directReadCacheBytes: '32' }, { directReadCacheBytes: null }, { directReadCacheBytes: 0 },
    { directReadCacheBytes: 1 }, { directReadCacheBytes: 1024, cacheMaxBytes: 1024 }]) {
    assert.throws(() => new current.AdaptiveSharedStringsProvider(options), TypeError, JSON.stringify(options));
  }
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1 });
  assert.equal(provider.directReadCacheBytes, undefined);
  for (const value of ['甲', '乙', '丙']) provider.append(value);
  assert.equal(provider.get(2), '丙');
  assert.deepEqual([provider.cache.size, provider.recentDirect.size, provider.olderDirect.size], [1, 0, 0]);
  await provider.close();
});

for (const directReadCacheBytes of [2, 600, 20000, 64 * 1024 * 1024]) {
  test(`随机读缓存各种容量下读取结果与原文一致，缓存字节不超过上限 ${directReadCacheBytes}`, async (t) => {
    const tempRoot = fixture(t), next = random(77);
    const values = mixedValues(5000, 1213);
    const provider = new current.AdaptiveSharedStringsProvider({ tempRoot, memoryBudgetBytes: 1, directReadCacheBytes });
    const cached = () => [...provider.recentDirect.values(), ...provider.olderDirect.values()];
    values.forEach((value, index) => {
      provider.append(value);
      if (index % 37 === 0) assert.equal(provider.get(index), value);
      if (index % 53 === 0) {
        const earlier = Math.floor(next() * (index + 1));
        assert.equal(provider.get(earlier), values[earlier]);
      }
    });
    for (let round = 0; round < 20000; round += 1) {
      const index = next() < 0.7 ? Math.floor(next() * 40) : Math.floor(next() * values.length);
      assert.equal(provider.get(index), values[index], `随机读取 ${index}`);
      if (round % 100 === 0) {
        for (let step = 1; step <= 40 && index + step < values.length; step += 1) {
          assert.equal(provider.get(index + step), values[index + step]);
        }
      }
      if (round % 500 === 0) {
        assert.ok(provider.recentDirectBytes + provider.olderDirectBytes <= directReadCacheBytes);
        assert.equal([...provider.recentDirect.values()].reduce((sum, value) => sum + directCharge(value), 0), provider.recentDirectBytes);
      }
    }
    assert.ok(provider.peakCacheBytes <= directReadCacheBytes);
    assert.equal(provider.cache.size, 0, '开启后不再写原缓存');
    assert.ok(cached().every((value) => directCharge(value) <= directReadCacheBytes / 2), '超过一代容量的单条不入缓存');
    assert.equal(provider.get(values.length), undefined);
    await provider.close();
    assert.deepEqual([provider.recentDirect.size, provider.olderDirect.size], [0, 0]);
    assert.equal(fs.existsSync(tempRoot), false);
  });
}

test('逐行读表：顺序出现的新值不占缓存，反复出现的旧值只在首次回读时读盘', async (t) => {
  const rows = 4000, repeated = 300;
  // 前 repeated 条是反复出现的旧值，其后每行追加 5 个只出现一次的新值；原缓存只有 1024 条，会被新值挤掉旧值。
  const values = [];
  for (let index = 0; index < repeated; index += 1) values.push(`通道-${index}`);
  for (let row = 0; row < rows; row += 1) for (let column = 0; column < 5; column += 1) values.push(`订单-${row}-${column}`);
  const readRows = (provider) => {
    const next = random(9);
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < 5; column += 1) {
        const fresh = repeated + row * 5 + column, old = Math.floor(next() * repeated);
        assert.equal(provider.get(fresh), values[fresh]);
        assert.equal(provider.get(old), values[old]);
      }
    }
  };
  const open = (options) => {
    const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1, lruMaxEntries: 1024, ...options });
    for (const value of values) provider.append(value);
    return provider;
  };
  const before = open({});
  readRows(before);
  const after = open({ directReadCacheBytes: 1024 * 1024 });
  const reads = countSync(t, 'readSync');
  readRows(after);
  assert.equal(after.diskReads, reads.calls, '读盘统计与实际 readSync 次数一致');
  // 开头旧值多数还没进缓存，新值与旧值的直读交替出现，顺序窗口要晚几行才建立：容许少量新值走直读。
  assert.ok(after.recentDirect.size <= repeated + 60, `缓存条数 ${after.recentDirect.size}`);
  // 旧值每条至多直读一次（两次读盘），其余是顺序窗口的预读。
  assert.ok(after.diskReads <= repeated * 2 + 200, `读盘 ${after.diskReads} 次`);
  assert.ok(before.diskReads > after.diskReads * 5, `原缓存读盘 ${before.diskReads} 次`);
  await before.close();
  await after.close();
});

test('只取部分列：每隔几条取一条仍按顺序预读；从头再读一遍时重新建立预读', async (t) => {
  const rows = 6000, width = 9, repeated = 200;
  const values = Array.from({ length: repeated }, (_, index) => `旧值-${index}`);
  for (let row = 0; row < rows; row += 1) for (let column = 0; column < width; column += 1) values.push(`新值-${row}-${column}`);
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1, directReadCacheBytes: 1024 * 1024 });
  for (const value of values) provider.append(value);
  const next = random(31);
  // 每行只取一个新值（其余列不读），并回头取两个旧值；两个旧值常常挨得很近。
  const readColumn = (column) => {
    const before = provider.diskReads;
    for (let row = 0; row < rows; row += 1) {
      const fresh = repeated + row * width + column, old = Math.floor(next() * repeated);
      assert.equal(provider.get(fresh), values[fresh]);
      assert.equal(provider.get(old), values[old]);
      assert.equal(provider.get((old + 3) % repeated), values[(old + 3) % repeated]);
    }
    return provider.diskReads - before;
  };
  const first = readColumn(2);
  assert.ok(first <= repeated * 2 + 200, `首遍读盘 ${first} 次`);
  const second = readColumn(7);
  assert.ok(second <= 400, `从头再读一遍读盘 ${second} 次`);
  await provider.close();
});

test('随机读缓存整代轮换：仍在使用的旧值搬回当前代，不再使用的随上一代丢弃', async (t) => {
  const values = Array.from({ length: 400 }, (_, index) => `值${String(index).padStart(4, '0')}`);
  const one = directCharge(values[0]);
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1, directReadCacheBytes: one * 8 });
  for (const value of values) provider.append(value);
  // 倒着隔条读取，避免形成顺序预读：每代容纳 4 条。
  const visit = (index) => assert.equal(provider.get(index), values[index]);
  [399, 396, 393, 390].forEach(visit);
  assert.deepEqual([...provider.recentDirect.keys()], [399, 396, 393, 390]);
  visit(387);
  assert.deepEqual([[...provider.olderDirect.keys()], [...provider.recentDirect.keys()]], [[399, 396, 393, 390], [387]]);
  const reads = provider.diskReads;
  visit(399);
  assert.equal(provider.diskReads, reads, '上一代命中不读盘');
  [384, 381].forEach(visit);
  assert.deepEqual([...provider.recentDirect.keys()], [387, 399, 384, 381]);
  visit(378);
  assert.deepEqual([[...provider.olderDirect.keys()], [...provider.recentDirect.keys()]], [[387, 399, 384, 381], [378]]);
  const again = provider.diskReads;
  visit(399);
  assert.equal(provider.diskReads, again);
  visit(396);
  assert.equal(provider.diskReads, again + 2, '随上一代丢弃的值重新直读');
  await provider.close();
});

test('发生过淘汰后连续命中不长期持有淘汰迭代器，随后的淘汰仍按最近最少使用进行', async (t) => {
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1, lruMaxEntries: 4 });
  for (let index = 0; index < 12; index += 1) provider.append(`值${index}`);
  for (let index = 0; index < 6; index += 1) provider.get(index);
  assert.deepEqual([...provider.cache.keys()], [2, 3, 4, 5]);
  assert.notEqual(provider.evictionOrder, null);
  // 迭代器不前进时会让引擎保留旧表；连续命中超过缓存条数后必须放手。
  for (let round = 0; round < 3; round += 1) for (const index of [3, 2, 5, 4]) assert.equal(provider.get(index), `值${index}`);
  assert.equal(provider.evictionOrder, null);
  assert.deepEqual([...provider.cache.keys()], [3, 2, 5, 4]);
  assert.equal(provider.get(6), '值6');
  assert.deepEqual([...provider.cache.keys()], [2, 5, 4, 6], '淘汰的是最久未使用的 3');
  assert.equal(provider.get(2), '值2');
  assert.equal(provider.get(7), '值7');
  assert.deepEqual([...provider.cache.keys()], [4, 6, 2, 7], '命中与淘汰交替时仍淘汰最久未使用的 5');
  assert.deepEqual([provider.cacheHits, provider.cacheMisses], [13, 8]);
  await provider.close();
});

test('预读窗口内的记录按预读时的内容返回；窗口之外仍在读取时发现文件被改动', async (t) => {
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1, lruMaxEntries: 2 });
  try {
    const values = Array.from({ length: 60 }, (_, index) => `第${index}条文本`);
    for (const value of values) provider.append(value);
    assert.equal(provider.get(0), values[0]);
    assert.equal(provider.get(1), values[1]);
    assert.deepEqual([provider.windowFirst, provider.windowCount], [1, 16]);
    // 落盘文件是任务私有的临时文件；窗口建立后再被截断，窗口内的记录仍取预读时的内容。
    fs.ftruncateSync(provider.binFd, 0);
    for (let index = 2; index <= 16; index += 1) assert.equal(provider.get(index), values[index]);
    const truncated = (error) => error instanceof current.PositionSharedStringsError && /sst\.bin (payload|length prefix) 已截断/.test(error.message);
    assert.throws(() => provider.get(17), truncated, '续接窗口时读不满，按逐条路径报错');
    assert.throws(() => provider.get(40), truncated, '窗口之外的直读同样报错');
  } finally { await provider.close(); }
});

test('两条相邻访问后立即跳走：预读的字节数受上限约束，不读入后面的大段内容', async (t) => {
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1, lruMaxEntries: 2 });
  try {
    const groups = 300, long = '长文本'.repeat(1800);
    for (let group = 0; group < groups; group += 1) {
      provider.append(`编号-${group}-甲`);
      provider.append(`编号-${group}-乙`);
      for (let extra = 0; extra < 4; extra += 1) provider.append(`${group}-${extra}-${long}`);
    }
    const original = fs.readSync;
    let bytes = 0, calls = 0;
    t.mock.method(fs, 'readSync', function (...args) {
      const read = original.apply(this, args);
      bytes += read;
      calls += 1;
      return read;
    });
    for (let group = groups - 1; group >= 0; group -= 1) {
      assert.equal(provider.get(group * 6), `编号-${group}-甲`);
      assert.equal(provider.get(group * 6 + 1), `编号-${group}-乙`);
    }
    assert.equal(calls, groups * 4, '每条未命中两次读盘');
    // 每组实际需要约 60 字节；预读最多多读 16 条索引（192 字节）和不超过 4 KiB 的内容。未设字节上限时每组约 6.5 万字节。
    assert.ok(bytes <= groups * 512, `${groups} 组共读入 ${bytes} 字节`);

    // 确实在顺序读取时，字节上限随窗口续接加倍，长文本照常成批读入。
    bytes = 0; calls = 0;
    for (let index = 0; index < groups * 6; index += 1) provider.get(index);
    assert.ok(calls < groups * 6 * 2 / 3, `顺序读取 ${groups * 6} 条读盘 ${calls} 次`);
  } finally { await provider.close(); }
});

test('恰好落在窗口末尾的固定步长跳读不算顺序读取，不扩大预读', async (t) => {
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1, lruMaxEntries: 2 });
  try {
    const total = 241 + 256 * 400, text = (index) => `${String(index).padStart(8, '0')}-${'x'.repeat(51)}`;
    for (let index = 0; index < total; index += 1) provider.append(text(index));
    for (let index = 0; index <= 240; index += 1) assert.equal(provider.get(index), text(index));
    const original = fs.readSync;
    let bytes = 0;
    t.mock.method(fs, 'readSync', function (...args) {
      const read = original.apply(this, args);
      bytes += read;
      return read;
    });
    for (let index = 241; index < total; index += 256) assert.equal(provider.get(index), text(index));
    // 逐条读取每条 76 字节（索引 12 + 前缀 4 + 内容 60）。第一次跳读紧接刚被顺序读完的窗口，正当续接一段 256 条（约 19 KiB），
    //   之后的跳读都只读自己这一条；按“落在窗口末尾即扩窗”时 400 次查询读入数 MiB。
    assert.ok(bytes <= 400 * 76 + 256 * 76, `400 次跳读共读入 ${bytes} 字节`);

    // 跳读之后再逐条顺序读取，照常成批预读。
    let calls = 0;
    fs.readSync.mock.mockImplementation(function (...args) { calls += 1; return original.apply(this, args); });
    for (let index = 1000; index < 5000; index += 1) assert.equal(provider.get(index), text(index));
    assert.ok(calls < 4000 / 4, `顺序读 4000 条读盘 ${calls} 次`);
  } finally { await provider.close(); }
});

test('保留模式下载入失败：收尾不再写出缓冲，报出的仍是已映射的载入错误', async (t) => {
  const XLSX = require('xlsx');
  const { openZipWithEntries } = require('../../../../src/backend/xlsx/zip-reader');
  const { ToolboxXlsxFormatError } = require('../../../../src/backend/xlsx/xlsx-sheet-scanner');
  const tempRoot = fixture(t), file = path.join(path.dirname(tempRoot), 'source.xlsx');
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['表头'], ['第一行']]), '数据');
  XLSX.writeFile(book, file, { bookSST: true });
  const original = fs.writeSync;
  let failing = false;
  t.mock.method(fs, 'writeSync', function (...args) {
    if (failing) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    return original.apply(this, args);
  });
  for (const strictClose of [false, true]) {
    const root = `${tempRoot}-${strictClose}`;
    const { zip, entries } = await openZipWithEntries('source.xlsx', file, {});
    try {
      failing = true;
      await assert.rejects(current.loadSharedStringsProvider(zip, entries.get('xl/sharedStrings.xml'),
        { sourceFile: 'source.xlsx', tempRoot: root, memoryBudgetBytes: 1, preserveOnClose: true, strictClose }),
      (error) => error instanceof ToolboxXlsxFormatError && error.code === 'TOOLBOX_XLSX_FORMAT_INVALID' && /ENOSPC/.test(error.message),
      `strictClose=${strictClose}`);
    } finally {
      failing = false;
      await zip.close();
    }
    assert.equal(fs.existsSync(root), true, '保留模式不删除落盘目录');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('预读范围内其他记录读盘出错不影响当前这一条；出错的那一条自己被请求时照常报错', async (t) => {
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1, lruMaxEntries: 2 });
  try {
    const values = Array.from({ length: 40 }, (_, index) => `第${index}条文本`), offsets = [];
    let offset = 0;
    for (const value of values) {
      provider.append(value);
      offsets.push(offset);
      offset += 4 + Buffer.byteLength(value, 'utf8');
    }
    const badStart = offsets[9], badEnd = offsets[10];
    const original = fs.readSync;
    t.mock.method(fs, 'readSync', function (fd, buffer, bufferOffset, length, position) {
      if (fd === provider.binFd && position < badEnd && position + length > badStart) {
        throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
      }
      return original.call(this, fd, buffer, bufferOffset, length, position);
    });
    for (let index = 0; index <= 8; index += 1) assert.equal(provider.get(index), values[index], `第 ${index} 条`);
    assert.throws(() => provider.get(9), { code: 'EIO' });
    for (let index = 10; index < 40; index += 1) assert.equal(provider.get(index), values[index], `第 ${index} 条`);
    assert.throws(() => provider.get(9), { code: 'EIO' });
  } finally { await provider.close(); }
});

test('索引缓冲写出失败时本条不进入任何缓冲，恢复后继续追加不会让索引与内容错位', async (t) => {
  const original = fs.writeSync;
  let failIndexWrites = false;
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1, preserveOnClose: true });
  t.mock.method(fs, 'writeSync', function (fd, ...args) {
    return failIndexWrites && fd === provider.idxFd ? 0 : original.call(this, fd, ...args);
  });
  const values = Array.from({ length: 4096 }, (_, index) => `第${index}条`);
  for (const value of values) provider.append(value);
  failIndexWrites = true;
  const incomplete = (error) => error instanceof current.PositionSharedStringsError && /sst\.idx 写入不完整/.test(error.message);
  assert.throws(() => provider.append('failed'), incomplete, '第 4097 条需要先写出已满的索引缓冲');
  assert.equal(provider.count, 4096);
  failIndexWrites = false;
  provider.append('actual');
  values.push('actual');
  provider.append('之后一条');
  values.push('之后一条');
  assert.equal(provider.count, values.length);
  assert.equal(provider.get(4096), 'actual');
  assert.equal(provider.get(4097), '之后一条');
  assert.equal(provider.get(4095), values[4095]);
  await provider.close();
  const expected = expectedSpill(values);
  assert.ok(fs.readFileSync(provider.binPath).equals(expected.bin));
  assert.ok(fs.readFileSync(provider.idxPath).equals(expected.idx));
});

test('经载入函数打开工作簿：写盘失败在打开阶段报出并清理私有目录；打开成功时缓冲已全部写出', async (t) => {
  const XLSX = require('xlsx');
  const { openRichWorkbook } = require('../../../../src/backend/xlsx/rich-workbook');
  const tempRoot = fixture(t), directory = path.dirname(tempRoot), file = path.join(directory, 'source.xlsx');
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['表头'], ['第一行'], ['第二行😀']]), '数据');
  XLSX.writeFile(book, file, { bookSST: true });
  const original = fs.writeSync;
  let failing = true;
  t.mock.method(fs, 'writeSync', function (...args) { return failing ? 0 : original.apply(this, args); });
  await assert.rejects(openRichWorkbook(file, { sstTempRoot: tempRoot, memoryBudgetBytes: 1 }),
    (error) => error instanceof current.PositionSharedStringsError && /写入不完整/.test(error.message));
  assert.equal(fs.existsSync(tempRoot), false, '打开失败时不留下落盘目录');

  // 写盘抛系统错误（如磁盘写满）时，末批写出与缓冲写满时的写出得到同一种对外错误。
  const { ToolboxXlsxFormatError } = require('../../../../src/backend/xlsx/xlsx-sheet-scanner');
  const mapped = (error) => error instanceof ToolboxXlsxFormatError && error.code === 'TOOLBOX_XLSX_FORMAT_INVALID' && /sharedStrings\.xml 不是完整有效的 XML：ENOSPC/.test(error.message);
  let throwAfterWrites = 0;
  fs.writeSync.mock.mockImplementation(function (...args) {
    if (throwAfterWrites > 0) { throwAfterWrites -= 1; return original.apply(this, args); }
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  });
  await assert.rejects(openRichWorkbook(file, { sstTempRoot: tempRoot, memoryBudgetBytes: 1 }), mapped, '末批写出失败');
  assert.equal(fs.existsSync(tempRoot), false);
  const bigFile = path.join(directory, 'big.xlsx'), bigBook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(bigBook, XLSX.utils.aoa_to_sheet(Array.from({ length: 5000 }, (_, index) => [`第${index}行`])), '数据');
  fs.writeSync.mock.mockImplementation(original);
  XLSX.writeFile(bigBook, bigFile, { bookSST: true });
  fs.writeSync.mock.mockImplementation(function () {
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  });
  await assert.rejects(openRichWorkbook(bigFile, { sstTempRoot: tempRoot, memoryBudgetBytes: 1 }), mapped, '缓冲写满时写出失败');
  assert.equal(fs.existsSync(tempRoot), false);
  fs.writeSync.mock.mockImplementation(function (...args) { return failing ? 0 : original.apply(this, args); });

  failing = false;
  const opened = await openRichWorkbook(file, { sstTempRoot: tempRoot, memoryBudgetBytes: 1 });
  try {
    assert.equal(opened.sharedStrings.mode, 'disk');
    assert.deepEqual([opened.sharedStrings.binWriteLength, opened.sharedStrings.idxWriteLength], [0, 0]);
    // 打开之后磁盘再写不进去也不影响读取：没有留到首次读取才写出的数据。
    failing = true;
    const rows = [];
    await opened.scan((row) => rows.push(row));
    assert.equal(rows.length, 3);
    assert.equal(opened.sharedStrings.get(2), '第二行😀');
  } finally { await opened.close(); }
  assert.equal(fs.existsSync(tempRoot), false);
});

test('载入途中执行期检查主动中止时原样透出，不当作 XML 无效，并清理私有目录（B231）', async (t) => {
  const XLSX = require('xlsx');
  const { openRichWorkbook } = require('../../../../src/backend/xlsx/rich-workbook');
  const tempRoot = fixture(t), file = path.join(path.dirname(tempRoot), 'source.xlsx');
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(Array.from({ length: 20000 }, (_, index) => [`第${index}行`])), '数据');
  XLSX.writeFile(book, file, { bookSST: true });
  for (const passes of [0, 2]) {
    const aborted = Object.assign(new Error('系统可用内存已降至安全余量以下'), { code: 'EXECUTION_SYSTEM_MEMORY_PRESSURE' });
    let checks = 0;
    const cancelToken = { get cancelled() { checks += 1; if (checks > passes) throw aborted; return false; } };
    await assert.rejects(openRichWorkbook(file, { sstTempRoot: tempRoot, memoryBudgetBytes: 1, cancelToken }), (error) => error === aborted);
    assert.equal(checks, passes + 1, '中止后不再继续检查');
    assert.equal(fs.existsSync(tempRoot), false);
  }
  // 主动取消仍是原来的取消错误。
  await assert.rejects(openRichWorkbook(file, { sstTempRoot: tempRoot, memoryBudgetBytes: 1, cancelToken: { cancelled: true } }),
    (error) => error.code === 'TOOLBOX_XLSX_CANCELLED' && /读取已取消/.test(error.message));
  assert.equal(fs.existsSync(tempRoot), false);
});

// 落盘文件被外部改动时，报错与逐条读取时相同；顺序（预读窗口）与单条直读两条路径都要覆盖。
const CORRUPTIONS = [
  ['索引偏移为 0', /sst\.idx offset 非法/, (p) => fs.writeSync(p.idxFd, Buffer.alloc(8), 0, 8, 5 * 12)],
  ['索引偏移超出安全范围', /sst\.idx offset 超出安全范围/, (p) => fs.writeSync(p.idxFd, Buffer.alloc(8, 0xff), 0, 8, 5 * 12)],
  ['索引长度与前缀不一致', /sst\.bin 与 sst\.idx 长度不一致/, (p) => {
    const length = Buffer.alloc(4); length.writeUInt32LE(3, 0); fs.writeSync(p.idxFd, length, 0, 4, 5 * 12 + 8);
  }],
  ['前缀被改写', /sst\.bin 与 sst\.idx 长度不一致/, (p, offsets) => {
    const length = Buffer.alloc(4); length.writeUInt32LE(1, 0); fs.writeSync(p.binFd, length, 0, 4, offsets[5] - 4);
  }],
  ['内容不是有效 UTF-8', /sst\.bin 包含无效 UTF-8 或超长文本/, (p, offsets) => fs.writeSync(p.binFd, Buffer.from([0xff, 0xfe]), 0, 2, offsets[5])],
  ['内容文件被截断', /sst\.bin (payload|length prefix) 已截断/, (p, offsets) => fs.ftruncateSync(p.binFd, offsets[5] + 2)],
  ['索引文件被截断', /sst\.idx 已截断/, (p) => fs.ftruncateSync(p.idxFd, 5 * 12 + 6)]
];
for (const [name, expected, corrupt] of CORRUPTIONS) {
  for (const access of ['顺序', '直读']) {
    test(`落盘文件异常「${name}」经${access}读取报出原有错误`, async (t) => {
      const provider = new current.AdaptiveSharedStringsProvider({ tempRoot: fixture(t), memoryBudgetBytes: 1 });
      try {
        const values = Array.from({ length: 40 }, (_, index) => `第${index}条文本`), offsets = [];
        let offset = 0;
        for (const value of values) {
          provider.append(value);
          offsets.push(offset + 4);
          offset += 4 + Buffer.byteLength(value, 'utf8');
        }
        assert.equal(provider.get(0), values[0]);
        corrupt(provider, offsets);
        const isExpected = (error) => error instanceof current.PositionSharedStringsError && expected.test(error.message);
        if (access === '顺序') {
          for (let index = 1; index < 5; index += 1) assert.equal(provider.get(index), values[index]);
          assert.throws(() => provider.get(5), isExpected);
        }
        assert.throws(() => provider.get(5), isExpected);
        assert.equal(provider.get(4), values[4]);
      } finally { await provider.close(); }
    });
  }
}

test('写盘失败在写出缓冲的时点以原错误类型报出；保留模式关闭时写不出必须报错', async (t) => {
  const original = fs.writeSync;
  let failing = false;
  t.mock.method(fs, 'writeSync', function (...args) { return failing ? 0 : original.apply(this, args); });
  const tempRoot = fixture(t);
  const provider = new current.AdaptiveSharedStringsProvider({ tempRoot, memoryBudgetBytes: 1 });
  failing = true;
  provider.append('尚在缓冲');
  assert.throws(() => provider.get(0), (error) => error instanceof current.PositionSharedStringsError && /写入不完整/.test(error.message));
  failing = false;
  assert.equal(provider.get(0), '尚在缓冲', '写出恢复后数据不丢');
  await provider.close();
  assert.equal(fs.existsSync(tempRoot), false);

  for (const strictClose of [false, true]) {
    const preserved = new current.AdaptiveSharedStringsProvider({
      tempRoot: path.join(path.dirname(tempRoot), `preserved-${strictClose}`), memoryBudgetBytes: 1, preserveOnClose: true, strictClose
    });
    preserved.append('保留');
    failing = true;
    let failure;
    await assert.rejects(preserved.close(), (error) => {
      failure = error;
      const cause = strictClose ? error.errors[0] : error;
      return (!strictClose || error instanceof AggregateError) && /写入不完整/.test(cause.message);
    });
    failing = false;
    await assert.rejects(preserved.close(), (error) => error === failure);
    assert.equal(preserved.binFd, null);
  }
});

test('keepLeadingBom：落盘后取回的文字与写入的一字不差，开头的 U+FEFF 也在；缺省时照旧去掉它', async (t) => {
  const values = ['\ufeff00123', '\ufeff\ufeff', 'a\ufeffb', '普通', '\ufeff'];
  for (const [keepLeadingBom, expected] of [[true, values], [undefined, ['00123', '\ufeff', 'a\ufeffb', '普通', '']]]) {
    const options = { memoryBudgetBytes: 1, lruMaxEntries: 1, keepLeadingBom };
    const owner = new current.AdaptiveSharedStringsProvider({ ...options, tempRoot: fixture(t) });
    for (const value of values) owner.append(value);
    const reader = current.openSpilledSharedStrings(owner.describeSpill(), options);
    for (const provider of [owner, reader]) assert.deepEqual(values.map((_value, index) => provider.get(index)), expected);
    await reader.close();
    await owner.close();
  }
});

test('另一个线程只读打开已落盘的共享字符串：逐值相同，不能写入，关闭不删文件；内存模式没有可共用的文件', async (t) => {
  const tempRoot = fixture(t);
  const options = { memoryBudgetBytes: 64, lruMaxEntries: 8192, directReadCacheBytes: 4096 };
  const owner = new current.AdaptiveSharedStringsProvider({ ...options, tempRoot });
  owner.append('还在内存里');
  assert.equal(owner.describeSpill(), null);
  const values = ['还在内存里'];
  for (let index = 1; index < 3000; index += 1) {
    values.push(index % 7 === 0 ? '' : `值${index}${'长'.repeat(index % 40)}`);
    owner.append(values[index]);
  }
  // 写缓冲里还有没写出的记录：取得位置之前必须全部写出。
  const spill = structuredClone(owner.describeSpill());
  assert.equal(spill.count, values.length);
  const readers = [current.openSpilledSharedStrings(spill, options), current.openSpilledSharedStrings(spill)];
  for (const reader of readers) {
    for (let index = 0; index < values.length; index += 1) assert.equal(reader.get(index), values[index]);
    for (let index = values.length - 1; index >= 0; index -= 13) assert.equal(reader.get(index), values[index]);
    assert.equal(reader.get(values.length), undefined);
    assert.throws(() => reader.append('不能写'), current.PositionSharedStringsError);
    await reader.close();
    assert.throws(() => reader.get(0), current.PositionSharedStringsError);
  }
  assert.equal(owner.get(2999), values[2999], '只读方关闭后，文件仍归原实例使用');
  fs.truncateSync(spill.idxPath, spill.count * current.INDEX_RECORD_BYTES - 1);
  assert.throws(() => current.openSpilledSharedStrings(spill), /不完整/);
  await owner.close();
  assert.equal(fs.existsSync(tempRoot), false);
  assert.throws(() => owner.describeSpill(), current.PositionSharedStringsError);
  assert.throws(() => current.openSpilledSharedStrings(spill), { code: 'ENOENT' });
});
