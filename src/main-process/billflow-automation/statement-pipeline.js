'use strict';

// v3.2.25 Billflow 自动化：单个任务的无界面生成管线（spec §4.4～§4.7）。
//   顺序：定范围 → 识别文件 → 明细预检 → 生成前结转（断档在这里报出）→ 生成明细与余额 → 逐行自检 → 按生成后的余额
//   重新结转 → A 类余额校验 → 合成余额账单 → 自检 → 交付。
//   从生成开始到交付之间的全部写入（暂存目录里的明细、余额管理的余额文件）记在同一份写出记录里，任一步失败整体还原。
//   映射、生成、余额口径复用界面同一套函数（由 main.js 经 runtime 注入）；本模块不读写界面的内存状态。

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createStatementOutputJournal } = require('../statement-output-rollback');
const { UNCOUNTED_ROWS_REMEDIES } = require('../statement-balance-sources');
const {
  BALANCE_SEED_GENERATION_METHODS,
  appendMissingBalanceSeedRecords,
  getBalanceSeedFilePath,
  readBalanceSeedRecordsStrict,
  splitTemplateName,
  writeBalanceSeedRecords
} = require('../../backend/balance-seed-store');
const { readBalanceAdjustmentsStrict } = require('../../backend/balance-adjustment-store');
const { readOwnerSeedRecords, seedFileIdentity } = require('../balance-seed-management');
const {
  BALANCE_CHECK_STATUS,
  consolidateBalanceStatementRows,
  runBalanceCheck,
  summarizeBalanceCheckResults
} = require('../balance-check');
const {
  FileValidationError,
  extractHeaders,
  normalizeCell,
  parseDateValue,
  readRows,
  writeBalanceWorkbook
} = require('../../backend/file-service');
const { carriedBalanceFrom, outputBalanceOf, planCarryForward } = require('./balance-carry-forward');
const { describeAccount, maskSensitiveText } = require('./automation-log');
const { AutomationTaskError, BILL_TYPES, OUTPUT_BILL_TYPES, shiftDateLabel } = require('./exchange-protocol');

const TEMPLATE_TYPE_BALANCE = 'balance';
// result.message 里最多点名的账号数；其余只写总数，完整清单在自动化日志与报错文件。
const MESSAGE_ACCOUNT_LIMIT = 5;

function institutionKey(value) {
  return String(value === null || value === undefined ? '' : value).trim().toUpperCase();
}

// 本机报错文件的明细：错误另给落盘用的脱敏明细时取它（见 main.js createErrorResult）
function reportLinesOf(error) {
  if (Array.isArray(error.persistedDetailLines)) return error.persistedDetailLines;
  return Array.isArray(error.detailLines) ? error.detailLines : [];
}

function resultStatusOf(pendingBills) {
  return pendingBills && pendingBills.automation.status === 'warning' ? 'warning' : 'ok';
}

function ownerKeyOf(kind, id) {
  return `${kind}:${Number(id)}`;
}

// 定范围（D3）：银行对照表里该银行代码对应的全部渠道 / 普通模板。未配置即失败。
function resolveTaskScope(bindings, institutionCode) {
  const wanted = institutionKey(institutionCode);
  const rows = (Array.isArray(bindings) ? bindings : [])
    .filter((binding) => institutionKey(binding.institutionCode) === wanted);
  if (!rows.length) {
    throw new AutomationTaskError(
      'AUTOMATION_INSTITUTION_NOT_BOUND',
      `银行代码「${institutionCode}」还没有在「设置 → AI设置 → 自动化 → 银行对照」中配置对应的渠道`
    );
  }
  const owners = [];
  const seen = new Set();
  let invalidCount = 0;
  rows.forEach((binding) => {
    if (!binding.valid) {
      invalidCount += 1;
      return;
    }
    const key = ownerKeyOf(binding.ownerKind, binding.ownerId);
    if (seen.has(key)) return;
    seen.add(key);
    owners.push({ kind: binding.ownerKind, id: Number(binding.ownerId), key, name: binding.ownerName });
  });
  if (!owners.length) {
    throw new AutomationTaskError(
      'AUTOMATION_INSTITUTION_BINDING_STALE',
      `银行代码「${institutionCode}」对照的渠道已被删除，请在「设置 → AI设置 → 自动化 → 银行对照」中重新配置`
    );
  }
  return { owners, invalidCount };
}

// 表头识别时已查明原因的错误，回执照原文写明，不归为系统异常：
//   v3.2.37「模板表头字段不固定」：固定字段都对得上，只是列数或变动列对不上；
//   v3.2.38「原始账单为CP932 编码」：列名还是乱码要先改正、有读不出的文字、没有勾选
const IDENTIFY_EXPLAINED_ERROR_CODES = new Set([
  'VARIABLE_HEADER_LAYOUT_MISMATCH', 'TEMPLATE_HEADERS_ENCODING_STALE', 'SOURCE_TEXT_UNDECODABLE', 'SOURCE_TEXT_ENCODING_HINT'
]);

// 按表头识别每个文件（与界面同一口径：两类模板一起比较，只留最精确的命中）并核对所属渠道在范围内。
function classifyInputFiles({ files, scope, identifyInputFile, institutionCode, mask }) {
  const scopeKeys = new Set(scope.owners.map((owner) => owner.key));
  const detailFiles = [];
  const balanceFiles = [];
  (Array.isArray(files) ? files : []).forEach((file) => {
    let matches;
    try {
      matches = identifyInputFile(file.filePath);
    } catch (error) {
      if (!error || !IDENTIFY_EXPLAINED_ERROR_CODES.has(error.code)) throw error;
      throw new AutomationTaskError(error.code, mask(error.message), { detailLines: error.detailLines });
    }
    const fileLabel = mask(file.name);
    if (!matches.length) {
      throw new AutomationTaskError(
        'AUTOMATION_FILE_NO_TEMPLATE',
        `文件「${fileLabel}」无法通过表头匹配任何模板，请先在界面为该银行创建并配置模板`
      );
    }
    const types = new Set(matches.map((template) => (
      template.templateType === TEMPLATE_TYPE_BALANCE ? TEMPLATE_TYPE_BALANCE : 'detail'
    )));
    if (matches.length > 1 || types.size > 1) {
      throw new AutomationTaskError(
        'AUTOMATION_FILE_TEMPLATE_AMBIGUOUS',
        `文件「${fileLabel}」的表头同时匹配到多个模板（${matches.map((template) => mask(template.name)).join('、')}），无法自动确定`
      );
    }
    const [template] = matches;
    if (!scopeKeys.has(template.ownerKey)) {
      throw new AutomationTaskError(
        'AUTOMATION_FILE_OUT_OF_SCOPE',
        `文件「${fileLabel}」命中的是「${mask(template.ownerName)}」，不在银行代码「${institutionCode}」的对照范围内；`
          + '请核对投递的文件，或在「银行对照」中补上该渠道'
      );
    }
    (types.has(TEMPLATE_TYPE_BALANCE) ? balanceFiles : detailFiles).push({ ...file, template });
  });
  return { detailFiles, balanceFiles };
}

// billType 与实际文件核对（spec §4.4 边界）。
function assertBillTypeMatchesFiles(billType, { detailFiles, balanceFiles }) {
  if (billType === BILL_TYPES.C) {
    throw new AutomationTaskError('AUTOMATION_BILL_TYPE_UNSUPPORTED', '暂不支持 C 类任务（无交易有余额）');
  }
  if (billType === BILL_TYPES.D) {
    if (detailFiles.length || balanceFiles.length) {
      throw new AutomationTaskError('AUTOMATION_BILL_TYPE_MISMATCH', 'D 类任务（无交易无余额）不应带账单文件');
    }
    return;
  }
  if (!detailFiles.length) {
    throw new AutomationTaskError('AUTOMATION_BILL_TYPE_MISMATCH', `${billType} 类任务缺少明细账单文件`);
  }
  if (billType === BILL_TYPES.A && !balanceFiles.length) {
    throw new AutomationTaskError('AUTOMATION_BILL_TYPE_MISMATCH', 'A 类任务缺少银行余额账单文件');
  }
  if (billType === BILL_TYPES.B && balanceFiles.length) {
    throw new AutomationTaskError('AUTOMATION_BILL_TYPE_MISMATCH', 'B 类任务（有交易无余额）不应带银行余额账单文件');
  }
}

function summarizeAccounts(items) {
  const labels = [];
  items.forEach((item) => {
    const label = describeAccount(item.merchantId, item.currency);
    if (!labels.includes(label)) labels.push(label);
  });
  const shown = labels.slice(0, MESSAGE_ACCOUNT_LIMIT).join('、');
  return labels.length > MESSAGE_ACCOUNT_LIMIT ? `${shown} 等 ${labels.length} 个账号` : shown;
}

function formatMissingRange(from, to) {
  return from === to ? from : `${from}~${to}`;
}

// 界面上需要人工确认的余额环节（D6）：自动化一律判失败。返回第一类命中的失败；没有命中返回 null。
//   request（可选）：任务的 startDate / endDate，用来区分“任务区间内隔天有交易”与真正的漏跑。
function findBlockingBalanceWarning(warnings, request = null) {
  const list = Array.isArray(warnings) ? warnings : [];
  const ofType = (type) => list.filter((warning) => warning && warning.type === type);

  const seedRequired = ofType('balance-seed-required').map((warning) => warning.prompt).filter(Boolean);
  if (seedRequired.length) {
    const pending = seedRequired.flatMap((prompt) => (
      Array.isArray(prompt.pendingAccounts) && prompt.pendingAccounts.length ? prompt.pendingAccounts : [prompt]
    ));
    const mismatch = seedRequired.find((prompt) => prompt.seedMismatch);
    return new AutomationTaskError(
      'AUTOMATION_BALANCE_SEED_REQUIRED',
      mismatch
        ? `上一账单日余额与账单对不上（${summarizeAccounts(seedRequired)}），请在界面核对并重新补录后再投递`
        : `缺上一日余额，无法生成余额（${summarizeAccounts(pending)}），请先在「设置 → 余额管理」补到账单日前一天后再投递`,
      {
        detailLines: pending.map((item) => (
          `缺上一日余额：账号 ${item.merchantId}${item.currency ? `（${item.currency}）` : ''}，账单日 ${item.targetBillDate || ''}`
        )),
        logLines: pending.map((item) => (
          `缺上一日余额：${describeAccount(item.merchantId, item.currency)}，账单日 ${item.targetBillDate || ''}`
        ))
      }
    );
  }

  // 当天的余额已由别的账单算出、这次的账单没有包含那些交易（v3.2.38）：多半是同一天的几份账单分在了几个任务里
  const sourceConflicts = ofType('balance-source-confirm')
    .flatMap((warning) => (Array.isArray(warning.sourceConflicts) ? warning.sourceConflicts : []));
  if (sourceConflicts.length) {
    const namesOf = (names) => names.join('、') || '未记录的文件';
    const settings = Array.from(new Set(sourceConflicts.flatMap((item) => item.uncountedFiles.map(({ setting }) => setting))));
    return new AutomationTaskError(
      'AUTOMATION_BALANCE_SOURCE_CONFLICT',
      `当天已有余额，这次的账单可能没有包含当天的全部交易（${summarizeAccounts(sourceConflicts)}）：请把同一天的账单放进同一个任务重新投递；`
        + settings.map((setting) => `当天的明细被「${setting}」去掉的，${UNCOUNTED_ROWS_REMEDIES[setting]}；`).join('')
        + '这次的账单已是当天的全部交易时，先在「设置 → 余额管理」删除这些账号当天的余额再投递',
      {
        detailLines: sourceConflicts.map((item) => (
          `当天已有余额：账号 ${item.merchantId}${item.currency ? `（${item.currency}）` : ''}，${item.billDate}，`
            + `已有 ${item.existingBalance}（来自 ${namesOf(item.existingFileNames)}），`
            + `本次 ${item.balance === null ? '无法算出' : item.balance}（来自 ${namesOf(item.fileNames)}）`
            + item.uncountedFiles.map(({ setting, fileNames }) => `；${fileNames.join('、')} 当天有明细被「${setting}」去掉，没有计入`).join('')
        )),
        logLines: sourceConflicts.map((item) => `当天已有余额：${describeAccount(item.merchantId, item.currency)}，${item.billDate}`)
      }
    );
  }

  const gaps = ofType('balance-gap-confirm').flatMap((warning) => (Array.isArray(warning.gaps) ? warning.gaps : []));
  // 上一条余额就是本次账单里前一个有交易的日子，缺的日期又都在任务区间内：不是漏跑，是同一个任务里隔天有交易。
  //   「通过发生额计算」的账号要逐日接着算，中间无交易的日子须先有余额，目前一个任务里做不到，请按天投递。
  const insideTask = Boolean(request) && gaps.length > 0 && gaps.every((gap) => (
    gap.anchorSource === 'file' && gap.missingFrom >= request.startDate && gap.missingTo <= request.endDate
  ));
  if (insideTask) {
    return new AutomationTaskError(
      'AUTOMATION_BALANCE_GAP_IN_TASK',
      `同一个任务里有账号隔天才有交易（${summarizeAccounts(gaps)}）：「通过发生额计算」的账号暂不支持，请把任务按天分别投递`,
      {
        detailLines: gaps.map((gap) => (
          `隔天有交易：账号 ${gap.merchantId}${gap.currency ? `（${gap.currency}）` : ''}，${gap.anchorDate} 与 ${gap.targetBillDate} 有交易，`
            + `${formatMissingRange(gap.missingFrom, gap.missingTo)} 没有交易`
        )),
        logLines: gaps.map((gap) => (
          `隔天有交易：${describeAccount(gap.merchantId, gap.currency)}，${gap.anchorDate} 与 ${gap.targetBillDate} 有交易，`
            + `${formatMissingRange(gap.missingFrom, gap.missingTo)} 没有交易`
        ))
      }
    );
  }
  if (gaps.length) {
    return new AutomationTaskError(
      'AUTOMATION_BALANCE_GAP',
      `余额断档（${summarizeAccounts(gaps)}）：上一条余额与账单日之间缺日期，可能漏跑了某天的任务，请补齐后再投递`,
      {
        detailLines: gaps.map((gap) => (
          `断档：账号 ${gap.merchantId}${gap.currency ? `（${gap.currency}）` : ''}，上一条余额 ${gap.anchorDate}，`
            + `缺 ${formatMissingRange(gap.missingFrom, gap.missingTo)}，账单日 ${gap.targetBillDate}`
        )),
        logLines: gaps.map((gap) => (
          `断档：${describeAccount(gap.merchantId, gap.currency)}，上一条余额 ${gap.anchorDate}，`
            + `缺 ${formatMissingRange(gap.missingFrom, gap.missingTo)}，账单日 ${gap.targetBillDate}`
        ))
      }
    );
  }

  const mismatches = ofType('balance-mismatch-confirm')
    .flatMap((warning) => (Array.isArray(warning.mismatches) ? warning.mismatches : []));
  if (mismatches.length) {
    return new AutomationTaskError(
      'AUTOMATION_BALANCE_MISMATCH',
      `账单余额与上一日余额加当日收支不一致（${summarizeAccounts(mismatches)}），请在界面核查后处理`,
      {
        detailLines: mismatches.map((item) => (
          `不一致：账号 ${item.merchantId}${item.currency ? `（${item.currency}）` : ''}，${item.billDate}，`
            + `上一日余额 ${item.anchorBalance}（${item.anchorDate}），收入 ${item.creditAmount}，支出 ${item.debitAmount}，`
            + `推算 ${item.expectedBalance}，账单余额 ${item.statementBalance}，差额 ${item.difference}`
        )),
        logLines: mismatches.map((item) => (
          `不一致：${describeAccount(item.merchantId, item.currency)}，${item.billDate}，差额 ${item.difference}`
        ))
      }
    );
  }

  const replacements = ofType('balance-seed-replace-confirm')
    .flatMap((warning) => (Array.isArray(warning.replacements) ? warning.replacements : []));
  if (replacements.length) {
    return new AutomationTaskError(
      'AUTOMATION_BALANCE_SEED_REPLACE',
      `人工补录的余额与本次生成的余额不一致（${summarizeAccounts(replacements)}），请在界面核查后处理`,
      {
        detailLines: replacements.map((item) => (
          `人工补录与生成不一致：账号 ${item.merchantId}${item.currency ? `（${item.currency}）` : ''}，${item.billDate}，`
            + `人工补录 ${item.manualBalance}，本次 ${item.balance}，差额 ${item.difference}`
        )),
        logLines: replacements.map((item) => (
          `人工补录与生成不一致：${describeAccount(item.merchantId, item.currency)}，${item.billDate}，差额 ${item.difference}`
        ))
      }
    );
  }

  const failed = ofType('balance-generate-failed');
  if (failed.length) {
    return new AutomationTaskError(
      'AUTOMATION_BALANCE_GENERATE_FAILED',
      `余额生成失败：${maskSensitiveText(failed[0].message || '原因未知')}`,
      { detailLines: failed.map((warning) => String(warning.message || '')) }
    );
  }
  return null;
}

// 界面上只作提示、照常生成的两类情况，在无人过目时可能把交易记到错误的币种或账号上：自动化判失败。
//   - 币种没有在币种映射表里匹配到唯一币种；
//   - 账号列（MerchantId）是超出可精确读取位数的长数字，读到的只是近似值。
function findBlockingImportWarning(warnings) {
  const list = Array.isArray(warnings) ? warnings : [];
  const rowsOf = (items) => {
    const rows = [...new Set(items.map((item) => Number(item.rowNumber)).filter((row) => Number.isInteger(row)))]
      .sort((left, right) => left - right);
    const shown = rows.slice(0, 20).join('、');
    return rows.length > 20 ? `${shown} 等 ${rows.length} 行` : shown;
  };
  const unmapped = list.filter((warning) => warning && warning.type === 'currency-unmapped');
  if (unmapped.length) {
    return new AutomationTaskError(
      'AUTOMATION_CURRENCY_UNMAPPED',
      `明细账单有 ${unmapped.length} 行的币种没有在币种映射表里匹配到唯一币种（第 ${rowsOf(unmapped)} 行），请补充币种映射后再投递`
    );
  }
  const longAccounts = list.filter((warning) => (
    warning && warning.type === 'long-number-unverified'
      && Array.isArray(warning.cells)
      && warning.cells.some((cell) => cell && Array.isArray(cell.targetFields) && cell.targetFields.includes('MerchantId'))
  ));
  if (longAccounts.length) {
    return new AutomationTaskError(
      'AUTOMATION_ACCOUNT_UNVERIFIED',
      `明细账单有 ${longAccounts.length} 行的账号是超出可精确读取位数的长数字，无法确认原值（第 ${rowsOf(longAccounts)} 行）；`
        + '请让银行导出文本格式的账号列后再投递'
    );
  }
  return null;
}

const NON_BLOCKING_WARNING_LABELS = Object.freeze({
  'detail-row-skipped': '收支都为空或 0 的行已跳过',
  'summary-row-skipped': '汇总行已跳过',
  'long-number-unverified': '长数字无法核对原值（非账号列）',
  'feature-value-unmatched': '特征值未匹配',
  'source-text-undecodable': '有读不出的文字的文件（日文账单请在模板勾选「原始账单为CP932 编码」）'
});

// 不阻断的导入提示：只在日志里记各类条数。
// v3.2.27：明细+余额账单模板的自动核对结论（dual-template-check）自带一句摘要，原样记入，不按条数汇总。
function summarizeNonBlockingWarnings(warnings) {
  const counts = new Map();
  const summaries = [];
  (Array.isArray(warnings) ? warnings : []).forEach((warning) => {
    const type = normalizeCell(warning && warning.type);
    if (!type || type.startsWith('balance-')) return;
    if (type === 'dual-template-check') {
      const summary = normalizeCell(warning.summary);
      if (summary && !summaries.includes(summary)) summaries.push(summary);
      return;
    }
    counts.set(type, (counts.get(type) || 0) + 1);
  });
  return [...counts.entries()].map(([type, count]) => `${NON_BLOCKING_WARNING_LABELS[type] || type} ${count} 条`).concat(summaries);
}

// 余额记录的标记：同一任务重新投递（内容不同）时，据此撤回上一次投递写入、之后没有被改动过的记录。
//   只存哈希，不存账号与余额。
function seedMarkOf(fileIdentity, record) {
  return createHash('sha256').update(JSON.stringify([
    fileIdentity, record.merchantId, record.currency, record.billDate,
    record.endBalance, record.generationMethod, record.updatedAt, record.carryForward === true
  ])).digest('hex');
}

function formatRowNumbers(rowNumbers) {
  const rows = [...new Set(rowNumbers)].sort((left, right) => left - right);
  const shown = rows.slice(0, 20).join('、');
  return rows.length > 20 ? `${shown} 等 ${rows.length} 行` : shown;
}

function dateLabelOf(value) {
  const parsed = parseDateValue(value);
  if (!parsed) return '';
  const pad = (part) => String(part).padStart(2, '0');
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}`;
}

// 最终要交付的明细账单逐行读回：每笔交易的账单日期、账号、币种（rowNumber 为明细账单里的行号）。
//   自检按交付的内容做，不按生成过程里的中间结果推断。
function readDetailTransactions(filePath) {
  const rows = readRows(filePath);
  const header = (rows[0] || []).map((cell) => normalizeCell(cell));
  const indexOf = (name) => header.indexOf(name);
  const dateIndex = indexOf('BillDate');
  const merchantIndex = indexOf('MerchantId');
  const currencyIndex = indexOf('Currency');
  const channelIndex = indexOf('Channel');
  if (dateIndex < 0) throw new AutomationTaskError('AUTOMATION_DETAIL_UNREADABLE', '明细账单里没有 BillDate 列，无法核对交易日期');
  return rows.slice(1).map((row, index) => {
    const cells = Array.isArray(row) ? row : [];
    const bankName = channelIndex < 0 ? '' : normalizeCell(cells[channelIndex]);
    return {
      rowNumber: index + 2,
      // 明细的 Channel 列是银行渠道名，同一银行的余额在同一份文件里：不同银行可以有同号同币种的账户，按它分开
      fileIdentity: bankName ? seedFileIdentity(bankName) : '',
      billDate: normalizeCell(cells[dateIndex]) === '' ? '' : dateLabelOf(cells[dateIndex]),
      merchantId: merchantIndex < 0 ? '' : normalizeCell(cells[merchantIndex]),
      currency: currencyIndex < 0 ? '' : normalizeCell(cells[currencyIndex])
    };
  });
}

// 逐行自检（A7、A13）：每笔交易都要有任务区间内的账单日期；币种须是币种映射表里的英文代码。
//   生成流程只把“映射时没匹配上”的币种记成提示，纯字母的写法（ZZZ、小写 usd）不查表、也没有提示；
//   日期为空的行会进明细却不计入余额。两者在界面上有人过目，自动化里判失败。
function assertDetailTransactions(transactions, { request, currencyCodes }) {
  const undated = transactions.filter((row) => !row.billDate);
  if (undated.length) {
    throw new AutomationTaskError(
      'AUTOMATION_DETAIL_DATE_MISSING',
      `明细账单有 ${undated.length} 行交易没有可识别的账单日期（明细第 ${formatRowNumbers(undated.map((row) => row.rowNumber))} 行），`
        + '这些交易不会计入余额，请核对账单后再投递'
    );
  }
  const outOfRange = transactions.filter((row) => row.billDate < request.startDate || row.billDate > request.endDate);
  if (outOfRange.length) {
    throw new AutomationTaskError(
      'AUTOMATION_DATE_OUT_OF_RANGE',
      `明细账单的日期（${[...new Set(outOfRange.map((row) => row.billDate))].sort().join('、')}）不在任务区间 `
        + `${formatMissingRange(request.startDate, request.endDate)} 内`
    );
  }
  // 币种为空同样判失败（用户决定，A33）：没有币种的交易会生成没有币种的余额并交付出去
  const codes = Array.isArray(currencyCodes)
    ? new Set(currencyCodes.map((code) => normalizeCell(code)).filter(Boolean))
    : null;
  const invalid = transactions.filter((row) => row.currency === '' || (codes && !codes.has(row.currency)));
  if (invalid.length) {
    const shown = [...new Set(invalid.map((row) => row.currency))].slice(0, 5)
      .map((currency) => (currency === '' ? '为空' : `「${currency}」`)).join('、');
    throw new AutomationTaskError(
      'AUTOMATION_CURRENCY_INVALID',
      `明细账单有 ${invalid.length} 行的币种不是币种映射表里的英文代码（${shown}，明细第 ${formatRowNumbers(invalid.map((row) => row.rowNumber))} 行），`
        + '请补充币种映射或修正模板（币种为空时请为模板配置币种）后再投递'
    );
  }
}

// Excel 单表最多 1048576 行，去掉表头。
const EXCEL_MAX_DATA_ROWS = 1048575;

function createStatementPipeline({
  runtime, createJournal = createStatementOutputJournal, fsImpl = fs, maxBalanceRows = EXCEL_MAX_DATA_ROWS
}) {
  const storageRoot = () => runtime.getStorageRoot();

  function ownerSeeds(owner) {
    return readOwnerSeedRecords({ database: runtime.database, storageRoot: storageRoot(), owner: { kind: owner.kind, id: owner.id } });
  }

  // 范围内各渠道所在的余额文件（多个渠道共用一份文件时只算一次）。
  function scopeSeedFiles(scope) {
    const files = new Map();
    scope.owners.forEach((owner) => {
      const { owner: resolved } = ownerSeeds(owner);
      if (!files.has(resolved.fileIdentity)) files.set(resolved.fileIdentity, { bankName: resolved.bankName, fileIdentity: resolved.fileIdentity });
    });
    return [...files.values()];
  }

  const seedKeyOf = (fileIdentity, record) => JSON.stringify([fileIdentity, record.merchantId, record.currency, record.billDate]);

  // 范围内各余额文件的当前内容：marks 为各记录的标记，byKey 为 文件 + 账号 + 币种 + 日期 → 记录。
  function snapshotSeeds(scope) {
    const marks = new Set();
    const byKey = new Map();
    scopeSeedFiles(scope).forEach((file) => {
      readBalanceSeedRecordsStrict(storageRoot(), file.bankName).forEach((record) => {
        marks.add(seedMarkOf(file.fileIdentity, record));
        const key = seedKeyOf(file.fileIdentity, record);
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push(record);
      });
    });
    return { marks, byKey };
  }

  // 同一任务重新投递且内容不同：先撤回上一次投递写入、之后没有被改动过的余额记录，再按新内容重新生成与结转
  //   （否则上一次有交易、这一次没有交易的账号会留着上一次生成的余额）。被人工改过的记录标记不同，原样保留。
  //   上一次投递覆盖了原有记录的（previousSeedRestores，如人工录入的余额被同值的生成记录替换）：撤回时把原记录放回去，
  //   不是删掉——否则这一次生成时看不到原来的人工余额，绕过了替换确认。
  //   previousSeedRestoreMarks：账本里记下的、上一次投递覆盖过原记录的那些记录的标记。要撤回的记录在其中、原记录的备份
  //   却读不到（恢复文件丢失或损坏）时不能当成“原来没有记录”直接删掉：任务失败，请人在余额管理核对这一天的余额。
  //   在余额管理里保存过的记录标记不同，不再撤回，重新投递即可继续。
  function revokePreviousSeeds({ scope, previousSeedMarks, previousSeedRestores, previousSeedRestoreMarks, journal }) {
    const marks = new Set(Array.isArray(previousSeedMarks) ? previousSeedMarks : []);
    if (!marks.size) return { revoked: 0, restored: 0 };
    const restores = new Map();
    (Array.isArray(previousSeedRestores) ? previousSeedRestores : []).forEach((item) => {
      if (item && item.afterMark && item.record) restores.set(`${item.fileIdentity}|${item.afterMark}`, item.record);
    });
    const needRestore = new Set(Array.isArray(previousSeedRestoreMarks) ? previousSeedRestoreMarks : []);
    let revoked = 0;
    let restored = 0;
    const missing = [];
    const rewrites = [];
    scopeSeedFiles(scope).forEach((file) => {
      const records = readBalanceSeedRecordsStrict(storageRoot(), file.bankName);
      let changed = false;
      const next = [];
      records.forEach((record) => {
        const mark = seedMarkOf(file.fileIdentity, record);
        if (!marks.has(mark)) {
          next.push(record);
          return;
        }
        changed = true;
        revoked += 1;
        // 备份里的原记录要与被撤回的记录是同一个 账号 + 币种 + 日期、余额是有限数值才放回：读得出 JSON 不代表内容可用，
        //   放回一条残缺或属于别的账号的记录比不放更糟。备份在而不可用，与备份缺失同样处理
        const candidate = restores.get(`${file.fileIdentity}|${mark}`);
        const original = candidate
          && String(candidate.merchantId) === String(record.merchantId)
          && String(candidate.currency == null ? '' : candidate.currency) === String(record.currency)
          && String(candidate.billDate) === String(record.billDate)
          && typeof candidate.endBalance === 'number' && Number.isFinite(candidate.endBalance)
          ? candidate
          : null;
        if (original) {
          restored += 1;
          next.push(original);
        } else if (candidate || needRestore.has(mark)) {
          missing.push(record);
        }
      });
      if (changed) rewrites.push({ file, next });
    });
    if (missing.length) {
      throw new AutomationTaskError(
        'AUTOMATION_RESTORE_MISSING',
        `上一次投递覆盖过 ${missing.length} 条原有的余额记录（${summarizeAccounts(missing)}），它们的备份读不出来，无法撤回上一次的余额：`
          + '请在「设置 → 余额管理」把这些账号在任务日期的余额改成核对过的银行原值并保存，再重新投递。'
          + '在余额管理里保存的余额按银行原值使用，账号配置了余额附加值的请填不含附加值的金额（照着当前显示的数填会把附加值再加一遍）；'
          + '要填的数与当前显示的相同时也要改动一次（先改成别的值保存，再改回来保存），否则仍会被当作上一次投递写入的余额',
        {
          detailLines: missing.map((record) => (
            `原记录的备份缺失：账号 ${record.merchantId}${record.currency ? `（${record.currency}）` : ''}，${record.billDate}`
          )),
          logLines: missing.map((record) => `原记录的备份缺失：${describeAccount(record.merchantId, record.currency)}，${record.billDate}`)
        }
      );
    }
    rewrites.forEach(({ file, next }) => {
      journal.write(
        getBalanceSeedFilePath(storageRoot(), file.bankName),
        () => writeBalanceSeedRecords(storageRoot(), file.bankName, next)
      );
    });
    return { revoked, restored };
  }

  // 生成前先结转过一遍（见 runTask）：生成之后，把其中没有被生成覆盖的结转记录删掉，再按生成后的余额重新结转——
  //   任务区间内前一天有交易时，后一天的结转要接着新算出的余额，不能留着生成前按更早的余额补的那条。
  //   任务开始前就有的结转记录（此前的无交易任务补的）：本次有交易的账号、交易日之后的那些也删掉重算——它们是由上一日
  //   余额推出来的，上一日余额这次变了，留着就会把旧余额写进本次的余额账单。只动范围内各渠道看得到的记录。
  function removeTaskCarryForwards({ scope, request, marksBefore, journal, transactions = [] }) {
    const firstTransactionDate = new Map();
    transactions.forEach((row) => {
      const key = JSON.stringify([row.fileIdentity || '', row.merchantId, row.currency]);
      if (!firstTransactionDate.has(key) || row.billDate < firstTransactionDate.get(key)) firstTransactionDate.set(key, row.billDate);
    });
    const visible = new Set();
    if (firstTransactionDate.size) {
      scope.owners.forEach((owner) => {
        const { owner: resolved, records } = ownerSeeds(owner);
        records.forEach((record) => visible.add(seedKeyOf(resolved.fileIdentity, record)));
      });
    }
    const staleAfterTransaction = (file, record) => {
      // 明细没有 Channel 列时不分银行
      const first = [file.fileIdentity, ''].map((identity) => firstTransactionDate.get(JSON.stringify([identity, record.merchantId, record.currency])))
        .filter(Boolean).sort()[0];
      return Boolean(first) && record.billDate > first && visible.has(seedKeyOf(file.fileIdentity, record));
    };
    // 删掉的、任务开始前就有的结转记录：重新结转没有把它补回来时要放回去（见 restoreUnreplacedCarryForwards）
    const removedExisting = [];
    scopeSeedFiles(scope).forEach((file) => {
      const records = readBalanceSeedRecordsStrict(storageRoot(), file.bankName);
      const kept = records.filter((record) => {
        if (record.carryForward !== true || record.billDate < request.startDate || record.billDate > request.endDate) return true;
        const existedBefore = marksBefore.has(seedMarkOf(file.fileIdentity, record));
        if (existedBefore && !staleAfterTransaction(file, record)) return true;
        if (existedBefore) removedExisting.push({ file, record });
        return false;
      });
      if (kept.length === records.length) return;
      journal.write(
        getBalanceSeedFilePath(storageRoot(), file.bankName),
        () => writeBalanceSeedRecords(storageRoot(), file.bankName, kept)
      );
    });
    return removedExisting;
  }

  // 重新结转之后：为重算而删掉的旧结转记录里，有的没有被新的结转接上（如该账号截至任务结束日最新的余额属于同一余额文件里
  //   的另一个渠道，本渠道不再结转它，A17）。这些日期不能就此没有余额、也不能在重新投递时撤不回：把原记录原样放回去
  //   （标记不变，不算本次写入）。放回的记录是按重算前的上一日余额结转出来的：与现在的上一日余额对不上（上一日余额这次
  //   变了）时不能交付出去——任务失败，请人核对该账号的归属与余额；对得上的原样保留，返回条数供日志提示。
  function restoreUnreplacedCarryForwards({ removedExisting, journal }) {
    const byFile = new Map();
    removedExisting.forEach(({ file, record }) => {
      if (!byFile.has(file.fileIdentity)) byFile.set(file.fileIdentity, { file, records: [] });
      byFile.get(file.fileIdentity).records.push(record);
    });
    let restored = 0;
    const stale = [];
    byFile.forEach(({ file, records: originals }) => {
      const current = readBalanceSeedRecordsStrict(storageRoot(), file.bankName);
      const present = new Set(current.map((record) => seedKeyOf(file.fileIdentity, record)));
      const missing = originals.filter((record) => !present.has(seedKeyOf(file.fileIdentity, record)));
      if (!missing.length) return;
      restored += missing.length;
      const next = [...current, ...missing];
      const byKey = new Map(next.map((record) => [seedKeyOf(file.fileIdentity, record), record]));
      const adjustments = readBalanceAdjustmentsStrict(storageRoot(), file.bankName);
      missing.forEach((record) => {
        const previous = byKey.get(seedKeyOf(file.fileIdentity, { ...record, billDate: shiftDateLabel(record.billDate, -1) }));
        const expected = previous ? carriedBalanceFrom(previous, adjustments, record.billDate) : null;
        if (expected === null || Math.abs(expected - record.endBalance) >= 0.005) stale.push(record);
      });
      journal.write(
        getBalanceSeedFilePath(storageRoot(), file.bankName),
        () => writeBalanceSeedRecords(storageRoot(), file.bankName, next)
      );
    });
    if (stale.length) {
      throw new AutomationTaskError(
        'AUTOMATION_CARRY_FORWARD_STALE',
        `有 ${stale.length} 条此前结转的余额与本次重算后的上一日余额对不上（${summarizeAccounts(stale)}），又无法按本次结果重新结转：`
          + '该账号最新的余额属于同一余额文件里的其他渠道。本次未交付、余额管理已还原，请在「设置 → 余额管理」核对该账号的归属与余额后再投递',
        {
          detailLines: stale.map((record) => (
            `结转余额与上一日对不上：账号 ${record.merchantId}${record.currency ? `（${record.currency}）` : ''}，${record.billDate}`
          )),
          logLines: stale.map((record) => `结转余额与上一日对不上：${describeAccount(record.merchantId, record.currency)}，${record.billDate}`)
        }
      );
    }
    return restored;
  }

  // 有交易的 账号 + 币种 + 日期 必须有按交易生成的余额（D5：有交易的由交易生成，没交易的才结转）。
  //   模板的 Balance 设为「无」等情况下生成流程只写明细、不写余额；这时结转会把上一日余额当成当天的余额交付。
  //   只认本次任务写入的记录（任务开始时还没有这条标记）：当天原本就有的余额（如人工录入）不是按这些交易算出来的，
  //   不能拿来证明余额已生成。生成每次都会改写记录的更新时间，本次生成的记录标记一定是新的。
  function assertTransactionsHaveBalance({ scope, transactions, marksBefore }) {
    const generated = new Set();
    scopeSeedFiles(scope).forEach((file) => {
      readBalanceSeedRecordsStrict(storageRoot(), file.bankName).forEach((record) => {
        if (record.carryForward === true || marksBefore.has(seedMarkOf(file.fileIdentity, record))) return;
        // 不同银行可以有同号同币种的账户：另一家银行新生成的余额不能证明本银行的已生成
        [file.fileIdentity, ''].forEach((identity) => generated.add(JSON.stringify([identity, record.merchantId, record.currency, record.billDate])));
      });
    });
    const missing = new Map();
    transactions.forEach((row) => {
      const key = JSON.stringify([row.fileIdentity || '', row.merchantId, row.currency, row.billDate]);
      if (!generated.has(key) && !missing.has(key)) missing.set(key, row);
    });
    if (!missing.size) return;
    const items = [...missing.values()];
    throw new AutomationTaskError(
      'AUTOMATION_BALANCE_NOT_GENERATED',
      `有交易的账号没有生成当天的余额（${summarizeAccounts(items)}）：请确认对应模板已启用 Balance；`
        + '不出余额的模板不能用于自动化',
      {
        detailLines: items.map((row) => (
          `有交易但没有余额：账号 ${row.merchantId || '（空）'}${row.currency ? `（${row.currency}）` : ''}，${row.billDate}`
        )),
        logLines: items.map((row) => `有交易但没有余额：${describeAccount(row.merchantId, row.currency)}，${row.billDate}`)
      }
    );
  }

  // 结转与交付之前：范围内各渠道看得到的余额里，账户属于没有勾选的地区时不能记到本渠道名下（v3.2.31，spec §3.2）
  function assertSeedsInScope({ scope, request }) {
    const misplaced = new Map();
    scope.owners.forEach((owner) => {
      const { owner: resolved, records, misplacedChannelsOf } = ownerSeeds(owner);
      records.filter((record) => record.billDate <= request.endDate).forEach((record) => {
        const channels = misplacedChannelsOf(record);
        if (channels.length) {
          misplaced.set(JSON.stringify([resolved.key, record.merchantId, record.currency]), { ...record, ownerName: resolved.outputName, channels });
        }
      });
    });
    if (!misplaced.size) return;
    const items = [...misplaced.values()];
    const lineOf = (item, account) => `余额管理里「${item.ownerName}」的${account}，按银行账户信息表或写入时的归属属于 ${item.channels.join('、')}，没有勾选该地区`;
    throw new AutomationTaskError(
      'AUTOMATION_BALANCE_LOCATION_NOT_SHARED',
      `有 ${items.length} 个账号的余额属于模板没有勾选的地区（${summarizeAccounts(items)}），未结转、未交付；`
        + '请在「不同地区共用该模板」里勾选该地区，或为它建立单独的模板 / 渠道，或核对银行账户信息表；不再使用的账号可在「设置 → 余额管理」里删除余额后再投递',
      {
        detailLines: items.map((item) => lineOf(item, `账号 ${item.merchantId}${item.currency ? `（${item.currency}）` : ''}`)),
        logLines: items.map((item) => lineOf(item, describeAccount(item.merchantId, item.currency)))
      }
    );
  }

  // 无交易结转（§4.6）：范围内每个渠道 / 模板，余额管理里已有记录的账号在区间内缺的日期逐日补一条。
  //   checkStartDate：只在生成前的那一遍为真（见 planCarryForward）；生成后首日的记录是本次生成的，不再核对。
  function carryForward({ scope, request, journal, checkStartDate = false }) {
    const gaps = [];
    const unanchored = [];
    const foreign = [];
    let addedCount = 0;
    let hasLaterRecords = false;
    scope.owners.forEach((owner) => {
      const { owner: resolved, records, outputNameOf } = ownerSeeds(owner);
      const adjustments = readBalanceAdjustmentsStrict(storageRoot(), resolved.bankName);
      if (records.some((record) => record.billDate > request.endDate)) hasLaterRecords = true;
      const plan = planCarryForward({
        records,
        chainRecords: readBalanceSeedRecordsStrict(storageRoot(), resolved.bankName),
        adjustments,
        startDate: request.startDate,
        endDate: request.endDate,
        templateName: outputNameOf,
        checkStartDate
      });
      // 逐项追加（账号很多时展开成函数实参会超过引擎的上限）
      plan.gaps.forEach((item) => gaps.push(item));
      plan.unanchored.forEach((item) => unanchored.push(item));
      plan.foreign.forEach((item) => foreign.push(item));
      if (plan.gaps.length || !plan.additions.length) return;
      const seedFilePath = getBalanceSeedFilePath(storageRoot(), resolved.bankName);
      // 结转按币种原文逐账户补缺日（usd 与 USD 是两个账户）：不用余额校验的大写查重与沿用写法（合入 release/v3.2.24 时加）
      const outcome = journal.write(seedFilePath, () => appendMissingBalanceSeedRecords(
        storageRoot(),
        resolved.bankName,
        plan.additions,
        { generationMethod: BALANCE_SEED_GENERATION_METHODS.calculated, exactCurrency: true }
      ));
      addedCount += outcome.written.length;
    });
    if (gaps.length) {
      throw new AutomationTaskError(
        'AUTOMATION_BALANCE_GAP',
        `余额断档（${summarizeAccounts(gaps)}）：上一条余额与任务日期之间缺日期，可能漏跑了某天的任务，请补齐后再投递`,
        {
          detailLines: gaps.map((gap) => (
            `断档：账号 ${gap.merchantId}${gap.currency ? `（${gap.currency}）` : ''}，上一条余额 ${gap.anchorDate}，`
              + `缺 ${formatMissingRange(gap.missingFrom, gap.missingTo)}`
          )),
          logLines: gaps.map((gap) => (
            `断档：${describeAccount(gap.merchantId, gap.currency)}，上一条余额 ${gap.anchorDate}，`
              + `缺 ${formatMissingRange(gap.missingFrom, gap.missingTo)}`
          ))
        }
      );
    }
    return { addedCount, unanchored, foreign, hasLaterRecords };
  }

  // A 类余额校验（§4.7）：银行余额账单逐行与余额管理（含本次生成、结转）比对；新账号按「余额账单」补入。
  //   按日期从早到晚逐日核对：余额管理里没有记录的新账号只在它出现的第一天补入（建起点），补入后立即把区间内余下的
  //   日期结转上，之后各天按结转出的余额核对——新账号在任务区间内余额有变动而没有对应的交易时判不一致，与按天分别
  //   投递的结果相同（一次核对全部日期的话，每一天都会被当成首次补入）。
  function checkAgainstBankBalance({ balanceFiles, scope, request, journal, mask, addKnownAccounts }) {
    const built = runtime.readBalanceStatementFiles(balanceFiles.map((file) => file.filePath));
    if (built.error) {
      // 报错里可能带文件名、账号：这份文件里读到的账号（新账号还不在余额管理里）并入已知账号，一次完成脱敏——
      //   分两次的话，第一遍的连续数字规则会先把新账号改掉一部分，第二遍就认不出整个账号了
      addKnownAccounts(built.error.accountValues);
      throw new AutomationTaskError(
        normalizeCell(built.error.errorCode) || 'AUTOMATION_BALANCE_FILE_INVALID',
        `银行余额账单无法读取：${mask(built.error.message)}`,
        { detailLines: [String(built.error.message || ''), ...(Array.isArray(built.error.detailLines) ? built.error.detailLines : [])] }
      );
    }
    const allRows = built.session.rows;
    // 文件里的账号并入已知账号：之后的日志、回执（含无法校验行的文件名与原因）都按它们脱敏
    addKnownAccounts(allRows.map((row) => row.merchantId));
    // 只校验任务区间内的行；读得出日期但不在区间内的行不比对、不补入。
    const rows = allRows.filter((row) => (
      row.invalidReason || (row.billDate >= request.startDate && row.billDate <= request.endDate)
    ));
    const outOfRangeCount = allRows.length - rows.length;
    // 先整体归并（同键的重复行、同键里有读不出余额的行等按整份文件判断），再按日期分组；读不出日期的行归在最前
    const itemsByDate = new Map();
    consolidateBalanceStatementRows(rows).forEach((item) => {
      const dateLabel = normalizeCell(item.billDate);
      if (!itemsByDate.has(dateLabel)) itemsByDate.set(dateLabel, []);
      itemsByDate.get(dateLabel).push(item);
    });
    const results = [];
    // 本次首次补入的新账号（账号 + 币种）
    const addedAccounts = new Set();
    // 按余额文件认账号（银行段写法不同的两个渠道可能是同一份余额文件）
    const accountKeyOf = (result) => JSON.stringify([result.seedFileKey || result.bankName, result.merchantId, result.currency]);
    [...itemsByDate.keys()].sort().forEach((dateLabel) => {
      const { results: dayResults } = runBalanceCheck({
        items: itemsByDate.get(dateLabel),
        storageRoot: storageRoot(),
        appendMissingSeeds: (root, bankName, records, options) => journal.write(
          getBalanceSeedFilePath(root, bankName),
          () => appendMissingBalanceSeedRecords(root, bankName, records, options)
        )
      });
      // 逐项追加（一天的条数可能很多，展开成函数实参会超过引擎的上限）
      dayResults.forEach((result) => results.push(result));
      const dayAdded = dayResults.filter((result) => result.status === BALANCE_CHECK_STATUS.added);
      if (!dayAdded.length) return;
      // 首日已补入的新账号，之后的日期又被当成“缺失”补入：说明补入后没有结转上（如该账号最新的余额属于同一余额文件里的
      //   其他渠道，本渠道不结转它）。不能把后面每一天都当成首次补入交付出去
      const notCarried = dayAdded.filter((result) => addedAccounts.has(accountKeyOf(result)));
      if (notCarried.length) {
        throw new AutomationTaskError(
          'AUTOMATION_BALANCE_CHECK_NOT_CARRIED',
          `银行余额账单里的新账号首日补入后没能结转到之后的日期（${summarizeAccounts(notCarried)}），无法核对它之后各天的余额：`
            + '该账号在余额管理里最新的余额可能属于其他渠道，请人工核对后再投递',
          {
            detailLines: notCarried.map((result) => `首日补入后未能结转：${result.ownerName} / 账号 ${result.merchantId} / ${result.currency} / ${result.billDate}`),
            logLines: notCarried.map((result) => `首日补入后未能结转：${describeAccount(result.merchantId, result.currency)}，${result.billDate}`)
          }
        );
      }
      dayAdded.forEach((result) => addedAccounts.add(accountKeyOf(result)));
      carryForward({ scope, request, journal });
    });
    const summary = summarizeBalanceCheckResults(results);
    const mismatched = results.filter((result) => result.status === BALANCE_CHECK_STATUS.mismatched);
    if (mismatched.length) {
      // 新账号首日补入后、之后日期的余额与结转不符：银行余额账单上它的余额变了，而明细里没有它的交易
      const fromNewAccounts = mismatched.filter((result) => addedAccounts.has(accountKeyOf(result)));
      const newAccountNote = (result) => (addedAccounts.has(accountKeyOf(result))
        ? '；该账号是本次首次补入的新账号，余额管理的余额由它首日的银行余额结转而来，明细账单里没有它的交易'
        : '');
      throw new AutomationTaskError(
        'AUTOMATION_BALANCE_CHECK_MISMATCH',
        `银行余额账单与生成的余额不一致，共 ${mismatched.length} 条（${summarizeAccounts(mismatched)}），本次未交付、余额管理已还原`
          + (fromNewAccounts.length
            ? `；其中 ${fromNewAccounts.length} 条是新账号首日补入之后的余额变动，明细账单里没有对应的交易，请核对该账号的账单是否齐全`
            : ''),
        {
          detailLines: mismatched.map((result) => (
            `不一致：${result.ownerName} / 账号 ${result.merchantId} / ${result.currency} / ${result.billDate}，`
              + `银行余额账单 ${result.statementBalance}，余额管理 ${result.seedBalance}（${result.seedGenerationMethod}），`
              + `差额 ${result.difference}${result.note ? `；${result.note}` : ''}${newAccountNote(result)}`
          )),
          logLines: mismatched.map((result) => (
            `不一致：${describeAccount(result.merchantId, result.currency)}，${result.billDate}，差额 ${result.difference}`
              + `${addedAccounts.has(accountKeyOf(result)) ? '（新账号首日补入之后）' : ''}`
          ))
        }
      );
    }
    if (summary.matched + summary.added === 0) {
      throw new AutomationTaskError(
        'AUTOMATION_BALANCE_CHECK_EMPTY',
        `银行余额账单里没有 ${formatMissingRange(request.startDate, request.endDate)} 可用于校验的余额`
          + `（无法校验 ${summary.invalid} 行，日期不在任务区间内 ${outOfRangeCount} 行）`
      );
    }
    const invalid = results.filter((result) => result.status === BALANCE_CHECK_STATUS.invalid);
    return {
      summary,
      outOfRangeCount,
      // 计为一致或首次补入的各条：交付前确认它们都在余额账单里（见 runTask）
      accepted: results.filter((result) => (
        result.status === BALANCE_CHECK_STATUS.matched || result.status === BALANCE_CHECK_STATUS.added
      )),
      invalidLines: invalid.map((result) => (
        `无法校验：${mask(result.fileName)} 第 ${result.rowNumber} 行，${mask(result.note)}`
      ))
    };
  }

  // 余额账单（§4.4 第 7 步）：范围内各渠道在区间内的全部余额记录（本次生成、结转、补入，以及此前已有的）。
  //   多个渠道共用同一份余额文件、都能看到的记录只写一次。各行都是输出值（银行原值 + 截至当日的余额附加值）。
  //   v3.2.31：银行名称、所在地按账户自己的地区（渠道 / 模板与别的地区共用时）；channels 为有余额的各渠道，按出现的先后。
  function composeBalanceRows({ scope, request }) {
    const rows = [];
    const seen = new Set();
    const channels = new Set();
    scope.owners.forEach((owner) => {
      const { owner: resolved, records, outputNameOf } = ownerSeeds(owner);
      const adjustments = readBalanceAdjustmentsStrict(storageRoot(), resolved.bankName);
      records
        .filter((record) => record.billDate >= request.startDate && record.billDate <= request.endDate)
        .map((record) => ({ record, channel: outputNameOf(record) }))
        .sort(({ record: left, channel: leftChannel }, { record: right, channel: rightChannel }) => (
          leftChannel.localeCompare(rightChannel)
          || left.merchantId.localeCompare(right.merchantId)
          || left.currency.localeCompare(right.currency)
          || left.billDate.localeCompare(right.billDate)
        ))
        .forEach(({ record, channel }) => {
          const key = JSON.stringify([resolved.fileIdentity, record.merchantId, record.currency, record.billDate]);
          if (seen.has(key)) return;
          seen.add(key);
          channels.add(channel);
          const bank = splitTemplateName(channel);
          rows.push({
            channel,
            bankName: bank.bankName,
            location: bank.location,
            merchantId: record.merchantId,
            currency: record.currency,
            billDate: record.billDate,
            // 与生成的记录同一口径：银行原值口径的记录（人工录入 / 余额账单）叠加截至当日的余额附加值
            endBalance: outputBalanceOf(record, adjustments),
            carryForward: record.carryForward === true
          });
        });
    });
    return { rows, channels: [...channels] };
  }

  const dateRangeLabelOf = (rows) => formatMissingRange(
    rows.reduce((min, row) => (row.billDate < min ? row.billDate : min), rows[0].billDate),
    rows.reduce((max, row) => (row.billDate > max ? row.billDate : max), rows[0].billDate)
  );

  // 分渠道交付的自检（v3.2.31）：各份行数之和等于合并口径的行数；每份明细只含本渠道的账户——每笔交易当天的余额都在同一渠道
  //   的余额账单里（有交易的账号当天必有余额，见 assertTransactionsHaveBalance）
  function assertChannelOutputs({ details, transactions, balance, balanceOutputs }) {
    const balanceRowCount = balanceOutputs.reduce((total, item) => total + item.rows, 0);
    if (balanceRowCount !== balance.rows.length || details.reduce((total, item) => total + item.transactions.length, 0) !== transactions.length) {
      throw new AutomationTaskError('AUTOMATION_CHANNEL_ROW_COUNT', '分渠道导出的各份账单行数之和与总行数不一致，未交付');
    }
    // 不同银行可以有同号同币种的账户，按渠道分别比较，不能只按账号建索引（后一家会盖掉前一家）
    const balanceKeys = new Set(balance.rows.map((row) => JSON.stringify([row.channel, row.merchantId, row.currency, row.billDate])));
    details.forEach(({ channel, transactions: rows }) => {
      const misplaced = rows.filter((row) => !balanceKeys.has(JSON.stringify([channel, row.merchantId, row.currency, row.billDate])));
      if (!misplaced.length) return;
      throw new AutomationTaskError(
        'AUTOMATION_CHANNEL_ACCOUNT_MISMATCH',
        `「${channel}」的明细里有 ${misplaced.length} 行的账号，余额不在同一渠道的余额账单里（${summarizeAccounts(misplaced)}），未交付；`
          + '请核对银行账户信息表与余额管理里这些账号的归属',
        {
          detailLines: misplaced.map((row) => `渠道不一致：「${channel}」明细第 ${row.rowNumber} 行，账号 ${row.merchantId} / ${row.currency} / ${row.billDate}`),
          logLines: [`渠道不一致：「${channel}」明细第 ${formatRowNumbers(misplaced.map((row) => row.rowNumber))} 行`]
        }
      );
    });
  }

  function writeBalanceStatement({ rows, outputFilePath }) {
    const templateFilePath = runtime.getBalanceTemplatePath();
    if (!fsImpl.existsSync(templateFilePath)) {
      throw new FileValidationError('FILE_READ', '未找到余额账单模板，请确认文件已放入 assets 目录');
    }
    const templateFields = extractHeaders(templateFilePath);
    if (!templateFields.length) throw new FileValidationError('FILE_READ', '余额账单模板为空或不可读，请重新确认');
    const records = rows.map((row) => {
      const values = new Map([
        ['银行名称', row.bankName],
        ['所在地', row.location],
        ['币种', row.currency],
        ['银行账号', row.merchantId],
        ['账单日期', row.billDate],
        ['期末余额', row.endBalance]
      ]);
      return templateFields.map((field) => {
        const name = normalizeCell(field);
        return values.has(name) ? values.get(name) : '';
      });
    });
    writeBalanceWorkbook({ templateFilePath, records, templateFields, outputFilePath, reportTemplateReadFailure: true });
  }

  // 执行一个任务。stagedFiles：已复制到暂存目录并核对过的输入文件。
  //   deliver(outputs, { seedMarks, seedRestores, resultMessage, resultStatus, auditNotes })：把产物写进 outbox 并把可恢复的任务状态记下来
  //   （在提交前调用，失败则整体回滚）。previousSeedMarks / previousSeedRestores：同一任务上一次成功投递留下的标记与
  //   被覆盖的原记录。返回 { outputs, notes, seedMarks, seedRestores, resultMessage, resultStatus }；失败抛 AutomationTaskError。
  //   splitByChannel（v3.2.31，「单批次多渠道分开导出明细/余额账单」）：每个渠道各交付一份明细（有交易时）与一份余额，产物带 channel。
  async function runTask({
    request, stagedFiles, stagingDirectory, deliver, splitByChannel = false,
    previousSeedMarks = [], previousSeedRestores = [], previousSeedRestoreMarks = []
  }) {
    const notes = [];
    // v3.2.26：去掉了哪些明细，交付之前就写进任务记录（交付之后程序退出，重启只补回执，不会再写）
    const auditNotes = [];
    const blocking = runtime.getBlockingMessage();
    if (blocking) throw new AutomationTaskError('AUTOMATION_BLOCKED', blocking);

    const scope = resolveTaskScope(runtime.database.listAutomationInstitutionBindings(), request.institutionCode);
    if (scope.invalidCount) notes.push(`银行对照中有 ${scope.invalidCount} 行对应的渠道已不存在，已忽略`);

    // 与界面导入相同的阻断：范围内的渠道账户映射有待处理的冲突（没有明细的任务不走导入预检，这里统一核对）
    const scopeBlocking = typeof runtime.getScopeBlockingMessage === 'function' ? runtime.getScopeBlockingMessage(scope.owners) : '';
    if (scopeBlocking) throw new AutomationTaskError('CHANNEL_ACCOUNT_MAPPING_CONFLICT_PENDING', scopeBlocking);
    const accountTableBlocking = typeof runtime.getAccountTableBlockingMessage === 'function' ? runtime.getAccountTableBlockingMessage(scope.owners) : '';
    if (accountTableBlocking) throw new AutomationTaskError('STATEMENT_ACCOUNT_TABLE_UNAVAILABLE', accountTableBlocking);

    // 脱敏用的已知账号：范围内各渠道余额管理里的账号
    const knownAccounts = new Set();
    scope.owners.forEach((owner) => {
      try {
        ownerSeeds(owner).records.forEach((record) => knownAccounts.add(record.merchantId));
      } catch (_error) {
        // 余额文件读不出来时在结转阶段报出；这里只为脱敏收集账号
      }
    });
    const mask = (text) => maskSensitiveText(text, [...knownAccounts]);
    const addKnownAccounts = (values) => (Array.isArray(values) ? values : []).forEach((value) => {
      const account = normalizeCell(value);
      if (account) knownAccounts.add(account);
    });

    const classified = classifyInputFiles({
      files: stagedFiles,
      scope,
      identifyInputFile: runtime.identifyInputFile,
      institutionCode: request.institutionCode,
      mask
    });
    assertBillTypeMatchesFiles(request.billType, classified);

    let prepared = null;
    if (classified.detailFiles.length) {
      const preview = await runtime.previewDetailImport(classified.detailFiles.map((file) => file.filePath));
      if (preview.status === 'needs-big-account-selection') {
        throw new AutomationTaskError(
          'AUTOMATION_BIG_ACCOUNT_SELECTION_REQUIRED',
          '账单需要手动选择大账号，自动化无法处理；请在界面导入该账单，或在模板勾选「优先识读文件名/sheet名」并让文件名带上账号与币种'
        );
      }
      if (preview.status !== 'ready') {
        throw new AutomationTaskError(
          normalizeCell(preview.errorCode) || 'AUTOMATION_IMPORT_FAILED',
          mask(preview.logMessage || preview.message || '明细账单导入失败'),
          { detailLines: [String(preview.message || ''), ...(Array.isArray(preview.detailLines) ? preview.detailLines : [])] }
        );
      }
      prepared = preview.prepared;
    }

    // ===== 以下到提交为止同步执行（不让出事件循环），期间界面的操作不会穿插进来 =====
    const outputRoot = path.join(stagingDirectory, 'output');
    // v3.2.26：任务失败时写进任务记录的说明，随错误带出
    const attemptNotes = [];
    const withAttemptNotes = (failure) => {
      if (attemptNotes.length && failure && typeof failure === 'object') failure.attemptNotes = attemptNotes.slice();
      return failure;
    };
    fsImpl.mkdirSync(outputRoot, { recursive: true });
    const journal = createJournal();
    let outputs;
    let seedMarks = [];
    let seedRestores = [];
    let resultMessage = '';
    // v3.2.35：「存在Pending账单」处理后的回执状态、说明与撤回函数（见 statement-pending-bill.js commit）
    let pendingBills = null;
    let acceptedBalances = [];
    try {
      const { revoked, restored } = revokePreviousSeeds({
        scope, previousSeedMarks, previousSeedRestores, previousSeedRestoreMarks, journal
      });
      if (revoked) {
        notes.push(`重新投递：已撤回上一次投递写入的 ${revoked} 条余额记录${restored ? `（其中 ${restored} 条恢复为被覆盖前的原记录）` : ''}，按新内容重新生成`);
      }
      const before = snapshotSeeds(scope);
      assertSeedsInScope({ scope, request });

      // 生成前先结转：① 余额管理里各账号到任务日期之间缺日期（漏跑了某天）在这里报出，不靠本次生成的记录
      //   证明余额链连续；② 任务区间内前几天没有交易时先补上，有交易的那天才能按上一日余额接着算。
      //   ③ 任务首日已有生成的记录而前一天缺记录时同样报断档（checkStartDate）。
      let carried = carryForward({ scope, request, journal, checkStartDate: true });

      // 要交付的明细：合并交付时一份；分渠道交付时每个有交易的渠道一份
      let details = [];
      let transactions = null;
      if (prepared) {
        const generated = runtime.generateDetail({
          prepared,
          outputJournal: journal,
          outputRoot,
          splitByChannel,
          batchStartDate: request.startDate,
          batchEndDate: request.endDate,
          onSingleDateFiltered: ({ droppedRowCount, templateIds, lines }) => {
            auditNotes.push(`旧日期明细已自动去除：${droppedRowCount} 行，模板编号：${templateIds}`);
            lines.forEach((line) => auditNotes.push(`去除旧日期明细 · ${line}`));
            attemptNotes.push(`本次去除旧日期明细 ${droppedRowCount} 行，模板编号：${templateIds}，任务失败，没有交付`);
            lines.forEach((line) => attemptNotes.push(`去除旧日期明细（没有交付） · ${line}`));
          }
        });
        pendingBills = generated.pendingBills || null;
        if (pendingBills) pendingBills.logLines.forEach((line) => auditNotes.push(`存在Pending账单 · ${line}`));
        const blockingWarning = findBlockingBalanceWarning(generated.warnings, request)
          || findBlockingImportWarning(generated.warnings);
        if (blockingWarning) throw blockingWarning;
        if (generated.duplicate) {
          notes.push(`重复账单已自动去重：${generated.duplicate.groupCount} 组，去除 ${generated.duplicate.droppedRowCount} 行`);
          generated.duplicate.dropPlanLines.forEach((line) => notes.push(`去除行号 · ${line}`));
        }
        const otherWarnings = summarizeNonBlockingWarnings(generated.warnings);
        if (otherWarnings.length) notes.push(`导入提示：${otherWarnings.join('，')}`);
        details = splitByChannel ? (generated.details || []) : [generated.detail].filter(Boolean);
        if (!details.length || details.some((item) => !fsImpl.existsSync(item.filePath))) {
          throw new AutomationTaskError('AUTOMATION_DETAIL_MISSING', '明细账单没有生成');
        }
        details = details.map((item) => ({ ...item, transactions: readDetailTransactions(item.filePath) }));
        // 分渠道交付：某个渠道只有收支为 0 的行时没有明细可交付，只出余额；全部渠道都没有交易时按下面的规则失败
        if (splitByChannel && details.some((item) => item.transactions.length)) {
          const empty = details.filter((item) => !item.transactions.length);
          if (empty.length) notes.push(`没有交易、只交付余额（有余额记录时）的渠道：${empty.map((item) => mask(item.channel)).join('、')}`);
          details = details.filter((item) => item.transactions.length);
        }
        transactions = details.length === 1 ? details[0].transactions : details.flatMap((item) => item.transactions);
        // 输入有文件、明细却没有一行：不当作成功交付
        if (!transactions.length) {
          throw new AutomationTaskError('AUTOMATION_DETAIL_EMPTY', '明细账单里没有可输出的交易行（收支都为空或 0 的行不写入明细）');
        }
        const currencyCodes = typeof runtime.getCurrencyCodes === 'function' ? runtime.getCurrencyCodes() : null;
        if (Array.isArray(currencyCodes) && !currencyCodes.length) {
          throw new AutomationTaskError('AUTOMATION_CURRENCY_TABLE_MISSING', '未找到币种映射表，无法核对交易币种');
        }
        details.forEach((item) => assertDetailTransactions(item.transactions, { request, currencyCodes }));

        // 按生成后的余额重新结转（生成覆盖了有交易那几天的记录）
        const removedExisting = removeTaskCarryForwards({ scope, request, marksBefore: before.marks, journal, transactions });
        carried = carryForward({ scope, request, journal });
        const keptStale = restoreUnreplacedCarryForwards({ removedExisting, journal });
        if (keptStale) {
          notes.push(`有 ${keptStale} 条此前的结转记录没有重新结转（该账号最新的余额属于同一余额文件里的其他渠道），与本次的上一日余额相符，已原样保留`);
        }
        assertTransactionsHaveBalance({ scope, transactions, marksBefore: before.marks });
      }

      if (classified.balanceFiles.length) {
        const checked = checkAgainstBankBalance({
          balanceFiles: classified.balanceFiles, scope, request, journal, mask, addKnownAccounts
        });
        acceptedBalances = checked.accepted;
        notes.push(`余额校验：一致 ${checked.summary.matched}，缺失已补入 ${checked.summary.added}，无法校验 ${checked.summary.invalid}`
          + `${checked.outOfRangeCount ? `，日期不在任务区间内 ${checked.outOfRangeCount} 行（未校验）` : ''}`);
        checked.invalidLines.forEach((line) => notes.push(line));
        // 回执里说明没有全部校验（不写账号与余额；逐行原因在本机自动化日志）
        const unchecked = [
          ...(checked.summary.invalid ? [`无法校验 ${checked.summary.invalid} 行`] : []),
          ...(checked.outOfRangeCount ? [`日期不在任务区间内 ${checked.outOfRangeCount} 行`] : [])
        ];
        // 一致、补入按 账号 + 币种 + 日期 归并后计数（同值的重复行算一条）；补入的是新账号的首条余额，没有可比对的记录。
        //   “一致”是与余额管理里当天的记录（本次生成、结转的，或此前已有的）比，差额小于 0.005 即算一致
        const comparedText = `与余额管理的余额一致（差额小于 0.005）${checked.summary.matched} 条，新账号首次补入 ${checked.summary.added} 条（未比对）`;
        if (unchecked.length) {
          resultMessage = `银行余额账单有部分行未参与校验（${unchecked.join('，')}）；其余按账号、币种、日期归并后：${comparedText}`;
        } else if (checked.summary.added) {
          // 全部行都参与了校验，但其中有首次补入的：补入的余额没有和任何已有记录比对过，对方应当知道
          resultMessage = `银行余额账单按账号、币种、日期归并后：${comparedText}`;
        }
        // 银行余额账单补入了新账号的余额：校验里已逐日把区间内余下的日期结转上，这里取最终的结转情况（不会再有新增）
        if (checked.summary.added) carried = carryForward({ scope, request, journal });
      }

      const balance = composeBalanceRows({ scope, request });
      if (!balance.rows.length) {
        throw new AutomationTaskError(
          'AUTOMATION_BALANCE_EMPTY',
          `范围内的渠道在 ${formatMissingRange(request.startDate, request.endDate)} 没有可出余额的账号：`
            + '请确认模板已启用 Balance，或先在「设置 → 余额管理」补录各账号的余额'
        );
      }
      // 银行余额账单里计为一致或首次补入的余额都要在交付的余额账单里：核对按整份余额文件找记录，交付按渠道归属取记录，
      //   同一份余额文件里属于范围外渠道的记录会被核对到、却不会交付——不能回“已核对”而产物里没有这个账号
      if (acceptedBalances.length) {
        const deliveredKey = (bankName, item) => JSON.stringify([seedFileIdentity(bankName), item.merchantId, item.currency, item.billDate]);
        const delivered = new Set(balance.rows.map((row) => deliveredKey(row.bankName, row)));
        const undelivered = acceptedBalances.filter((result) => (
          !delivered.has(deliveredKey(splitTemplateName(result.ownerName).bankName, result))
        ));
        if (undelivered.length) {
          throw new AutomationTaskError(
            'AUTOMATION_BALANCE_CHECK_NOT_DELIVERED',
            `银行余额账单里有 ${undelivered.length} 条余额在余额管理里的记录不属于本任务范围内的渠道（${summarizeAccounts(undelivered)}），`
              + '交付的余额账单里不会有这些账号：请在「设置 → 余额管理」核对它们的归属后再投递',
            {
              detailLines: undelivered.map((result) => `记录不属于范围内的渠道：${result.ownerName} / 账号 ${result.merchantId} / ${result.currency} / ${result.billDate}`),
              logLines: undelivered.map((result) => `记录不属于范围内的渠道：${describeAccount(result.merchantId, result.currency)}，${result.billDate}`)
            }
          );
        }
      }
      // 一张工作表写不下时写出的文件会被截断而不报错
      if (balance.rows.length > maxBalanceRows) {
        throw new AutomationTaskError(
          'AUTOMATION_BALANCE_TOO_MANY_ROWS',
          `余额账单共 ${balance.rows.length} 行，超过一张工作表能写出的 ${maxBalanceRows} 行，请缩短任务的日期区间后再投递`
        );
      }
      // 余额账单里不能有币种为空的余额（A33）：余额管理里历史上留下的空币种记录会被逐日结转并交付出去
      const emptyCurrencyRows = balance.rows.filter((row) => normalizeCell(row.currency) === '');
      if (emptyCurrencyRows.length) {
        throw new AutomationTaskError(
          'AUTOMATION_BALANCE_CURRENCY_EMPTY',
          `余额账单里有 ${emptyCurrencyRows.length} 条余额的币种为空（${summarizeAccounts(emptyCurrencyRows)}）：`
            + '请在「设置 → 余额管理」把这些账号的余额改到正确的币种下或删除后再投递',
          {
            detailLines: emptyCurrencyRows.map((row) => `币种为空的余额：账号 ${row.merchantId}，${row.billDate}`),
            logLines: emptyCurrencyRows.map((row) => `币种为空的余额：${describeAccount(row.merchantId, row.currency)}，${row.billDate}`)
          }
        );
      }
      if (carried.unanchored.length) {
        notes.push(`有 ${carried.unanchored.length} 个账号在任务日期之前没有余额记录，未结转`);
      }
      if (carried.foreign.length) {
        notes.push(`有 ${carried.foreign.length} 个账号最新的余额记录属于同一余额文件里的其他渠道，未结转`);
      }
      if (carried.hasLaterRecords) {
        notes.push('余额管理里已有晚于任务日期的余额记录，这些记录不会按本次结果重算，请人工核对');
      }
      // 合并交付：一份余额账单，只有一个渠道时用渠道名，多个时用实际有余额的渠道数；分渠道交付：每个渠道一份
      const balanceGroups = splitByChannel
        ? balance.channels.map((channel) => ({ baseName: channel, channel, rows: balance.rows.filter((row) => row.channel === channel) }))
        : [{
          baseName: balance.channels.length === 1 && scope.owners.length === 1 ? balance.channels[0] : String(balance.channels.length),
          rows: balance.rows
        }];
      const balanceOutputs = balanceGroups.map(({ baseName, channel, rows }) => {
        const name = runtime.sanitizeFileName(`${baseName}-BALANCE-${dateRangeLabelOf(rows)}.xlsx`);
        const sourcePath = path.join(outputRoot, 'automation-balance', name);
        writeBalanceStatement({ rows, outputFilePath: sourcePath });
        return { sourcePath, name, billType: OUTPUT_BILL_TYPES.balance, rows: rows.length, ...(channel ? { channel } : {}) };
      });

      outputs = [];
      if (details.length) {
        const detailRows = transactions.length;
        const declaredRows = classified.detailFiles.reduce((total, file) => total + (Number.isInteger(file.rows) ? file.rows : 0), 0);
        if (declaredRows && declaredRows !== detailRows) {
          notes.push(`明细账单 ${detailRows} 行，request.json 声明的明细文件共 ${declaredRows} 行（零金额行、重复账单、拆分合并会使行数不同）`);
        }
        details.forEach((item) => outputs.push({
          sourcePath: item.filePath,
          name: runtime.sanitizeFileName(item.fileName),
          billType: OUTPUT_BILL_TYPES.transaction,
          rows: item.transactions.length,
          ...(splitByChannel ? { channel: item.channel } : {})
        }));
      }
      balanceOutputs.forEach((item) => outputs.push(item));
      if (splitByChannel) assertChannelOutputs({ details, transactions: transactions || [], balance, balanceOutputs });
      // 自检（A7）：份数
      const expectedCount = splitByChannel
        ? details.length + balance.channels.length
        : (request.billType === BILL_TYPES.D ? 1 : 2);
      if (outputs.length !== expectedCount) {
        throw new AutomationTaskError('AUTOMATION_OUTPUT_COUNT', `产物份数应为 ${expectedCount}，实际为 ${outputs.length}`);
      }
      const carriedRows = balance.rows.filter((row) => row.carryForward).length;
      notes.push(`余额账单 ${splitByChannel ? `${balanceOutputs.length} 份共 ` : ''}${balance.rows.length} 行（其中自动结转 ${carriedRows} 行）`);
      // 本次任务写入的余额记录（任务结束时仍在、任务开始时没有的）：记下标记，供同一任务重新投递时撤回；
      //   其中覆盖了任务开始时已有记录的，另记下原记录，撤回时放回去
      const after = snapshotSeeds(scope);
      seedMarks = [...after.marks].filter((mark) => !before.marks.has(mark));
      const written = new Set(seedMarks);
      let carriedCount = 0;
      after.byKey.forEach((records, key) => {
        const fileIdentity = JSON.parse(key)[0];
        records.forEach((record) => {
          if (record.carryForward === true && written.has(seedMarkOf(fileIdentity, record))) carriedCount += 1;
        });
        const originals = before.byKey.get(key);
        if (!originals || originals.length !== 1 || records.length !== 1) return;
        const afterMark = seedMarkOf(fileIdentity, records[0]);
        if (written.has(afterMark)) seedRestores.push({ fileIdentity, afterMark, record: originals[0] });
      });
      if (carriedCount) notes.push(`无交易结转：补入 ${carriedCount} 条余额`);
      // 本次有交易的账号，任务区间内交易日之后原本就有、本次没有改写的余额记录（此前的任务生成或人工录入的）不重算
      if (transactions) {
        const firstTransactionDate = new Map();
        transactions.forEach((row) => {
          const key = JSON.stringify([row.fileIdentity || '', row.merchantId, row.currency]);
          if (!firstTransactionDate.has(key) || row.billDate < firstTransactionDate.get(key)) firstTransactionDate.set(key, row.billDate);
        });
        const untouched = new Set();
        after.byKey.forEach((records, key) => {
          const fileIdentity = JSON.parse(key)[0];
          records.forEach((record) => {
            const accountKey = [fileIdentity, ''].map((identity) => JSON.stringify([identity, record.merchantId, record.currency]))
              .find((item) => firstTransactionDate.has(item));
            const first = firstTransactionDate.get(accountKey);
            if (first && record.billDate > first && record.billDate <= request.endDate
              && before.marks.has(seedMarkOf(fileIdentity, record))) untouched.add(accountKey);
          });
        });
        if (untouched.size) {
          notes.push(`任务区间内有 ${untouched.size} 个账号在本次交易日期之后已有余额记录，这些记录不会按本次结果重算，请人工核对`);
        }
      }

      if (pendingBills) resultMessage = [pendingBills.automation.message, resultMessage].filter(Boolean).join('；');
      outputs = deliver(outputs, { seedMarks, seedRestores, resultMessage, resultStatus: resultStatusOf(pendingBills), auditNotes });
    } catch (error) {
      if (pendingBills) pendingBills.rollback();
      const { error: failure, outcome } = journal.failBatch(error);
      if (!outcome.restored) {
        throw withAttemptNotes(new AutomationTaskError(
          'AUTOMATION_ROLLBACK_INCOMPLETE',
          '处理失败，且部分余额文件未能自动还原；自动化已停用，请在本机按自动化日志里的恢复清单处理后重新启用',
          {
            fatal: true,
            detailLines: [String(failure.message || ''), ...reportLinesOf(failure)],
            logLines: [mask(failure.message || '')]
          }
        ));
      }
      if (error instanceof AutomationTaskError) throw withAttemptNotes(error);
      if (error instanceof FileValidationError) {
        // 读取银行余额账单时抛出的错误带着从文件里读到的账号（新账号还不在余额管理里）：并入已知账号，一次完成脱敏
        addKnownAccounts(error.balanceCheckAccountValues);
        throw withAttemptNotes(new AutomationTaskError(normalizeCell(error.code) || 'AUTOMATION_GENERATE_FAILED', mask(error.message), {
          detailLines: [String(error.message || ''), ...reportLinesOf(error)]
        }));
      }
      throw withAttemptNotes(error);
    }
    try {
      const committed = journal.commit();
      if (committed && committed.cleanupFailedDirectory) {
        notes.push(`写出记录的临时备份未能清理，可手动删除：${committed.cleanupFailedDirectory}`);
      }
    } catch (_error) {
      // 余额文件已是最终内容；提交只清理批次备份，清理失败不影响结果
      notes.push('写出记录的临时备份未能清理');
    }
    return { outputs, notes, seedMarks, seedRestores, resultMessage, resultStatus: resultStatusOf(pendingBills) };
  }

  return Object.freeze({ runTask });
}

module.exports = {
  assertBillTypeMatchesFiles,
  classifyInputFiles,
  createStatementPipeline,
  findBlockingBalanceWarning,
  findBlockingImportWarning,
  resolveTaskScope,
  seedMarkOf
};
