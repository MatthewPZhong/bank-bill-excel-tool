'use strict';

// v3.2.28 中台退款订单回填「根据特征值匹配」（L5b，精准层最后一层）。🔴 资金红线：命中即回填 SUCCESS。
//   取值、比较与配置解析的单元覆盖见 refund-feature-value.test.js。

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  runRound5RefundOrderBackfill,
  matchFeatureValue,
  RESULT_ERROR,
  RESULT_NOTICE,
  HIT_TYPE_PRECISE,
  HIT_TYPE_FUZZY,
  FEATURE_VALUE_ERROR_NOTE
} = require('../../../../src/main-process/scenario-engines/r5-refund-order-backfill');
const { resolveFeatureValueMatchConfig } = require('../../../../src/main-process/scenario-engines/refund-feature-value');

// 银行行：Channel 非 JPM、付款人/卡号为空、附言无 MTX/DTD，L1–L6 均不会命中（S1 只比 ChannelOrderNo/CustomerRef）。
function bank(id, overrides = {}) {
  return {
    _rowId: id,
    FundType: 'Ach Return',
    MerchantId: 'M1',
    Currency: 'USD',
    'Credit Amount': '0',
    'Debit Amount': '100',
    Channel: 'CH',
    '地区': '',
    BillDate: '2026-07-16',
    ReconciliationId: `RECON-${id}`,
    ChannelOrderNo: `CO-${id}`,
    CustomerRef: '',
    'Extra Information': '',
    'Payment Detail': 'REF-ZQ7781',
    'Drawee Name': '',
    'Drawee CardNo': '',
    'Payee CardNo': '',
    ...overrides
  };
}

// valueDate 默认远早于 BillDate（超出 S4 21 天窗），只有特征值层能命中；层序用例另设窗内日期。
function refund(serial, payNo, overrides = {}) {
  return {
    '流水号': serial,
    '状态': 'SUBMITTED',
    '银行大账号': 'M1',
    '币种': 'USD',
    '退款金额': '100',
    '银行打款流水号': payNo,
    '附言': '',
    '付款人名称': '',
    '付款卡号': '',
    '虚拟卡号': '',
    valueDate: '2026-01-01',
    ...overrides
  };
}

function deposit(bizId, reconId, customerRef, overrides = {}) {
  return {
    BizId: bizId,
    BillDate: '2026-06-30',
    ValueDate: '2026-06-30',
    Channel: 'CH',
    '地区': '',
    MerchantId: 'M9',
    Currency: 'USD',
    'Credit Amount': '100',
    'Debit Amount': '0',
    ReconciliationId: reconId,
    ChannelOrderNo: '',
    CustomerRef: customerRef,
    'Payment Detail': '',
    FundType: 'Inbound',
    ...overrides
  };
}

const FEATURE = {
  id: '1', name: '参考号', sourceField: 'Payment Detail', separator: 'partial',
  length: null, letterPrefixCount: null, digitsOnly: false, sample: '', partialStart: 5
};

function enabled(rule = {}, extra = {}) {
  return {
    featureValueMatchEnabled: true,
    featureValues: [FEATURE],
    featureValueMatchRule: { depositField: 'CustomerRef', operator: '等于', featureValueId: '1', ...rule },
    ...extra
  };
}

const HIT_DETAIL = '"银行对账单Payment Detail里的特征值ZQ7781"匹配上了"银行对账单入金表CustomerRef的ZQ7781"'
  + '（特征值「参考号」，规则：入金银行对账单CustomerRef等于特征值）';

describe('关闭与兼容', () => {
  test('未勾选、勾选为非 true、老配置缺键：结果与不传配置逐字一致', () => {
    const args = () => [[bank('b1')], [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', 'ZQ7781')]];
    const baseline = runRound5RefundOrderBackfill(...args(), {});
    assert.equal(baseline.backfillRows.length, 0);
    assert.equal(baseline.unmatchedRows.length, 1);
    for (const options of [
      { featureValueMatchEnabled: false, featureValues: [FEATURE], featureValueMatchRule: enabled().featureValueMatchRule },
      { featureValueMatchEnabled: 'true', featureValues: [FEATURE], featureValueMatchRule: enabled().featureValueMatchRule },
      { featureValues: [FEATURE], featureValueMatchRule: enabled().featureValueMatchRule }
    ]) {
      assert.deepEqual(runRound5RefundOrderBackfill(...args(), options), baseline, JSON.stringify(options.featureValueMatchEnabled));
    }
  });
});

describe('命中与回填', () => {
  test('勾选且命中：精准命中，详情写明特征值与规则，只标银行侧取值列，入金 BizId 进跨期提醒', () => {
    const result = runRound5RefundOrderBackfill(
      [bank('b1')], [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', 'ZQ7781')], enabled()
    );
    assert.equal(result.unmatchedRows.length, 0);
    assert.equal(result.backfillRows.length, 1);
    const row = result.backfillRows[0];
    assert.equal(row['退款单号'], 'R1');
    assert.equal(row['状态'], 'SUCCESS');
    assert.equal(row['渠道流水号'], 'RECON-b1');
    assert.equal(row['命中类型'], HIT_TYPE_PRECISE);
    assert.equal(row['匹配命中详情'], HIT_DETAIL);
    assert.deepEqual(row._matchedColumns, ['Payment Detail']);
    assert.equal(row._bridgeDepositBizId, 'BIZ-1');
    assert.deepEqual(result.hitDepositBizIds, ['BIZ-1']);
    assert.deepEqual(result.warnings, []);
  });

  test('包含：入金值包含特征值即命中；区分大小写', () => {
    const hit = runRound5RefundOrderBackfill(
      [bank('b1')], [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', 'CUST ZQ7781 X')], enabled({ operator: '包含' })
    );
    assert.equal(hit.backfillRows.length, 1);
    assert.match(hit.backfillRows[0]['匹配命中详情'], /入金表CustomerRef的CUST ZQ7781 X"（特征值「参考号」，规则：入金银行对账单CustomerRef包含特征值）$/);
    const missArgs = () => [[bank('b1')], [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', 'cust zq7781')]];
    const miss = runRound5RefundOrderBackfill(...missArgs(), enabled({ operator: '包含' }));
    assert.equal(miss.backfillRows.length, 0);
    assert.deepEqual(miss, runRound5RefundOrderBackfill(...missArgs(), {}), '不命中时与未勾选结果相同');
  });

  test('二跳：经入金 ChannelOrderNo 同样命中；可按其他入金字段比较', () => {
    const result = runRound5RefundOrderBackfill(
      [bank('b1')], [refund('R1', 'PAY-1')],
      [deposit('BIZ-1', 'OTHER', '', { ChannelOrderNo: 'PAY-1', 'Payment Detail': 'WIRE ZQ7781 IN' })],
      enabled({ depositField: 'Payment Detail', operator: '包含' })
    );
    assert.equal(result.backfillRows.length, 1);
    assert.equal(result.backfillRows[0]._bridgeDepositBizId, 'BIZ-1');
  });

  test('不命中（结果与未勾选相同）：流水号为空、入金表找不到流水号、取不到特征值、入金值为空', () => {
    const cases = [
      () => [[bank('b1')], [refund('R1', '')], [deposit('BIZ-1', 'PAY-1', 'ZQ7781')]],
      () => [[bank('b1')], [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-X', 'ZQ7781')]],
      () => [[bank('b1', { 'Payment Detail': 'REF' })], [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', 'ZQ7781')]],
      () => [[bank('b1')], [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', '')]]
    ];
    for (const args of cases) {
      const result = runRound5RefundOrderBackfill(...args(), enabled());
      assert.equal(result.backfillRows.length, 0);
      assert.deepEqual(result, runRound5RefundOrderBackfill(...args(), {}));
    }
  });

  test('fail-closed：入金值含 _xHHHH_ 转义写法或为丢精度的大数、银行单元格为丢精度的大数时不命中', () => {
    const cases = [
      [bank('b1'), deposit('BIZ-1', 'PAY-1', 'ZQ7781_x000D_'), { operator: '包含' }],
      [bank('b1', { 'Payment Detail': 12345678901234567890 }), deposit('BIZ-1', 'PAY-1', '12345678901234567890'), {}],
      [bank('b1', { 'Payment Detail': 'REF-1234567890123456789' }), deposit('BIZ-1', 'PAY-1', 12345678901234567890), { operator: '包含' }],
      // 入金表按数值存放的长流水号落库为舍入后的标准写法文本（<v>9007199254740993</v> → '9007199254740992'）
      [bank('b1', { 'Payment Detail': 'REF-9007199254740992' }), deposit('BIZ-1', 'PAY-1', '9007199254740992'), {}],
      [bank('b1', { 'Payment Detail': 'REF-1234567890123450' }), deposit('BIZ-1', 'PAY-1', '1234567890123450'), { operator: '包含' }]
    ];
    for (const [bankRow, depositRow, rule] of cases) {
      const result = runRound5RefundOrderBackfill([bankRow], [refund('R1', 'PAY-1')], [depositRow], enabled(rule));
      assert.equal(result.backfillRows.length, 0, JSON.stringify(depositRow.CustomerRef));
    }
  });

  test('fail-closed：银行单元格含 _xHHHH_ 写法时整格不取值（截取后片段里已看不出写法）', () => {
    const options = enabled({}, { featureValues: [{ ...FEATURE, partialStart: 6 }] });
    const result = runRound5RefundOrderBackfill(
      [bank('b1', { 'Payment Detail': 'REF-_x0031_' })], [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', 'x0031_')], options
    );
    assert.equal(result.backfillRows.length, 0);
  });

  test('fail-closed：退款单打款流水号是可能已丢精度的长数字写法时不二跳（可能对上另一张退款单的入金行）', () => {
    const lossy = '9007199254740992';
    const miss = runRound5RefundOrderBackfill(
      [bank('b1')], [refund('R1', lossy)], [deposit('BIZ-1', lossy, 'ZQ7781')], enabled()
    );
    assert.equal(miss.backfillRows.length, 0);
    // 文本存放的长流水号（不是数值的标准写法）照常二跳
    const exact = '9007199254740993';
    const hit = runRound5RefundOrderBackfill(
      [bank('b1')], [refund('R1', exact)], [deposit('BIZ-1', exact, 'ZQ7781')], enabled()
    );
    assert.equal(hit.backfillRows.length, 1);
  });

  test('fail-closed：打款流水号按数值读入、与入金表另一个键按数值相同而写法不同时不二跳（带补零格式的 00123 读入即为 123）', () => {
    // 入金表同时有 00123 与 123，只有 123 那笔的 CustomerRef 对得上特征值：退款单的 123 可能是 00123 丢了前导零，不命中
    const ambiguousDeposits = () => [deposit('BIZ-PAD', '00123', 'OTHER'), deposit('BIZ-1', '123', 'ZQ7781')];
    const miss = runRound5RefundOrderBackfill([bank('b1')], [refund('R1', '123')], ambiguousDeposits(), enabled());
    assert.equal(miss.backfillRows.length, 0);
    assert.deepEqual(miss, runRound5RefundOrderBackfill([bank('b1')], [refund('R1', '123')], ambiguousDeposits(), {}), '与未勾选结果相同');
    // 写法不同的另一个键在 ChannelOrderNo、或是 123.0 这类小数写法，同样分不清
    for (const other of [
      deposit('BIZ-PAD', 'X', 'OTHER', { ChannelOrderNo: '000123' }),
      deposit('BIZ-PAD', '123.0', 'OTHER')
    ]) {
      const result = runRound5RefundOrderBackfill([bank('b1')], [refund('R1', '123')], [other, deposit('BIZ-1', '123', 'ZQ7781')], enabled());
      assert.equal(result.backfillRows.length, 0, JSON.stringify([other.ReconciliationId, other.ChannelOrderNo]));
    }
    // 入金表只有 123：照常命中；流水号是 00123（只能读自文本单元格，原文可信）：按原文二跳到 00123 那笔
    const plain = runRound5RefundOrderBackfill([bank('b1')], [refund('R1', '123')], [deposit('BIZ-1', '123', 'ZQ7781')], enabled());
    assert.equal(plain.backfillRows.length, 1);
    const padded = runRound5RefundOrderBackfill(
      [bank('b1')], [refund('R1', '00123')], [deposit('BIZ-1', '00123', 'ZQ7781'), deposit('BIZ-2', '123', 'OTHER')], enabled()
    );
    assert.equal(padded.backfillRows.length, 1);
    assert.equal(padded.backfillRows[0]._bridgeDepositBizId, 'BIZ-1');
  });

  test('fail-closed：银行取值单元格按数值读入（补零格式的 00123 读入即为 123）、入金表所选字段有按数值相同而写法不同的值时，这条银行行不参与本层', () => {
    const whole = enabled({}, { featureValues: [{ ...FEATURE, partialStart: 1 }] });
    const refunds = () => [refund('R-PAD', 'PAY-PAD'), refund('R1', 'PAY-1')];
    // 两张同组退款单分别二跳到 CustomerRef 为 00123、123 的入金行：银行单元格的 123 可能是 00123 丢了前导零，不命中
    for (const [cell, padded] of [[123, '00123'], ['123', '00123'], [123, '123.0']]) {
      const deposits = () => [deposit('BIZ-PAD', 'PAY-PAD', padded), deposit('BIZ-1', 'PAY-1', '123')];
      const miss = runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': cell })], refunds(), deposits(), whole);
      assert.equal(miss.backfillRows.length, 0, JSON.stringify([cell, padded]));
      assert.deepEqual(miss, runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': cell })], refunds(), deposits(), {}),
        '与未勾选结果相同');
    }
    // 入金表所选字段只有 123：照常命中；银行单元格是文本 00123（原文可信）：按原文命中 00123 那笔
    const plain = runRound5RefundOrderBackfill(
      [bank('b1', { 'Payment Detail': 123 })], [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', '123')], whole
    );
    assert.equal(plain.backfillRows.length, 1);
    const text = runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': '00123' })], refunds(),
      [deposit('BIZ-PAD', 'PAY-PAD', '00123'), deposit('BIZ-1', 'PAY-1', '123')], whole);
    assert.equal(text.backfillRows.length, 1);
    assert.equal(text.backfillRows[0]._bridgeDepositBizId, 'BIZ-PAD');
  });

  test('fail-closed：银行取值单元格读到数值时，「包含」与截取后的特征值都无法确认显示原文，这条银行行不参与本层', () => {
    // 显示 0012345678、读入 12345678：入金 REF-12345678/W 包含读入值，显示值却对应 REF-0012345678/A 那笔
    const contains = enabled({ operator: '包含' }, { featureValues: [{ ...FEATURE, partialStart: 1 }] });
    const deposits = () => [deposit('BIZ-PAD', 'PAY-PAD', 'REF-0012345678/A'), deposit('BIZ-1', 'PAY-1', 'REF-12345678/W')];
    const miss = runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': 12345678 })], [refund('R1', 'PAY-1')], deposits(), contains);
    assert.equal(miss.backfillRows.length, 0);
    assert.deepEqual(miss, runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': 12345678 })], [refund('R1', 'PAY-1')], deposits(), {}),
      '与未勾选结果相同');
    // 同一取值写在文本单元格里（原文可信）：照常命中
    const text = runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': '12345678' })], [refund('R1', 'PAY-1')], deposits(), contains);
    assert.equal(text.backfillRows.length, 1);
    // 「等于」从第 3 位截取：数值单元格不参与，文本单元格照常命中
    const sliced = enabled({}, { featureValues: [{ ...FEATURE, partialStart: 3 }] });
    const sliceDeposits = () => [deposit('BIZ-1', 'PAY-1', '345678')];
    assert.equal(runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': 12345678 })], [refund('R1', 'PAY-1')], sliceDeposits(), sliced)
      .backfillRows.length, 0);
    assert.equal(runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': '12345678' })], [refund('R1', 'PAY-1')], sliceDeposits(), sliced)
      .backfillRows.length, 1);
  });

  test('fail-closed：数值单元格按拆分、长度、纯数字等条件取值时同样不参与本层（显示 0012345678 取不到长度 8 的特征值，读入值却取得到）', () => {
    const split = enabled({}, {
      featureValues: [{ ...FEATURE, separator: 'slash', length: 8, digitsOnly: true, partialStart: null }]
    });
    const deposits = () => [deposit('BIZ-1', 'PAY-1', '12345678')];
    const numeric = runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': 12345678 })], [refund('R1', 'PAY-1')], deposits(), split);
    assert.equal(numeric.backfillRows.length, 0);
    assert.deepEqual(numeric, runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': 12345678 })], [refund('R1', 'PAY-1')], deposits(), {}),
      '与未勾选结果相同');
    // 文本单元格（原文可信）照常命中
    assert.equal(runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': 'X/12345678' })], [refund('R1', 'PAY-1')], deposits(), split)
      .backfillRows.length, 1);
  });

  test('fail-closed：前序场景按链接表改写、是数值标准写法的银行取值按数值单元格处理；改写成的文本编号与未改写的字段照常参与', () => {
    const contains = enabled({ operator: '包含' }, { featureValues: [{ ...FEATURE, partialStart: 1 }] });
    const deposits = () => [deposit('BIZ-1', 'PAY-1', 'REF-12345678/W')];
    const rewritten = (row, column) => column === 'Payment Detail';
    const run = (cell, isRewrittenBankValue) => runRound5RefundOrderBackfill(
      [bank('b1', { 'Payment Detail': cell })], [refund('R1', 'PAY-1')], deposits(), { ...contains, isRewrittenBankValue }
    ).backfillRows.length;
    // 链接表里显示 0012345678、读入 12345678 的数值，改写进银行行后成了文本 12345678：显示原文无从确认，不命中
    assert.equal(run('12345678', rewritten), 0);
    // 没有被改写（银行对账单原有的文本）、或改写成的不是数值标准写法（文本编号）：照常命中
    assert.equal(run('12345678', () => false), 1);
    assert.equal(run('12345678', undefined), 1);
    const textRef = runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': 'PAY0012345678' })], [refund('R1', 'PAY-1')],
      [deposit('BIZ-1', 'PAY-1', 'X-PAY0012345678')], { ...contains, isRewrittenBankValue: rewritten });
    assert.equal(textRef.backfillRows.length, 1);
  });

  test('fail-closed：Excel 错误值的写法（#N/A 等）不作为命中依据；逻辑值单元格不参与本层', () => {
    // 入金表 CustomerRef 是 =NA() 等公式错误格（落库为 #N/A），银行附言恰好含 #N/A
    const errorDeposit = runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': 'REF-#N/A' })], [refund('R1', 'PAY-1')],
      [deposit('BIZ-1', 'PAY-1', '#N/A')], enabled());
    assert.equal(errorDeposit.backfillRows.length, 0);
    const whole = enabled({}, { featureValues: [{ ...FEATURE, partialStart: 1 }] });
    // 银行取值单元格本身是错误值的写法
    assert.equal(runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': '#N/A' })], [refund('R1', 'PAY-1')],
      [deposit('BIZ-1', 'PAY-1', '#N/A')], whole).backfillRows.length, 0);
    assert.equal(runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': '#REF!' })], [refund('R1', 'PAY-1')],
      [deposit('BIZ-1', 'PAY-1', 'X#REF!')], enabled({ operator: '包含' }, { featureValues: [{ ...FEATURE, partialStart: 1 }] }))
      .backfillRows.length, 0);
    // 银行格是逻辑值 TRUE（读入为 true）：同组两张退款单的入金 CustomerRef 为逻辑值 TRUE（落库 TRUE）与文本 true，不按小写命中
    const refunds = () => [refund('R-BOOL', 'PAY-BOOL'), refund('R-TEXT', 'PAY-TEXT')];
    const deposits = () => [deposit('BIZ-BOOL', 'PAY-BOOL', 'TRUE'), deposit('BIZ-TEXT', 'PAY-TEXT', 'true')];
    const bool = runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': true })], refunds(), deposits(), whole);
    assert.equal(bool.backfillRows.length, 0);
    assert.deepEqual(bool, runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': true })], refunds(), deposits(), {}), '与未勾选结果相同');
    // 文本 TRUE 照常按原文命中
    const text = runRound5RefundOrderBackfill([bank('b1', { 'Payment Detail': 'TRUE' })], refunds(), deposits(), whole);
    assert.equal(text.backfillRows.length, 1);
    assert.equal(text.backfillRows[0]._bridgeDepositBizId, 'BIZ-BOOL');
  });

  test('fail-closed：打款流水号是 Excel 错误值的写法（#N/A）时不二跳，不对上入金表里同样是 #N/A 的无关入金行', () => {
    // 入金 ReconciliationId 或 ChannelOrderNo 为 #N/A 的那一行 CustomerRef 恰好是 ZQ7781（银行附言 REF-ZQ7781 第 5 位起）
    for (const deposits of [
      [deposit('BIZ-NA', '#N/A', 'ZQ7781')],
      [deposit('BIZ-NA', 'OTHER', 'ZQ7781', { ChannelOrderNo: '#N/A' })]
    ]) {
      const result = runRound5RefundOrderBackfill([bank('b1')], [refund('R1', '#N/A')], deposits, enabled());
      assert.equal(result.backfillRows.length, 0, JSON.stringify(deposits[0]));
      assert.deepEqual(result, runRound5RefundOrderBackfill([bank('b1')], [refund('R1', '#N/A')], deposits, {}), '与未勾选结果相同');
    }
  });

  test('命中详情：取值超过 1000 个字符时截断并注明（整份回填文件不因一格超长写不出来），Excel 写不进的字符换成 [U+XXXX]', () => {
    const longValue = 'A'.repeat(16400);
    const options = enabled({}, { featureValues: [{ ...FEATURE, partialStart: 1 }] });
    const result = runRound5RefundOrderBackfill(
      [bank('b1', { 'Payment Detail': longValue })], [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', longValue)], options
    );
    assert.equal(result.backfillRows.length, 1);
    const clipped = `${'A'.repeat(1000)}…（已截断，共 16400 个字符）`;
    assert.equal(result.backfillRows[0]['匹配命中详情'],
      `"银行对账单Payment Detail里的特征值${clipped}"匹配上了"银行对账单入金表CustomerRef的${clipped}"`
      + '（特征值「参考号」，规则：入金银行对账单CustomerRef等于特征值）');
    const odd = runRound5RefundOrderBackfill(
      [bank('b1', { 'Payment Detail': 'REF-ZQ\uFFFE81' })], [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', 'ZQ\uFFFE81')], enabled()
    );
    assert.equal(odd.backfillRows.length, 1);
    assert.equal(odd.backfillRows[0]['匹配命中详情'],
      '"银行对账单Payment Detail里的特征值ZQ[U+FFFE]81"匹配上了"银行对账单入金表CustomerRef的ZQ[U+FFFE]81"'
      + '（特征值「参考号」，规则：入金银行对账单CustomerRef等于特征值）');
  });

  test('只在同一「大账号+币种+金额」分组内：金额不同的退款单特征值对得上也不命中', () => {
    const result = runRound5RefundOrderBackfill(
      [bank('b1')], [refund('R1', 'PAY-1', { '退款金额': '200' })], [deposit('BIZ-1', 'PAY-1', 'ZQ7781')], enabled()
    );
    assert.equal(result.backfillRows.length, 0);
    assert.equal(result.unmatchedRows.length, 1);
    assert.equal(result.unmatchedRows[0]['结果类型'], RESULT_NOTICE);
  });
});

describe('层序：精准层最后一层（L5 之后、S3c 与 S4 之前）', () => {
  test('L1 能命中时仍由 S1 回填（特征值层不改写已有精准结果）', () => {
    const result = runRound5RefundOrderBackfill(
      [bank('b1', { ChannelOrderNo: 'PAY-1' })], [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', 'ZQ7781')], enabled()
    );
    assert.equal(result.backfillRows.length, 1);
    assert.equal(result.backfillRows[0]['命中类型'], HIT_TYPE_PRECISE);
    assert.doesNotMatch(result.backfillRows[0]['匹配命中详情'], /特征值/);
  });

  test('原本 S4 模糊命中的行：勾选后改为特征值精准命中', () => {
    const args = () => [[bank('b1')], [refund('R1', 'PAY-1', { valueDate: '2026-07-10' })], [deposit('BIZ-1', 'PAY-1', 'ZQ7781')]];
    const before = runRound5RefundOrderBackfill(...args(), {});
    assert.equal(before.backfillRows[0]['命中类型'], HIT_TYPE_FUZZY);
    const after = runRound5RefundOrderBackfill(...args(), enabled());
    assert.equal(after.backfillRows[0]['命中类型'], HIT_TYPE_PRECISE);
    assert.equal(after.backfillRows[0]['匹配命中详情'], HIT_DETAIL);
  });
});

describe('多笔：沿用精准层报错-人工介入并锁定，文字末尾标注「（特征值匹配）」', () => {
  test('一条银行行命中多张退款单：报错，相关退款单不再进 S4 与流水号模糊兜底', () => {
    const result = runRound5RefundOrderBackfill(
      [bank('b1')],
      [refund('R1', 'PAY-1', { valueDate: '2026-07-10' }), refund('R2', 'PAY-2', { valueDate: '2026-07-10' })],
      [deposit('BIZ-1', 'PAY-1', 'ZQ7781'), deposit('BIZ-2', 'PAY-2', 'ZQ7781')],
      enabled({}, { bankPaymentSerialFuzzyMatchEnabled: true })
    );
    assert.equal(result.backfillRows.length, 0);
    assert.equal(result.unmatchedRows.length, 1);
    assert.equal(result.unmatchedRows[0]['结果类型'], RESULT_ERROR);
    assert.equal(result.unmatchedRows[0]['报错/提示信息'], `【报错】关联到 2 条退款订单，无法消歧，请人工介入${FEATURE_VALUE_ERROR_NOTE}`);
    assert.deepEqual(result.warnings.map((w) => [w.code, w.message]), [
      ['refund-backfill-multi-match', `银行行关联到 2 条退款订单，报错人工介入${FEATURE_VALUE_ERROR_NOTE}`]
    ]);
    assert.deepEqual(result.hitDepositBizIds, []);
  });

  test('多条银行行命中同一张退款单：反向多笔报错，该退款单锁定', () => {
    const result = runRound5RefundOrderBackfill(
      [bank('b1'), bank('b2')],
      [refund('R1', 'PAY-1', { valueDate: '2026-07-10' })],
      [deposit('BIZ-1', 'PAY-1', 'ZQ7781')],
      enabled()
    );
    assert.equal(result.backfillRows.length, 0);
    const errors = result.unmatchedRows.filter((row) => row['结果类型'] === RESULT_ERROR);
    assert.equal(errors.length, 2);
    for (const row of errors) {
      assert.equal(row['报错/提示信息'], `【报错】与其他银行行同时关联到同一退款订单，无法消歧，请人工介入${FEATURE_VALUE_ERROR_NOTE}`);
    }
    assert.deepEqual([...new Set(result.warnings.map((w) => w.code))], ['refund-backfill-reverse-multi-match']);
  });

  test('其他层的多笔报错文字不变（勾选特征值匹配后 S1 多笔仍无标注）', () => {
    const result = runRound5RefundOrderBackfill(
      [bank('b1', { ChannelOrderNo: 'PAY-1' })],
      [refund('R1', 'PAY-1'), refund('R2', 'PAY-1')],
      [deposit('BIZ-1', 'PAY-1', 'ZQ7781')],
      enabled()
    );
    assert.equal(result.unmatchedRows[0]['报错/提示信息'], '【报错】关联到 2 条退款订单，无法消歧，请人工介入');
  });
});

describe('配置无效', () => {
  test('告警 refund-backfill-invalid-feature-value-match，本层跳过、其余结果与未勾选相同', () => {
    const args = () => [[bank('b1')], [refund('R1', 'PAY-1', { valueDate: '2026-07-10' })], [deposit('BIZ-1', 'PAY-1', 'ZQ7781')]];
    const disabled = runRound5RefundOrderBackfill(...args(), {});
    const invalid = runRound5RefundOrderBackfill(...args(), enabled({ operator: '不等于' }));
    assert.deepEqual(invalid.backfillRows, disabled.backfillRows);
    assert.deepEqual(invalid.unmatchedRows, disabled.unmatchedRows);
    assert.deepEqual(invalid.warnings.map((w) => [w.rowId, w.code, w.message]), [[
      null,
      'refund-backfill-invalid-feature-value-match',
      '已勾选「根据特征值匹配」，但匹配规则的比较方式「不等于」不受支持（仅支持等于、包含），本次未执行特征值匹配，其余匹配照常进行。'
        + '请在「退款订单回填设置」中检查【管理】与【匹配规则】后重新保存。'
    ]]);
  });

  test('无可对账数据（空池早退）时同样提示', () => {
    const result = runRound5RefundOrderBackfill([], [], [], { featureValueMatchEnabled: true });
    assert.deepEqual(result.warnings.map((w) => w.code), ['refund-backfill-invalid-feature-value-match']);
    assert.match(result.warnings[0].message, /尚未设置特征值匹配规则/);
  });
});

describe('matchFeatureValue', () => {
  const cfg = resolveFeatureValueMatchConfig({
    enabled: true, featureValues: [FEATURE], rule: { depositField: 'CustomerRef', operator: '包含', featureValueId: '1' }
  });

  test('逐张退款单最多一条 hit，hit 带详情、标黄列与入金 BizId（归一）', () => {
    const deps = [deposit(' BIZ-1 ', 'PAY-1', 'A ZQ7781'), deposit('BIZ-2', 'PAY-2', 'B ZQ7781'), deposit('BIZ-3', 'PAY-3', 'none')];
    const hits = matchFeatureValue(bank('b1'), [refund('R1', 'PAY-1'), refund('R2', 'PAY-2'), refund('R3', 'PAY-3')], deps, null, cfg);
    assert.deepEqual(hits.map((hit) => [hit.refundRow['流水号'], hit._matchedColumns, hit._depositBizId]), [
      ['R1', ['Payment Detail'], 'BIZ-1'],
      ['R2', ['Payment Detail'], 'BIZ-2']
    ]);
  });

  test('配置为空或取不到特征值：不命中', () => {
    assert.deepEqual(matchFeatureValue(bank('b1'), [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', 'ZQ7781')], null, null), []);
    assert.deepEqual(matchFeatureValue(bank('b1', { 'Payment Detail': 'ABCD' }), [refund('R1', 'PAY-1')], [deposit('BIZ-1', 'PAY-1', 'ZQ7781')], null, cfg), []);
  });
});
