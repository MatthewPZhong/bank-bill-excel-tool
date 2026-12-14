'use strict';

// v3.2.29 通道明细预处理（纯函数，不读库、不写文件）：
//   1. 主体：通道「主对账id」匹配上拒付明细取其公司主体，否则填 PPHK；
//   2. 空值：只补参与本行计算的空字段。匹配上取拒付明细同名列；没匹配上取本行其他列。
// 有值但格式不合规的字段不改，由行映射按格式异常过滤；没有计算结果的公式、分段设置了格式的文字读出来可能是空的，
// 但不是空值，同样过滤。
// 一条拒付只对应一条通道行不在这里判：逐行时还不知道哪些行会被幂等判定过滤，见 dispute-repository.js 的 rejectDuplicateDisputeClaims。
const { PARTIAL_INLINE_CELL_TYPE, UNCACHED_FORMULA_CELL_TYPE } = require('../big-table-import/row-scanner');
const { EXCEL_ERROR_LITERALS } = require('../file-service/common');
const { canonicalizeDecimal } = require('../../main-process/financial-decimal');
const { canonicalizeVccAmount } = require('./amount-rules');
const { SOURCE_TYPES, FALLBACK_CHANNEL_SUBJECT, getSourceDefinition } = require('./definitions');
const {
  TEXT_CELL_TYPES, cellText, channelAmountGroup, hasInnerControlChar, normalizeDate, normalizeIncomingVccCurrency
} = require('./row-mapper');

// 读出来可能是空的或只有一段，不能当作空值或完整内容
const UNREADABLE = Object.freeze({
  [UNCACHED_FORMULA_CELL_TYPE]: '是没有计算结果的公式，软件读不到它的值；请用 Excel 打开原表、重新计算并保存后再导入',
  [PARTIAL_INLINE_CELL_TYPE]: '的文字分段设置了格式，软件无法完整读取；请用 Excel 打开原表、另存为 .xlsx 后再导入'
});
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

// 数值单元格只存数字本身：超过 15 位的已丢末尾位数，负数和小数不会是编号，都返回 null。
// 按原文判断：先转成双精度数，1.0000000000000001 会变成 1。
function intactInteger(raw) {
  try {
    const digits = canonicalizeDecimal(raw);
    return !raw.startsWith('-') && /^\d{1,15}$/.test(digits) ? Number(digits) : null;
  } catch (_error) { return null; }
}

// findDispute(主对账ID) → { id, mainReconId, subject, billDate, settlementCurrency, settlementAmount, receivedAmount } | null
// hasDisputeNumber(整数) → 拒付明细里有没有数字部分相同的编号；只在主对账id 是数值单元格时用到
function createChannelPreprocessor({ targetMonth, findDispute, hasDisputeNumber }) {
  const definition = getSourceDefinition(SOURCE_TYPES.CHANNEL);
  const { indexes, matchHeader } = definition;
  return Object.freeze({
    // 返回 { values, subject, dispute, backfills, problem }；没有回填时 values 为原数组。
    // cellTypeOf(列名)：单元格类型（见 definitions.js 的 typedHeaders）；返回 undefined 时不核对，按文本处理。
    process(sourceValues, cellTypeOf = () => undefined) {
      const matchCellType = cellTypeOf(matchHeader);
      const matchKey = cellText(sourceValues[indexes[matchHeader]], matchCellType);
      // 数值单元格不用来匹配：读到的 123 在 Excel 里可能按 000000 的格式显示成 000123，是另一条拒付的编号。
      const storedAsNumber = matchKey !== '' && matchCellType !== undefined && !TEXT_CELL_TYPES.has(matchCellType);
      const dispute = (storedAsNumber ? null : findDispute(matchKey)) || null;
      const result = {
        values: sourceValues,
        subject: dispute ? dispute.subject : FALLBACK_CHANNEL_SUBJECT,
        dispute,
        backfills: [],
        problem: null
      };
      const valueOf = (field) => result.values[indexes[field]];
      const isEmpty = (field) => cellText(valueOf(field), cellTypeOf(field)) === '';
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
      const unreadable = (field) => Boolean(UNREADABLE[cellTypeOf(field)]);
      // 有值也可能只读到一段（1234.56 读成 34.56）：凡是本行实际用来计算的列都要核对。
      const partialOf = (...fields) => fields.find((field) => cellTypeOf(field) === PARTIAL_INLINE_CELL_TYPE);
      const rejectUnreadable = (field) => reject(field, `${field}${UNREADABLE[cellTypeOf(field)]}`);
      if (unreadable(matchHeader)) return rejectUnreadable(matchHeader);
      if (matchKey && (matchCellType === 'e' || EXCEL_ERROR_LITERALS.has(matchKey.toUpperCase()))) {
        return reject(matchHeader, `${matchHeader}是错误值“${matchKey}”，无法匹配拒付明细；请填入正确的${matchHeader}后重新导入`);
      }
      if (matchKey && matchCellType === 'b') {
        return reject(matchHeader, `${matchHeader}是逻辑值（TRUE/FALSE），无法匹配拒付明细；请填入正确的${matchHeader}后重新导入`);
      }
      if (storedAsNumber) {
        // 不能提示“在 Excel 里改成文本”：丢掉的末尾位数、前导零补不回来，改完会成为合法却匹配不上的键，静默填成 PPHK。
        const rejectNumber = (reason) => reject(matchHeader, `${matchHeader}“${matchKey}”存成了数值，${reason}；请从源系统重新导出并保持该列为文本，不要在 Excel 里直接改成文本`);
        const number = matchCellType === 'n' ? intactInteger(matchKey) : null;
        if (number === null) return rejectNumber('末尾位数可能已丢失，无法可靠匹配拒付明细');
        if (hasDisputeNumber(number)) return rejectNumber('拒付明细里有数字相同的编号，分不清是不是同一条');
      }

      if (hasInnerControlChar(matchKey)) {
        return reject(matchHeader, `${matchHeader}中间带有换行等看不见的字符，无法匹配拒付明细；请在原表中删除后重新导入`);
      }

      // 每一行都按账单日期核对账期：12/25/2026 只读到 2/25/2026 时会混进别的月份。
      if (partialOf('账单日期')) return rejectUnreadable('账单日期');
      if (unreadable('通道名称')) return rejectUnreadable('通道名称');
      const channelName = text(valueOf('通道名称'));
      const visibleName = cellText(valueOf('通道名称'), cellTypeOf('通道名称'));
      // 行映射按原文认 CITI；带着看不见的字符时会被当成别的通道，改用另一组币种、金额。
      if (channelName !== 'CITI' && visibleName.replace(/\p{Cc}/gu, '') === 'CITI') {
        return reject('通道名称', '通道名称“CITI”前后带有换行等看不见的字符，无法确定使用哪一组币种和金额；请在原表中改为 CITI 后重新导入');
      }
      if (!channelName) return result;
      if (channelName === 'CITI') {
        const partial = partialOf('交易币种', '交易金额');
        return partial ? rejectUnreadable(partial) : result;
      }
      // 通道名称是错误值时不知道是不是 CITI，也就不知道该用哪一组币种和金额；字段完整的行仍按原口径计算，需要补值的不补。
      const channelNameType = cellTypeOf('通道名称');
      const channelUnknown = !visibleName || channelNameType === 'e' || channelNameType === 'b'
        || EXCEL_ERROR_LITERALS.has(visibleName.toUpperCase());
      const rejectUnknownChannel = (field) => reject(field, `${field}为空，且通道名称“${visibleName}”不是有效的通道名称，无法确定使用哪一组币种和金额，未自动回填`);

      // 匹配的拒付明细实际到账金额为负数时看不出方向，不从它取任何值：要补的是计算用的字段时过滤，只缺结算金额时留空。
      const disputeReceived = dispute ? amountOf(dispute.receivedAmount, '金额') : null;
      const negativeDispute = disputeReceived !== null && disputeReceived.startsWith('-');
      const rejectNegativeDispute = (field, missing) => reject(field, `${missing}为空，匹配的拒付明细实际到账金额为负数（${disputeReceived}），无法判断方向，未自动回填`);

      if (partialOf('billdate')) return rejectUnreadable('billdate');
      if (isEmpty('billdate')) {
        if (unreadable('billdate')) return rejectUnreadable('billdate');
        if (channelUnknown) return rejectUnknownChannel('billdate');
        if (negativeDispute) return rejectNegativeDispute('billdate', 'billdate');
        if (!dispute && unreadable('账单日期')) return rejectUnreadable('账单日期');
        const billDate = dispute ? dispute.billDate : normalizeDate(valueOf('账单日期'), { strict: true });
        if (!billDate) return reject('billdate', 'billdate为空，且本行账单日期无法解析为具体日期，无法自动回填');
        fill('billdate', billDate, dispute ? VALUE_SOURCES.disputeBillDate : VALUE_SOURCES.rowBillDate);
      }
      // billdate 晚于账期月末时用清算币种/金额计算，结算列不参与，不补。
      const group = channelAmountGroup(valueOf, targetMonth);
      const partial = group === 'clearing' ? partialOf('清算币种', '清算金额') : partialOf('结算币种', '实际到账金额');
      if (partial) return rejectUnreadable(partial);
      if (group !== 'settlement') return result;

      const currencyEmpty = isEmpty('结算币种');
      const receivedEmpty = isEmpty('实际到账金额');
      if (currencyEmpty || receivedEmpty) {
        if (currencyEmpty && unreadable('结算币种')) return rejectUnreadable('结算币种');
        if (receivedEmpty && unreadable('实际到账金额')) return rejectUnreadable('实际到账金额');
        const missing = [currencyEmpty ? '结算币种' : '', receivedEmpty ? '实际到账金额' : ''].filter(Boolean).join('、');
        if (channelUnknown) return rejectUnknownChannel(missing);
        if (!dispute) {
          const unreadableSource = ['清算币种', '清算金额'].find(unreadable);
          if (unreadableSource) return rejectUnreadable(unreadableSource);
          if (cellTypeOf('清算金额') === 'b') return reject('清算金额', `${missing}为空，且清算金额是逻辑值（TRUE/FALSE），无法自动回填`);
        }
        const field = currencyEmpty ? '统计币种' : '通道金额';
        const origin = dispute ? '拒付明细' : '本行清算';
        const sourceCurrencyRaw = dispute ? dispute.settlementCurrency : text(valueOf('清算币种'));
        const sourceReceivedRaw = dispute ? dispute.receivedAmount : text(valueOf('清算金额'));
        const sourceCurrency = currencyOf(sourceCurrencyRaw, '币种');
        const sourceReceived = amountOf(sourceReceivedRaw, '金额');
        if (sourceCurrency === null || sourceReceived === null) {
          return reject(field, `${missing}为空，且${origin}币种或金额为空或不合规，无法自动回填`);
        }
        if (negativeDispute) return rejectNegativeDispute(field, missing);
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
      // 结算金额不参与计算：只在币种与到账金额都与拒付明细一致时补，对不上、或原表有内容但读不出来时都不补。
      if (dispute && !negativeDispute && !channelUnknown && !unreadable('结算金额') && isEmpty('结算金额')
          && currencyOf(valueOf('结算币种'), '币种') === dispute.settlementCurrency
          && amountOf(valueOf('实际到账金额'), '金额') === dispute.receivedAmount) {
        fill('结算金额', dispute.settlementAmount, VALUE_SOURCES.disputeSettlement);
      }
      return result;
    }
  });
}

module.exports = { VALUE_SOURCES, createChannelPreprocessor };
