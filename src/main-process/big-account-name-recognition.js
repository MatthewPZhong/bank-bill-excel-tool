'use strict';

// v3.2.25：按文件名 / 单一 Sheet 的 Sheet 名识别大账号与币种（个性化映射设置「优先识读文件名/sheet名」）。
//   纯函数，不读写文件与数据库。规则见 changes/v3.2.25/feat/statement-filename-account-recognition/spec.md §3。

const path = require('node:path');
const { normalizeMaintainedBigAccounts, stripSpecialCharsForMatch } = require('./big-account-recognition');

const NAME_SOURCE_KINDS = Object.freeze({ fileName: 'file-name', sheetName: 'sheet-name' });
const NAME_SOURCE_LABELS = Object.freeze({ 'file-name': '文件名', 'sheet-name': 'Sheet 名' });
// v3.2.37「只识读文件名」：账单内容与文件名对不上时照样按文件名，识别日志里用这些说法注明（原因见 findNameRecognitionContentConflict）
const CONTENT_CONFLICT_LABELS = Object.freeze({
  'content-unverifiable': '账单内容里有无法核对原值的长数字',
  'content-row-account': '账单行里另有账户号',
  'content-account': '账单内容里的账户号与文件名不同',
  'content-other-account': '账单内容里有其他账户号',
  'content-currency': '账单行的币种与文件名不同'
});

function normalizeText(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

function isAsciiDigit(char) {
  return char >= '0' && char <= '9';
}

function isAsciiLetter(char) {
  return (char >= 'A' && char <= 'Z') || (char >= 'a' && char <= 'z');
}

// 账号在名称中须是完整的一段：账号以数字开头（结尾）时，名称里紧挨着的前（后）一个字符不能是数字；以英文字母开头（结尾）
//   时不能是英文字母。1234567 不命中 91234567、12345678，可命中 1234567USD、招行1234567。其余字符（下划线、空格、中文
//   等）都算分隔。
function isBoundary(edgeChar, neighborChar) {
  if (!neighborChar) return true;
  if (isAsciiDigit(edgeChar)) return !isAsciiDigit(neighborChar);
  if (isAsciiLetter(edgeChar)) return !isAsciiLetter(neighborChar);
  return true;
}

// 在 text 中找出 ids 的全部完整出现（原文精确一致，区分大小写，不做去分隔符的模糊匹配）
function findAccountIdHits(text, ids = []) {
  const source = normalizeText(text);
  const hits = [];
  if (!source) return hits;
  Array.from(new Set((Array.isArray(ids) ? ids : []).map(normalizeText).filter((id) => id !== ''))).forEach((id) => {
    let from = 0;
    while (from <= source.length - id.length) {
      const start = source.indexOf(id, from);
      if (start === -1) break;
      const end = start + id.length;
      if (isBoundary(id[0], source[start - 1]) && isBoundary(id[id.length - 1], source[end])) {
        hits.push({ start, end, id });
      }
      from = start + 1;
    }
  });
  return hits;
}

function compactSpaces(value) {
  return value.replace(/\s+/g, '');
}

// 账号末尾的数字后面跟着这些内容时，可能是日期、期间、计数或金额的一部分，不一定属于账号（NGN wallet 2）：
//   · 数字还没完：2,000，或后面是全角数字；
//   · 单位：2月、2 日、2季度、2个月；
//   · 隔着符号、空格或「至、到、to」等又是一两位数字：2-28、2~3月、2→3月、2 . 1、2 28；
//   · 英文月份、序数与季度：2 Feb、2-Feb-2026、2nd、2Q2026；
//   · 月份在前、年份在后：2.2026、2.2026-3.2026。年份后面又是月份的（2 - 2026-12）是另一段日期，不算。
// 只隔空格的月份和文字（2 12月、2 1-3月、2 结单）是另起一段，括号里的（2 (1)）是重复下载的序号，都不算
const TAIL_MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])';
const TAIL_YEAR = '-(?:19|20)\\d{2}(?!\\d| ?年)';
const TAIL_MONTH_AFTER_YEAR = `[- ]?(?:\\d{1,2}(?!\\d)|${TAIL_MONTH}|[qh]\\d)`;
const DATE_TAIL_PATTERN = new RegExp([
  '^(?:\\d|,\\d{3}(?!\\d))',
  '^(?: ?[年月日号號季周週旬期批次份]|[个個天页頁张張笔筆])',
  '^(?:-\\d{1,2}(?!\\d)| \\d{1,2}(?!\\d|(?:-\\d{1,2})? ?月))',
  `^[- ]?${TAIL_MONTH}`,
  '^(?:st|nd|rd|th|[qh])(?![a-z])',
  `^${TAIL_YEAR}(?!${TAIL_MONTH_AFTER_YEAR}(?!${TAIL_YEAR}(?!${TAIL_MONTH_AFTER_YEAR})))`
].join('|'), 'u');
// 连接两个数字的符号和文字。符号按 Unicode 类别认，不逐个列举，括号除外；修饰字母（撇号 ʼ 等）看上去也是符号；
//   「ー」「一」是输入法常打成横线的字
const TAIL_JOINER_PATTERN = /\s*(?:(?:[\p{Pd}\p{Pc}\p{Po}\p{Pi}\p{Pf}\p{S}\p{Lm}ー一至到和與与及]|(?<![a-z])(?:to|and)(?![a-z]))\s*)+/gu;

// 先统一写法再判断：全角转半角，去掉看不见的字符，连接符号连同两侧空格都记成「-」（千分位逗号保留）。
//   连接符号在兼容转换前后各认一次：№、℅ 转换后成了字母（No、c/o），只在转换后认会漏掉；哪一次像日期都算
function isDateTail(tail) {
  const visible = tail.replace(/\p{Default_Ignorable_Code_Point}/gu, '');
  const unify = (text) => (/^,\d{3}(?!\d)/.test(text) ? text : text.replace(TAIL_JOINER_PATTERN, '-').replace(/\s+/g, ' '));
  return DATE_TAIL_PATTERN.test(unify(visible.normalize('NFKC').toLowerCase()))
    || DATE_TAIL_PATTERN.test(unify(visible.replace(TAIL_JOINER_PATTERN, '-').normalize('NFKC').toLowerCase()));
}

// v3.2.29 带空格的网银账单账户号：名称里的空格按有无、位置都不区分（NGN wallet 2、NGNwallet2、NGN wallet2 是同一个账号），
//   与明细取值忽略空格的口径一致；两侧边界规则不变。否则 NGN wallet 2 会命中另一条较短的 NGN wallet，识别成别的账户
function findAccountIdHitsIgnoringSpaces(text, id) {
  const source = normalizeText(text);
  const pattern = new RegExp(Array.from(compactSpaces(id), (char) => char.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('\\s*'), 'g');
  const hits = [];
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    const start = match.index;
    const end = start + match[0].length;
    if (isBoundary(id[0], source[start - 1]) && isBoundary(id[id.length - 1], source[end])) {
      hits.push({ start, end, id, dateTail: isAsciiDigit(id[id.length - 1]) && isDateTail(source.slice(end)) });
    }
    pattern.lastIndex = start + 1;
  }
  return hits;
}

// 落在末位像日期的较长命中里面的较短账号（忽略空格）：映射写 NGNwallet，名称写「NGN wallet 2月」时按原文找不到它，
//   只剩较长的 NGN wallet 2，会不经确认选错。平时不这样找，不带空格的账户号仍按原文精确匹配
function findHitsInsideDatedHits(text, ids, hits) {
  const dated = hits.filter((hit) => hit.dateTail);
  if (!dated.length) return [];
  return ids.flatMap((id) => findAccountIdHitsIgnoringSpaces(text, id)).filter((hit) => dated.some((other) => (
    other.start <= hit.start && other.end >= hit.end && (other.end - other.start) > (hit.end - hit.start)
  )));
}

// 一个命中被另一个更长的命中完整覆盖时只留更长的（如同时维护了 1234567 与 1234567-01，名称里是 1234567-01）。
//   更长的那个末位可能是日期（dateTail）时两个都留，按多个账号交给确认页，不替用户选
function dropCoveredHits(hits) {
  return hits.filter((hit) => !hits.some((other) => (
    other !== hit && other.dateTail !== true
      && other.start <= hit.start && other.end >= hit.end
      && (other.end - other.start) > (hit.end - hit.start)
  )));
}

// 名称里的币种：连续的英文字母整段（两侧不是英文字母）恰为已知币种代码，不分大小写；与账号命中重叠的不算
function findCurrencyTokens(text, knownCodes, accountHits = []) {
  const source = normalizeText(text);
  const tokens = [];
  const pattern = /[A-Za-z]+/g;
  let match = pattern.exec(source);
  while (match) {
    const start = match.index;
    const end = start + match[0].length;
    const code = match[0].toUpperCase();
    const overlapsAccount = accountHits.some((hit) => start < hit.end && end > hit.start);
    if (!overlapsAccount && knownCodes.has(code)) tokens.push(code);
    match = pattern.exec(source);
  }
  return Array.from(new Set(tokens));
}

// v3.2.31：按账单币种维护的网银账单账户号（byCurrency）对应几个清结算账号，名称只能确定到网银账单账户号本身：以它作为
//   识别出的账号，分配后按各行币种换成清结算账号
function clearingTargetOf(bankId, mapping) {
  return mapping && mapping.byCurrency ? normalizeText(bankId) : normalizeText(mapping && mapping.clearingAccountId);
}

// 账户映射（网银账单账户号 → 清结算系统银行账号）在名称中的命中，映射时预先算好，识别时不再需要账户映射
function findBridgeHits(text, accountMappingByBankId = {}) {
  const clearingByBankId = new Map();
  const currencyMappedIds = new Set();
  Object.entries(accountMappingByBankId || {}).forEach(([bankId, mapping]) => {
    const normalizedBankId = normalizeText(bankId);
    const clearingAccountId = clearingTargetOf(bankId, mapping);
    if (normalizedBankId && clearingAccountId) clearingByBankId.set(normalizedBankId, clearingAccountId);
    if (mapping && mapping.byCurrency) currencyMappedIds.add(normalizedBankId);
  });
  const bankIds = Array.from(clearingByBankId.keys());
  const spacedIds = bankIds.filter((bankId) => /\s/.test(bankId)).map(compactSpaces);
  // 不带空格的账户号照原文精确匹配；其中包含某个带空格账户号的（NGNwallet2 与 NGN wallet）也忽略空格，较短的才不会抢先
  const ignoresSpaces = (bankId) => spacedIds.some((spacedId) => compactSpaces(bankId).includes(spacedId));
  const hits = findAccountIdHits(text, bankIds.filter((bankId) => !ignoresSpaces(bankId)))
    .concat(bankIds.filter(ignoresSpaces).flatMap((bankId) => findAccountIdHitsIgnoringSpaces(text, bankId)));
  return hits.concat(findHitsInsideDatedHits(text, bankIds, hits)).map((hit) => Object.freeze({
    start: hit.start,
    end: hit.end,
    clearingAccountId: clearingByBankId.get(hit.id),
    ...(currencyMappedIds.has(hit.id) ? { byCurrency: true } : {}),
    ...(hit.dateTail ? { dateTail: true } : {})
  }));
}

// 表头之前可检查的单元格数上限：超过即按内容无法核对处理（不按名称识别），避免在异常大的表头前区域上逐格比对
const CONTENT_CELL_LIMIT = 5000;
const SHEET_NAME_EXTENSION = '.xlsx';
// Excel 等给新工作表起的默认名（Sheet1、工作表1 …；纯文本、网页表格被读取库读成工作簿时的合成表名也是 Sheet1）
const DEFAULT_SHEET_NAME_PATTERN = /^(?:sheet|工作表)\s*\d+$/i;

// Sheet 名只在能确定是用户看到的表名时使用：读取层确认是 OOXML 工作簿（ooxmlWorkbook，按文件内容判断，不只看扩展名）的
//   .xlsx 文件恰好一个工作表，表名不是默认名、不含 `&`（其他容器经读取库得到的表名键可能带 XML 转义，如 `&amp;`，
//   与显示的表名不是同一段文字；内容是 ODS、二进制 xls 而扩展名写成 .xlsx 的文件也不算）
function resolveRecognizableSheetName(filePath, sheetNames, ooxmlWorkbook) {
  if (ooxmlWorkbook !== true) return '';
  if (path.extname(String(filePath || '')).toLowerCase() !== SHEET_NAME_EXTENSION) return '';
  const names = Array.isArray(sheetNames) ? sheetNames : [];
  const sheetName = names.length === 1 ? normalizeText(names[0]) : '';
  if (!sheetName || sheetName.includes('&') || DEFAULT_SHEET_NAME_PATTERN.test(sheetName)) return '';
  return sheetName;
}

// 首个表头之前的全部内容（不只是按内容识别用的紧邻表头的几行）：各单元格的文本，以及其中有没有无法核对原值的长数字
//   （没有文件原文的 16 位及以上整数：超出安全整数范围的，或仍在范围内但 Excel 按 15 位有效数字存数、可能已不是原值的）。
//   workbookRows 为读取到的整表（带 sourceText / firstRowNumber），headerRowNumbers 为各分段表头的物理行号。
//   定位不到表头、或表头前的单元格超过上限时按无法核对处理。
function collectPreHeaderContent(workbookRows, headerRowNumbers) {
  const rows = Array.isArray(workbookRows) ? workbookRows : [];
  const sourceText = rows.sourceText instanceof Map ? rows.sourceText : null;
  const rowNumberOffset = Number(rows.firstRowNumber) > 1 ? Number(rows.firstRowNumber) - 1 : 0;
  const headerIndexes = (Array.isArray(headerRowNumbers) ? headerRowNumbers : [])
    .map((rowNumber) => Number(rowNumber) - rowNumberOffset - 1)
    .filter((index) => Number.isInteger(index) && index >= 0);
  if (!headerIndexes.length) return { cells: [], unverifiable: true };
  const cells = new Set();
  // 读成数字的整数单元格另记一份：读取时可能丢了前导零（网页表格里的 0012345、按 0000000 格式显示的数字都读成 12345）。长整数
  //   取回的原文同样算：xlsx 存的数值不带前导零
  const numericCells = new Set();
  let unverifiable = false;
  let scanned = 0;
  for (const [rowIndex, row] of rows.slice(0, Math.min(...headerIndexes)).entries()) {
    const rowText = sourceText ? sourceText.get(rowIndex) : null;
    for (const [columnIndex, cell] of (Array.isArray(row) ? row : []).entries()) {
      if (cell === null || cell === undefined || cell === '') continue;
      scanned += 1;
      // 按扫描过的非空单元格计数，超过上限即按无法核对处理
      if (scanned > CONTENT_CELL_LIMIT) return { cells: [], numericCells: [], unverifiable: true };
      if (rowText && rowText.has(columnIndex)) {
        const text = normalizeText(rowText.get(columnIndex));
        cells.add(text);
        numericCells.add(text);
      } else if (typeof cell === 'number' && Number.isInteger(cell) && Math.abs(cell) >= 1e15) {
        unverifiable = true;
      } else {
        cells.add(normalizeText(cell));
        if (typeof cell === 'number' && Number.isInteger(cell) && cell >= 0) numericCells.add(String(cell));
      }
    }
  }
  cells.delete('');
  return { cells: Array.from(cells), numericCells: Array.from(numericCells), unverifiable };
}

// sheetNames：读取结果上的工作簿全部 Sheet 名（纯文本 csv 为 [null]），是否采用见 resolveRecognizableSheetName
// ooxmlWorkbook：读取层按文件内容确认是 OOXML 工作簿（.xlsx 的真实格式）
// fileNameOnly（v3.2.37「只识读文件名」）：不取 Sheet 名，并标在结果上，见 recognizeBigAccountFromNameSources
// workbookRows / headerRowNumbers：给了 workbookRows 时另记下首个表头之前的内容与账户映射，供核对内容与名称是否一致
function buildBigAccountNameSources({
  filePath, sheetNames = null, accountMappingByBankId = {}, workbookRows = null, headerRowNumbers = [], ooxmlWorkbook = false,
  fileNameOnly = false
} = {}) {
  const sources = [];
  const fileBaseName = path.basename(String(filePath || ''));
  const fileNameText = normalizeText(path.basename(fileBaseName, path.extname(fileBaseName)));
  if (fileNameText) {
    sources.push(Object.freeze({
      kind: NAME_SOURCE_KINDS.fileName,
      text: fileNameText,
      bridgeHits: Object.freeze(findBridgeHits(fileNameText, accountMappingByBankId))
    }));
  }
  const sheetNameText = fileNameOnly ? '' : resolveRecognizableSheetName(filePath, sheetNames, ooxmlWorkbook);
  if (sheetNameText) {
    sources.push(Object.freeze({
      kind: NAME_SOURCE_KINDS.sheetName,
      text: sheetNameText,
      bridgeHits: Object.freeze(findBridgeHits(sheetNameText, accountMappingByBankId))
    }));
  }
  const content = workbookRows ? collectPreHeaderContent(workbookRows, headerRowNumbers) : null;
  return Object.freeze({
    version: 1,
    sources: Object.freeze(sources),
    ...(fileNameOnly ? { fileNameOnly: true } : {}),
    ...(content ? {
      content: Object.freeze({
        cells: Object.freeze(content.cells),
        numericCells: Object.freeze(content.numericCells),
        unverifiable: content.unverifiable
      }),
      // 账户映射（网银账单账户号 → 清结算账号）：内容里出现的网银账单账户号按它换成清结算账号后再与名称比较
      accountMappings: Object.freeze(Object.entries(accountMappingByBankId || {})
        .map(([bankId, mapping]) => Object.freeze({
          bankId: normalizeText(bankId),
          clearingAccountId: clearingTargetOf(bankId, mapping)
        }))
        .filter((mapping) => mapping.bankId && mapping.clearingAccountId))
    } : {})
  });
}

// 在一段名称里识别大账号 / 币种。返回 status：
//   ok        —— 唯一确定账号与币种（accountOnly 时只确定账号：currency 为空，名称里写了币种时另给 nameCurrency，
//                并给出该账号维护的币种 accountCurrencies 供核对内容）
//   none      —— 名称里没有已维护的账号
//   ambiguous —— 有账号但不能唯一确定（reason：multiple-accounts / unmaintained-account / currency-missing /
//                currency-mismatch / multiple-currencies）
// accountOnly：模板勾选了「币种取自账单内容」——名称只用来确定账号，币种按账单每行取值；名称不带币种也算识别出
function recognizeBigAccountFromText({
  text, bridgeHits = [], maintainedBigAccounts = [], currencyCodes = [], accountOnly = false
} = {}) {
  const options = normalizeMaintainedBigAccounts(maintainedBigAccounts);
  const maintainedIds = Array.from(new Set(options.map((option) => option.merchantId)));
  const maintainedIdSet = new Set(maintainedIds);
  const datedHits = (Array.isArray(bridgeHits) ? bridgeHits : []).filter((hit) => hit && hit.dateTail);
  const hits = findAccountIdHits(text, maintainedIds).concat(findHitsInsideDatedHits(text, maintainedIds, datedHits))
    .map((hit) => ({ start: hit.start, end: hit.end, merchantId: hit.id,
      dateTail: datedHits.some((other) => other.start === hit.start && other.end === hit.end) }))
    // 账户映射换出的清结算账号没有维护（原文不在大账号库里）的命中也留下参与覆盖判断：映射表已说明这段名称是哪个账户，
    //   不能当它不存在而退回到它里面较短的已维护账号（如 1234567-01 → 9999999 未维护，库里只有 1234567）
    .concat((Array.isArray(bridgeHits) ? bridgeHits : [])
      .filter((hit) => hit && normalizeText(hit.clearingAccountId) !== '')
      .map((hit) => ({ start: hit.start, end: hit.end, merchantId: normalizeText(hit.clearingAccountId), dateTail: hit.dateTail,
        converted: hit.byCurrency !== true })));
  const keptHits = dropCoveredHits(hits);
  const merchantIds = Array.from(new Set(keptHits.map((hit) => hit.merchantId)));
  if (!merchantIds.length) return { status: 'none' };
  if (merchantIds.length > 1) return { status: 'ambiguous', reason: 'multiple-accounts' };
  // 名称指向的账号没有维护：识别不出，由确认页的原有流程提示
  if (!maintainedIdSet.has(merchantIds[0])) return { status: 'ambiguous', reason: 'unmaintained-account' };

  const merchantId = merchantIds[0];
  // v3.2.31：按币种维护的网银账单账户号，账单里没有维护的币种由生成前核对按文件、币种、行号列出，这里不因它转确认页
  //   （确认页选的仍是这个账户号，改变不了结果）；名称里写的币种照常核对
  const currencyMapped = (Array.isArray(maintainedBigAccounts) ? maintainedBigAccounts : [])
    .some((account) => account && account.accountMapping && normalizeText(account.merchantId) === merchantId);
  // 不分币种的映射换出的清结算账号，恰好与另一个按币种维护的网银账单账户号同名：按识别结果分配会再按币种换一次、记到别的
  //   账号，转确认页
  if (currencyMapped && keptHits.some((hit) => hit.converted && hit.merchantId === merchantId)) {
    return { status: 'ambiguous', reason: 'account-id-collision' };
  }
  const accountCurrencies = Array.from(new Set(options
    .filter((option) => option.merchantId === merchantId)
    .map((option) => option.currency)
    .filter((currency) => currency !== '')));
  // 没有维护币种的账号在确认页也选不了，不自动识别
  if (!accountCurrencies.length) return { status: 'ambiguous', reason: 'currency-missing' };

  const knownCodes = new Set((Array.isArray(currencyCodes) ? currencyCodes : [])
    .concat(options.map((option) => option.currency))
    .map((code) => normalizeText(code).toUpperCase())
    .filter((code) => code !== ''));
  const tokens = findCurrencyTokens(text, knownCodes, keptHits);
  if (tokens.length > 1) return { status: 'ambiguous', reason: 'multiple-currencies' };
  if (tokens.length === 1) {
    const currency = accountCurrencies.find((item) => item.toUpperCase() === tokens[0]);
    if (!currency) return { status: 'ambiguous', reason: 'currency-mismatch' };
    if (accountOnly) {
      return { status: 'ok', merchantId, currency: '', nameCurrency: currency, accountCurrencies, ...(currencyMapped ? { currencyMapped } : {}) };
    }
    return { status: 'ok', merchantId, currency };
  }
  if (accountOnly) return { status: 'ok', merchantId, currency: '', accountCurrencies, ...(currencyMapped ? { currencyMapped } : {}) };
  if (accountCurrencies.length === 1) return { status: 'ok', merchantId, currency: accountCurrencies[0] };
  return { status: 'ambiguous', reason: 'currency-missing' };
}

// text 中 needle 的全部出现位置（普通子串，不看两侧字符）
function findSubstringSpans(text, needle) {
  const spans = [];
  if (!text || !needle) return spans;
  let from = 0;
  while (from <= text.length - needle.length) {
    const start = text.indexOf(needle, from);
    if (start === -1) break;
    spans.push({ start, end: start + needle.length });
    from = start + 1;
  }
  return spans;
}

// 一段内容文本里是否出现了名称识别结果以外的账号。owns：指向名称识别出的账号的写法（账号本身、映射到它的网银账单
//   账户号）；others：指向其他账号的写法。另一个账号的出现只有被某个 own 的出现完整包住、且比它短时才不算（如内容写的是
//   1234567-01，名称识别出的也是 1234567-01，其中的 1234567 不另算）；部分重叠、一样长（去分隔符后同值的两个不同账号）
//   都算出现了另一个账号。
function mentionsOtherAccount(text, owns, others) {
  const ownSpans = owns.flatMap((own) => findSubstringSpans(text, own));
  return others.some((other) => findSubstringSpans(text, other).some((span) => !ownSpans.some((own) => (
    own.start <= span.start && own.end >= span.end && (own.end - own.start) > (span.end - span.start)
  ))));
}

// 名称识别出的账号 / 币种与账单内容是否一致。content 为账单内容里与账户归属有关的信息（都可缺省）：
//   unverifiable         —— 内容里有无法核对原值的长数字（可能正是另一个账号）
//   rowMerchantIds       —— 各行已映射出的 MerchantId（如「拆分/合并明细账单」的拆分行从自己的源列取账号）
//   merchantIds          —— 按内容经账户映射换出的清结算账号（含未维护的）
//   extractedMerchantIds —— 按内容直接识别出的账号（与确认页【提取大账号顺序】同一口径，含模糊命中）
//   currencies           —— 各行已映射出的 Currency
//   cells                —— 表头之前各单元格的文本
//   numericCells         —— 其中读成数字的整数单元格（可能丢了前导零）
//   knownMerchantIds     —— 已维护的全部大账号（整批候选与名称识别的候选范围）
//   accountMappings      —— 账户映射 [{ bankId, clearingAccountId }]
// 返回冲突原因（content-unverifiable / content-row-account / content-account / content-currency /
//   content-other-account），没有冲突返回 ''。行里已经读出账号的文件不按名称识别（不论是否与名称相同：本功能只用于
//   账单里没有账户信息的文件）；其余只要内容里出现了与名称不同的账号或币种就算冲突，不取决于内容里各账号、维护列表里
//   各账号的先后顺序。
//   只确定账号的识别结果（accountOnly，currency 为空）：各行币种须都在该账号维护的币种（accountCurrencies）里，名称里写了
//   币种（nameCurrency）时各行须都是这个币种，否则同样是 content-currency
function findNameRecognitionContentConflict({
  merchantId, currency, nameCurrency = '', accountCurrencies = null, currencyMapped = false
} = {}, content = null) {
  if (!content) return '';
  if (content.unverifiable) return 'content-unverifiable';
  const recognizedId = normalizeText(merchantId);
  const recognizedCurrency = normalizeText(currency).toUpperCase();
  const listOf = (values) => (Array.isArray(values) ? values : []).map(normalizeText).filter((value) => value !== '');
  if (listOf(content.rowMerchantIds).length) return 'content-row-account';
  if (listOf(content.merchantIds).some((id) => id !== recognizedId)) return 'content-account';
  if (!recognizedCurrency && Array.isArray(accountCurrencies)) {
    const allowed = new Set(listOf(accountCurrencies).map((code) => code.toUpperCase()));
    const expected = normalizeText(nameCurrency).toUpperCase();
    if (listOf(content.currencies).some((code) => (
      (!currencyMapped && !allowed.has(code.toUpperCase())) || (expected !== '' && code.toUpperCase() !== expected)
    ))) return 'content-currency';
  } else if (listOf(content.currencies).some((code) => code.toUpperCase() !== recognizedCurrency)) {
    return 'content-currency';
  }

  // 表头之前的文本：原文与去分隔符后（与按内容识别同一口径）各找一遍。账号是否相同按原文判断，去分隔符后同值的两个
  //   维护账号（如 123-456 与 123456）仍是两个账号。账户映射里的网银账单账户号按它映射到的清结算账号归属
  const mappings = (Array.isArray(content.accountMappings) ? content.accountMappings : [])
    .map((mapping) => ({ bankId: normalizeText(mapping && mapping.bankId), clearingAccountId: normalizeText(mapping && mapping.clearingAccountId) }))
    .filter((mapping) => mapping.bankId && mapping.clearingAccountId);
  const unique = (values) => Array.from(new Set(values.filter((value) => value !== '')));
  const owns = unique([recognizedId, ...mappings.filter((mapping) => mapping.clearingAccountId === recognizedId).map((mapping) => mapping.bankId)]);
  // 一个写法可以同时指向两个账户（既是另一个已维护的大账号，又是映射到名称里账号的网银账单账户号）：两种归属都保留，
  //   不因为它也指向名称里的账号就从「其他账号」里去掉——同一位置等长的两种归属算出现了另一个账号
  const others = unique([
    ...listOf(content.knownMerchantIds).filter((id) => id !== recognizedId),
    ...mappings.filter((mapping) => mapping.clearingAccountId !== recognizedId).map((mapping) => mapping.bankId)
  ]);
  const strippedOwns = unique(owns.map((id) => stripSpecialCharsForMatch(id)));
  const strippedOthers = unique(others.map((id) => stripSpecialCharsForMatch(id)));
  const mentionsOther = listOf(content.cells).some((cell) => (
    mentionsOtherAccount(cell, owns, others)
      || mentionsOtherAccount(stripSpecialCharsForMatch(cell), strippedOwns, strippedOthers)
  ));
  if (mentionsOther) return 'content-other-account';
  // 读成数字的单元格可能丢了前导零：其他账号去掉前导零后的写法出现在这类单元格里也算（如库里有 0012345 与 12345，
  //   内容里的 0012345 被读成数字 12345，名称是 12345：不能当成与名称一致）
  const zeroTrimmedOthers = unique(strippedOthers
    .filter((id) => /^0+[0-9]+$/.test(id))
    .map((id) => id.replace(/^0+/, '')));
  if (zeroTrimmedOthers.length
    && listOf(content.numericCells).some((cell) => zeroTrimmedOthers.some((id) => cell.includes(id)))) {
    return 'content-other-account';
  }
  // 按内容直接识别出的账号不是名称里的账号：冲突。它是名称里账号的一部分时（如库里同时有 1234567 与 1234567-01，
  //   模糊识别按维护顺序可能给出较短的那个）不单独作数，是否另有账号已由上面按出现位置判断
  //   名称里账号的写法包括映射到它的网银账单账户号（内容与名称写的都是那个网银账单账户号时，其中较短的账号同样不单独作数）
  const extractedConflict = listOf(content.extractedMerchantIds).some((id) => (
    id !== recognizedId && !strippedOwns.some((own) => own.includes(stripSpecialCharsForMatch(id)))
  ));
  return extractedConflict ? 'content-account' : '';
}

// 先文件名、后 Sheet 名；前一个来源里有账号但不能唯一确定时即判为识别不出，不再看后一个来源。
//   给了 content 时，名称唯一确定的结果还须与账单内容一致，否则返回 status: 'conflict'（见 findNameRecognitionContentConflict）；
//   名称来源里记下的表头之前的内容与账户映射一并参与核对
// accountOnly：见 recognizeBigAccountFromText。前面没有账号的来源（如文件名 statement_USD）里写的币种同样算名称里的币种：
//   账号由后面的来源（Sheet 名）确定时一并核对（与后一来源的币种不同、有多个、或不是该账号维护的币种即识别不出；
//   内容各行须都是这个币种，见 findNameRecognitionContentConflict），不因换了来源丢掉（Codex 审查第 2 轮 P1 ⚠️ 资金口径）
// v3.2.37「只识读文件名」（nameSources.fileNameOnly）：账户和币种只看文件名，内容不一致不拦截，原因记在 contentConflict 供日志注明
//   （⚠️ 资金口径，用户 2026-12-28 确认）。仍算识别不出的只有两种：文件里不止一个表头（content.multipleHeaders）；同时勾选
//   「币种取自账单内容」时，各行币种不在该账号维护的范围内、或与文件名里写的币种不同
function recognizeBigAccountFromNameSources({
  nameSources, maintainedBigAccounts = [], currencyCodes = [], content = null, accountOnly = false
} = {}) {
  const sources = nameSources && Array.isArray(nameSources.sources) ? nameSources.sources : [];
  const skippedCurrencyTokens = new Set();
  for (const source of sources) {
    const result = recognizeBigAccountFromText({
      text: source && source.text,
      bridgeHits: source && source.bridgeHits,
      maintainedBigAccounts,
      currencyCodes,
      accountOnly
    });
    if (result.status === 'none') {
      if (accountOnly) {
        findNameCurrencyTokens(source && source.text, maintainedBigAccounts, currencyCodes).forEach((code) => skippedCurrencyTokens.add(code));
      }
      continue;
    }
    if (result.status !== 'ok') return { ...result, source: source.kind };
    let recognized = result;
    if (accountOnly && skippedCurrencyTokens.size) {
      const tokens = new Set(skippedCurrencyTokens);
      if (result.nameCurrency) tokens.add(normalizeText(result.nameCurrency).toUpperCase());
      if (tokens.size > 1) return { status: 'ambiguous', reason: 'multiple-currencies', source: source.kind };
      const [token] = Array.from(tokens);
      const nameCurrency = (Array.isArray(result.accountCurrencies) ? result.accountCurrencies : [])
        .find((item) => normalizeText(item).toUpperCase() === token);
      if (!nameCurrency) return { status: 'ambiguous', reason: 'currency-mismatch', source: source.kind };
      recognized = { ...result, nameCurrency };
    }
    const recorded = nameSources.content || null;
    const conflict = findNameRecognitionContentConflict(recognized, content ? {
      ...content,
      unverifiable: Boolean(content.unverifiable || (recorded && recorded.unverifiable)),
      cells: (Array.isArray(content.cells) ? content.cells : []).concat(recorded && Array.isArray(recorded.cells) ? recorded.cells : []),
      numericCells: (Array.isArray(content.numericCells) ? content.numericCells : [])
        .concat(recorded && Array.isArray(recorded.numericCells) ? recorded.numericCells : []),
      accountMappings: Array.isArray(nameSources.accountMappings) ? nameSources.accountMappings : []
    } : null);
    if (conflict && nameSources.fileNameOnly === true) {
      const blocking = content.multipleHeaders
        ? conflict
        : accountOnly && findNameRecognitionContentConflict(recognized, { currencies: content.currencies });
      if (!blocking) return { ...recognized, source: source.kind, contentConflict: conflict };
      return { status: 'conflict', reason: blocking, source: source.kind };
    }
    return conflict
      ? { status: 'conflict', reason: conflict, source: source.kind }
      : { ...recognized, source: source.kind };
  }
  return { status: 'none' };
}

// 名称文本里写的币种代码（币种映射表的代码与大账号维护的币种），用于没有账号的名称来源
function findNameCurrencyTokens(text, maintainedBigAccounts = [], currencyCodes = []) {
  const knownCodes = new Set((Array.isArray(currencyCodes) ? currencyCodes : [])
    .concat(normalizeMaintainedBigAccounts(maintainedBigAccounts).map((option) => option.currency))
    .map((code) => normalizeText(code).toUpperCase())
    .filter((code) => code !== ''));
  return findCurrencyTokens(text, knownCodes, []);
}

module.exports = {
  NAME_SOURCE_KINDS,
  NAME_SOURCE_LABELS,
  CONTENT_CONFLICT_LABELS,
  findAccountIdHits,
  buildBigAccountNameSources,
  recognizeBigAccountFromText,
  findNameRecognitionContentConflict,
  recognizeBigAccountFromNameSources
};
