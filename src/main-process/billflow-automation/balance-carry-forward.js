'use strict';

// v3.2.25 Billflow 自动化：无交易结转（spec §4.6，资金口径 A5）。纯计算，不读写磁盘。
//   对每个账号 + 币种、任务区间内的每一天：当天已有记录则不动；没有则沿用上一日余额补一条。
//   结转记录 = 上一日银行原值 + 截至该日的余额附加值：
//     - 上一日记录是生成的（账单里的余额 / 通过发生额计算，含此前的结转）：存的是输出值，已含截至其日期的附加值，先扣回；
//     - 上一日记录是银行原值（人工录入 / 余额账单）：直接使用。
//   与 statement-generation-business.js 的 statementSeedOriginalBalance、balance-check 的 comparableSeedBalance 同口径。
//   结转记录的生成方式沿用「通过发生额计算」并带 carryForward 标记：使用时照常扣回附加值，不作断档后的锚点。

const {
  BALANCE_SEED_GENERATION_METHODS,
  isOriginalValueSeedMethod
} = require('../../backend/balance-seed-store');
const { resolveBalanceAdjustment } = require('../../backend/balance-adjustment-store');
const { sumAmounts } = require('../../backend/file-service');
const { listDateLabels, shiftDateLabel } = require('./exchange-protocol');

function accountKeyOf(record) {
  return JSON.stringify([String(record.merchantId), String(record.currency)]);
}

function adjustmentAt(adjustments, merchantId, currency, dateLabel) {
  return resolveBalanceAdjustment(Array.isArray(adjustments) ? adjustments : [], { merchantId, currency, dateLabel }) || 0;
}

// 记录的银行原值：生成的记录扣回截至其日期的余额附加值，银行原值口径的记录原样返回。
function originalBalanceOf(record, adjustments) {
  if (isOriginalValueSeedMethod(record.generationMethod)) return record.endBalance;
  const adjustment = adjustmentAt(adjustments, record.merchantId, record.currency, record.billDate);
  return adjustment ? sumAmounts([record.endBalance, -adjustment]) : record.endBalance;
}

// 余额账单里的输出值：与生成的记录同一口径（银行原值 + 截至当日的余额附加值）。
//   生成的记录（含结转）存的就是输出值；银行原值口径的记录（人工录入 / 余额账单）叠加截至其日期的附加值。
function outputBalanceOf(record, adjustments) {
  if (!isOriginalValueSeedMethod(record.generationMethod)) return record.endBalance;
  const adjustment = adjustmentAt(adjustments, record.merchantId, record.currency, record.billDate);
  return adjustment ? sumAmounts([record.endBalance, adjustment]) : record.endBalance;
}

// 由上一日记录结转到 dateLabel 的余额（输出值）：上一日银行原值 + 截至 dateLabel 的余额附加值。
function carriedBalanceFrom(previous, adjustments, dateLabel) {
  const adjustment = adjustmentAt(adjustments, previous.merchantId, previous.currency, dateLabel);
  const original = originalBalanceOf(previous, adjustments);
  return adjustment ? sumAmounts([original, adjustment]) : original;
}

// records：该渠道 / 模板在余额管理里可见的全部记录（不限日期），决定要结转哪些账号。
// chainRecords：同一份余额文件里的全部记录（缺省同 records）。余额文件按 账号 + 币种 + 日期 唯一，一个账号在一份文件里
//   只有一条余额链；多个渠道共用一份文件时，“当天有没有记录”“上一日余额是哪条”按整份文件判断，不按某个渠道能看到的
//   部分判断（否则另一个渠道刚写入的记录会被当成缺失，误报断档）。
// adjustments：该银行的余额附加值。
// 返回：
//   additions  —— 要补入的结转记录（按账号、日期升序）；
//   gaps       —— 断档的账号（上一条记录与缺失日之间还缺日期），有断档的账号不产生任何结转；
//   unanchored —— 区间内某天之前没有任何记录的账号（当时还没有余额，不结转、不出余额）；
//   foreign    —— 截至任务结束日最新的一条记录不在本渠道可见范围内的账号（该账号现在归同一文件里的另一个渠道），不结转。
// templateName：结转记录的写入者名称；可以是函数（按上一条记录给出，渠道 / 模板与别的地区共用时各账户的地区不同）。
// checkStartDate：任务首日已有记录时也核对它与上一条记录是否相连。首日的记录是生成的（账单里的余额 / 通过发生额计算，
//   含结转）而上一条记录早于前一天时算断档——漏跑的那天不能靠后一天已有的生成记录遮住。银行原值口径的记录
//   （人工录入 / 余额账单）是人确认过的，可作断档后的起点，不算。
function planCarryForward({
  records, chainRecords = null, adjustments = [], startDate, endDate, templateName = '', checkStartDate = false
}) {
  const dates = listDateLabels(startDate, endDate);
  const usable = (record) => Boolean(record) && Boolean(record.merchantId) && Boolean(record.billDate)
    && record.endBalance !== null && record.endBalance !== undefined;
  const byAccount = new Map();
  (Array.isArray(records) ? records : []).filter(usable).forEach((record) => {
    const key = accountKeyOf(record);
    if (!byAccount.has(key)) {
      byAccount.set(key, {
        merchantId: String(record.merchantId),
        currency: String(record.currency),
        visibleDates: new Set(),
        byDate: new Map()
      });
    }
    const account = byAccount.get(key);
    account.visibleDates.add(String(record.billDate));
    account.byDate.set(String(record.billDate), record);
  });
  (Array.isArray(chainRecords) ? chainRecords : []).filter(usable).forEach((record) => {
    const account = byAccount.get(accountKeyOf(record));
    if (account && !account.byDate.has(String(record.billDate))) account.byDate.set(String(record.billDate), record);
  });

  const additions = [];
  const gaps = [];
  const unanchored = [];
  const foreign = [];
  const accounts = [...byAccount.values()].sort((left, right) => (
    left.merchantId.localeCompare(right.merchantId) || left.currency.localeCompare(right.currency)
  ));

  for (const account of accounts) {
    const sortedDates = [...account.byDate.keys()].sort();
    const latestInScope = sortedDates.filter((dateLabel) => dateLabel <= endDate).pop();
    if (latestInScope && !account.visibleDates.has(latestInScope)) {
      foreign.push({ merchantId: account.merchantId, currency: account.currency });
      continue;
    }
    // 缺失日之前最近的一条记录（含本次刚算出的结转）
    const previousOf = (dateLabel) => {
      let previous = null;
      for (const candidate of sortedDates) {
        if (candidate >= dateLabel) break;
        previous = candidate;
      }
      return previous ? account.byDate.get(previous) : null;
    };
    const accountAdditions = [];
    let gap = null;
    let unanchoredFrom = '';
    let unanchoredTo = '';
    const startRecord = checkStartDate ? account.byDate.get(startDate) : null;
    if (startRecord && !isOriginalValueSeedMethod(startRecord.generationMethod)) {
      const previous = previousOf(startDate);
      const expectedPrevious = shiftDateLabel(startDate, -1);
      if (previous && previous.billDate !== expectedPrevious) {
        gaps.push({
          merchantId: account.merchantId,
          currency: account.currency,
          anchorDate: previous.billDate,
          missingFrom: shiftDateLabel(previous.billDate, 1),
          missingTo: expectedPrevious,
          targetDate: startDate
        });
        continue;
      }
    }
    for (const dateLabel of dates) {
      if (account.byDate.has(dateLabel)) continue;
      const previous = previousOf(dateLabel);
      if (!previous) {
        if (!unanchoredFrom) unanchoredFrom = dateLabel;
        unanchoredTo = dateLabel;
        continue;
      }
      const expectedPrevious = shiftDateLabel(dateLabel, -1);
      if (previous.billDate !== expectedPrevious) {
        gap = {
          merchantId: account.merchantId,
          currency: account.currency,
          anchorDate: previous.billDate,
          missingFrom: shiftDateLabel(previous.billDate, 1),
          missingTo: expectedPrevious,
          targetDate: dateLabel
        };
        break;
      }
      const record = {
        merchantId: account.merchantId,
        currency: account.currency,
        billDate: dateLabel,
        endBalance: carriedBalanceFrom(previous, adjustments, dateLabel),
        generationMethod: BALANCE_SEED_GENERATION_METHODS.calculated,
        carryForward: true,
        templateName: typeof templateName === 'function' ? templateName(previous) : templateName
      };
      account.byDate.set(dateLabel, record);
      sortedDates.push(dateLabel);
      sortedDates.sort();
      accountAdditions.push(record);
    }
    if (gap) {
      gaps.push(gap);
      continue;
    }
    if (unanchoredFrom) {
      unanchored.push({
        merchantId: account.merchantId,
        currency: account.currency,
        from: unanchoredFrom,
        to: unanchoredTo
      });
    }
    additions.push(...accountAdditions);
  }

  return { additions, gaps, unanchored, foreign };
}

module.exports = { carriedBalanceFrom, originalBalanceOf, outputBalanceOf, planCarryForward };
