'use strict';

// v3.2.29 通道明细预处理（纯函数，不读库、不写文件）：
//   1. 主体：通道「主对账id」匹配上拒付明细取其公司主体，否则填 PPHK；
//   2. 一条拒付明细只对应一条通道行，再次匹配到的通道行按异常过滤，避免重复计入；
//   3. 空值：只补参与本行计算的空字段。匹配上取拒付明细同名列；没匹配上取本行其他列。
// 有值但格式不合规的字段不改，由行映射按格式异常过滤。
const { canonicalizeVccAmount } = require('./amount-rules');
const { SOURCE_TYPES, FALLBACK_CHANNEL_SUBJECT, getSourceDefinition } = require('./definitions');
const {
  TEXT_CELL_TYPES, channelAmountGroup, normalizeDate, normalizeIncomingVccCurrency
} = require('./row-mapper');

// 数值单元格只有 15 位以内的整数能无损还原成拒付明细里的文本；更长的已丢尾数，科学计数法、#N/A 等也匹配不上。
const LOSSLESS_NUMERIC_KEY = /^[1-9]\d{0,14}$/;
const VALUE_SOURCES = Object.freeze({
  disputeBillDate: '拒付明细·BillDate',
  disputeCurrency: '拒付明细·结算币种',
  disputeReceived: '拒付明细·实际到账金额',
  disputeSettlement: '拒付明细·结算金额',
  rowBillDate: '本行·账单日期',
  rowCurrency: '本行·清算币种',
  rowReceived: '本行·清算金额'
});

function text(value) {
  return String(value == null ? '' : value).trim();
}

function currencyOf(value, field) {
  try { return normalizeIncomingVccCurrency(value, field).businessCurrency; } catch (_error) { return null; }
}

function amountOf(value, field) {
  try { return canonicalizeVccAmount(value, field); } catch (_error) { return null; }
}

// findDispute(主对账ID) → { id, mainReconId, subject, billDate, settlementCurrency, settlementAmount, receivedAmount } | null
// findMatchedOrder(拒付行 id) → 库中已匹配该拒付的渠道订单号 | null
function createChannelPreprocessor({ targetMonth, findDispute, findMatchedOrder }) {
  const definition = getSourceDefinition(SOURCE_TYPES.CHANNEL);
  const { indexes, matchHeader } = definition;
  // 拒付行 id → { orderNo, inBatch }：该拒付已对应哪条通道行；inBatch 表示来自本批、尚未入库。
  const claims = new Map();

  function claimedBy(disputeId, orderNo) {
    if (!claims.has(disputeId)) {
      const existing = findMatchedOrder(disputeId);
      claims.set(disputeId, existing ? { orderNo: existing, inBatch: false } : null);
    }
    const claim = claims.get(disputeId);
    return claim && claim.orderNo !== orderNo ? claim : null;
  }

  return Object.freeze({
    // 返回 { values, subject, dispute, backfills, problem }；没有回填时 values 为原数组。
    // matchCellType：「主对账id」的单元格类型；不传时不核对（按文本处理）。
    process(sourceValues, matchCellType) {
      const matchKey = text(sourceValues[indexes[matchHeader]]);
      const dispute = findDispute(matchKey) || null;
      const result = {
        values: sourceValues,
        subject: dispute ? dispute.subject : FALLBACK_CHANNEL_SUBJECT,
        dispute,
        backfills: [],
        problem: null
      };
      const valueOf = (field) => result.values[indexes[field]];
      const isEmpty = (field) => text(valueOf(field)) === '';
      const fill = (field, value, source) => {
        if (result.values === sourceValues) result.values = [...sourceValues];
        result.backfills.push({
          field,
          original: String(sourceValues[indexes[field]] == null ? '' : sourceValues[indexes[field]]),
          corrected: value,
          source
        });
        result.values[indexes[field]] = value;
      };
      // 判为异常的行不保留半截回填：整行按原值过滤。
      const reject = (field, message) => {
        result.values = sourceValues;
        result.backfills = [];
        result.problem = { field, message };
        return result;
      };

      // 键读不准就无从判断是否有拒付，不能当作“没匹配上”填 PPHK。
      if (matchKey && matchCellType !== undefined && !TEXT_CELL_TYPES.has(matchCellType)
          && !LOSSLESS_NUMERIC_KEY.test(matchKey)) {
        // 不能提示“在 Excel 里改成文本”：位数已丢失，改完会成为合法却匹配不上的键，静默填成 PPHK。
        return reject(matchHeader, matchCellType === 'e'
          ? `${matchHeader}是错误值“${matchKey}”，无法匹配拒付明细；请填入正确的${matchHeader}后重新导入`
          : `${matchHeader}“${matchKey}”存成了数值，末尾位数可能已丢失，无法可靠匹配拒付明细；请从源系统重新导出并保持该列为文本，不要在 Excel 里直接改成文本`);
      }

      if (dispute) {
        const claim = claimedBy(dispute.id, text(valueOf(definition.keyHeader)));
        if (claim) {
          return reject(matchHeader, `一条拒付明细只能对应一条通道明细：拒付明细“${dispute.mainReconId}”已匹配${
            claim.inBatch ? '同批' : '已导入的'}渠道订单号“${claim.orderNo}”，本行未导入，请核对是否重复`);
        }
      }

      const channelName = text(valueOf('通道名称'));
      if (!channelName || channelName === 'CITI') return result;

      if (isEmpty('billdate')) {
        const billDate = dispute ? dispute.billDate : normalizeDate(valueOf('账单日期'));
        if (!billDate) return reject('billdate', 'billdate为空，且本行账单日期无法解析为具体日期，无法自动回填');
        fill('billdate', billDate, dispute ? VALUE_SOURCES.disputeBillDate : VALUE_SOURCES.rowBillDate);
      }
      // billdate 晚于账期月末时用清算币种/金额计算，结算列不参与，不补。
      if (channelAmountGroup(valueOf, targetMonth) !== 'settlement') return result;

      const currencyEmpty = isEmpty('结算币种');
      const receivedEmpty = isEmpty('实际到账金额');
      if (currencyEmpty || receivedEmpty) {
        const missing = [currencyEmpty ? '结算币种' : '', receivedEmpty ? '实际到账金额' : ''].filter(Boolean).join('、');
        const field = currencyEmpty ? '统计币种' : '通道金额';
        const origin = dispute ? '拒付明细' : '本行清算';
        const sourceCurrencyRaw = dispute ? dispute.settlementCurrency : text(valueOf('清算币种'));
        const sourceReceivedRaw = dispute ? dispute.receivedAmount : text(valueOf('清算金额'));
        const sourceCurrency = currencyOf(sourceCurrencyRaw, '币种');
        const sourceReceived = amountOf(sourceReceivedRaw, '金额');
        if (sourceCurrency === null || sourceReceived === null) {
          return reject(field, `${missing}为空，且${origin}币种或金额为空或不合规，无法自动回填`);
        }
        if (dispute && sourceReceived.startsWith('-')) {
          return reject(field, `${missing}为空，匹配的拒付明细实际到账金额为负数（${sourceReceived}），无法判断方向，未自动回填`);
        }
        // 只缺一个时，已有的那个必须与来源一致，避免拼出错误的“币种＋金额”。
        if (!currencyEmpty && currencyOf(valueOf('结算币种'), '币种') !== sourceCurrency) {
          return reject(field, `实际到账金额为空，已有结算币种“${text(valueOf('结算币种'))}”与${origin}币种“${sourceCurrencyRaw}”不一致，未自动回填`);
        }
        if (!receivedEmpty && amountOf(valueOf('实际到账金额'), '金额') !== sourceReceived) {
          return reject(field, `结算币种为空，已有实际到账金额“${text(valueOf('实际到账金额'))}”与${origin}金额“${sourceReceivedRaw}”不一致，未自动回填`);
        }
        if (currencyEmpty) {
          fill('结算币种', sourceCurrencyRaw, dispute ? VALUE_SOURCES.disputeCurrency : VALUE_SOURCES.rowCurrency);
        }
        if (receivedEmpty) {
          fill('实际到账金额', sourceReceivedRaw, dispute ? VALUE_SOURCES.disputeReceived : VALUE_SOURCES.rowReceived);
        }
      }
      // 结算金额不参与计算：只在币种与到账金额都与拒付明细一致时补，对不上就留空。
      if (dispute && isEmpty('结算金额')
          && currencyOf(valueOf('结算币种'), '币种') === dispute.settlementCurrency
          && amountOf(valueOf('实际到账金额'), '金额') === dispute.receivedAmount) {
        fill('结算金额', dispute.settlementAmount, VALUE_SOURCES.disputeSettlement);
      }
      return result;
    },
    // 行映射通过后才占用该拒付；因其他字段被过滤的行不占用。
    confirm(result, orderNo) {
      // 已入库的占用（同一行重导）保持原样，提示仍写“已导入的”。
      if (result.dispute && !claims.get(result.dispute.id)) {
        claims.set(result.dispute.id, { orderNo: text(orderNo), inBatch: true });
      }
    }
  });
}

module.exports = { VALUE_SOURCES, createChannelPreprocessor };
