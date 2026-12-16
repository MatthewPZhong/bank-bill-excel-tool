'use strict';

// 设置 → 模板文件：可替换模板的导入预检与兼容复核。
// 每个契约直接调用对应模块写出时使用的校验函数，导入时的判定与运行时一致；
// 另加只在预检时检查、但会影响输出或回读的约束（如平盘结果模板的多余表头）。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const sax = require('sax');
const XLSX = require('xlsx');

const { PRIMARY_ARCHIVE_SCOPES } = require('../archive-center/module-scope-registry');
const { TEMPLATE_SHEETS, validateTemplateWorkbook } = require('../pre-fund-reconciliation/excel-writer');
const {
  MAIL_HEADERS,
  validateBankTemplateWorkbook,
  validateMailTemplateWorkbook
} = require('../duplicate-inbound-match/excel-writer');
const {
  BANK_SHEET_NAME,
  POSITION_BANK_HEADERS,
  validateResultTemplateWorkbook
} = require('./position-structures');
const { BANK_STATEMENT_FIELDS } = require('../../constants/bank-statement-fields');
const {
  canonicalHeaderMapping,
  describeCanonicalMapping,
  storedHeaderNames
} = require('../../backend/file-service/header-structure-diff');
const { parseFundTypeEnumWorkbook } = require('../../constants/fund-type-enum');
const { CUSTOM_VALUE_SENTINEL } = require('../../constants/gateway-recon-headers-loader');
const { ALL_CELLS, sheetCells } = require('../../constants/sheetjs-sparse-cells');
const { TEMPLATE_RESOURCES } = require('./catalog');
const { INPUT_STRUCTURES, inputStructureOf, isSingleSheetStructure, structureLabel } = require('./input-structures');
const { inputStructureValuesFromHeaders, sheetHeaders } = require('./workbook-structure');
const { hasHandoffControlCharacter } = require('../../backend/vcc-financial-op/import-handoff');
const { MAX_EXCEL_ROW_HEIGHT } = require('../vcc-financial-op-writer');
const { probePendingTemplate } = require('../vcc-financial-op-result-workbook-writer');

const MAX_IMPORT_BYTES = 20 * 1024 * 1024;
const MODULE_NAMES = new Map([
  ...PRIMARY_ARCHIVE_SCOPES.map((scope) => [scope.id, scope.name]),
  // v3.2.26：平盘后端清空后移出存档范围，但其模板资源保留，用途说明仍显示模块名。
  ['position-reconciliation-process', '平盘对账数据处理'],
  // v3.2.30：业务OP校验不接存档中心，名称在此补充。
  ['biz-op-check', '业务OP校验']
]);
// 与 vcc-financial-op-writer buildPendingSheet 写入的表头一致（H、I 为间隔列）。
const VCC_PENDING_HEADERS = Object.freeze([
  'channel', '是否错币', '流水_币种', '币种', '备注', '求和项:流水_对账金额', '求和项:金额', 'H 列', 'I 列', '币种', '差额'
]);

const errorText = (error) => (error && error.message ? String(error.message) : '未知错误');
// 文件系统等运行环境错误（Node 系统错误带 syscall）不代表模板不兼容：检查判 fail，但结果标为 transient，不被缓存。
//   读取层会把系统错误包装成业务错误（如 ZIP 读取的 BigTableImportError、校验收尾的 AggregateError），沿 cause 与 errors 查找。
function isEnvironmentError(error, seen = new Set()) {
  if (!error || typeof error !== 'object' || seen.has(error)) return false;
  seen.add(error);
  if (typeof error.syscall === 'string') return true;
  if (Array.isArray(error.errors) && error.errors.some((item) => isEnvironmentError(item, seen))) return true;
  return isEnvironmentError(error.cause, seen);
}
const cellText = (value) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && Array.isArray(value.richText)) return value.richText.map((part) => part.text || '').join('');
  if (typeof value === 'object' && value.text !== undefined) return String(value.text);
  return String(value);
};
const listText = (values, limit = 3) => `${values.slice(0, limit).join('、')}${values.length > limit ? ` 等 ${values.length} 个` : ''}`;

function createCheckList() {
  const checks = [];
  let transient = false;
  return {
    checks,
    add(label, status, detail) {
      checks.push({ group: 'file', label, status, detail });
    },
    environment(label, error) {
      transient = true;
      checks.push({ group: 'file', label, status: 'fail', detail: `运行环境异常（${errorText(error)}），未能完成检查，请稍后重试` });
    },
    get failed() {
      return checks.some((check) => check.status === 'fail');
    },
    get transient() {
      return transient;
    }
  };
}

// ExcelJS 4.4 读入时把数据验证（sqref）与合并单元格（ref）的范围逐格展开：几 KB 的文件只要范围写成整张表，
// 主进程就要分配上百亿项。读入前先流式扫描工作表 XML，统计这两类范围覆盖的单元格数，超出上限即拒绝。
const MAX_EXPANDED_CELLS = 1048576;
const EXCEL_MAX_ROWS = 1048576;
const EXCEL_MAX_COLUMNS = 16384;

// 单个引用（A1、A1:C3、A:C、1:3，可带 $）覆盖的单元格数；无法识别时返回 null。
function refCellCount(ref) {
  const [start, end = start] = String(ref).replace(/\$/g, '').split(':');
  const parse = (text) => {
    const match = /^([A-Z]*)(\d*)$/i.exec(text);
    if (!match || (!match[1] && !match[2])) return null;
    return { c: match[1] ? XLSX.utils.decode_col(match[1].toUpperCase()) : null, r: match[2] ? Number(match[2]) - 1 : null };
  };
  const s = parse(start);
  const e = parse(end);
  if (!s || !e) return null;
  const rows = Math.abs((e.r ?? EXCEL_MAX_ROWS - 1) - (s.r ?? 0)) + 1;
  const columns = Math.abs((e.c ?? EXCEL_MAX_COLUMNS - 1) - (s.c ?? 0)) + 1;
  return rows * columns;
}

// sqref 是空格分隔的多个引用。
function sqrefCellCount(sqref) {
  return String(sqref).trim().split(/\s+/).filter(Boolean)
    .reduce((total, part) => total + (refCellCount(part) ?? 0), 0);
}

// 定义名称的公式按逗号分隔多个区域（引号内的逗号属于工作表名），返回去掉工作表名的区域列表。
function definedNameRanges(formula) {
  const parts = [];
  let current = '';
  let quoted = false;
  for (const char of String(formula)) {
    if (char === "'") quoted = !quoted;
    if (char === ',' && !quoted) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts.map((part) => part.trim().replace(/^.*!/, '')).filter(Boolean);
}

function saxScan(stream, handlers) {
  return new Promise((resolve, reject) => {
    const parser = sax.createStream(true, {});
    for (const [event, handler] of Object.entries(handlers)) parser.on(event, handler);
    parser.on('error', reject);
    parser.on('end', resolve);
    stream.on('error', reject);
    stream.pipe(parser);
  });
}

// 读入前的原始 XML 扫描：数据验证与合并单元格覆盖的单元格数，以及各工作表的打印区域
// （ExcelJS 读入时同一个打印区域定义中的多个区域只保留第一个，按原始定义判断）。
async function scanWorkbookXml(bytes) {
  const zip = await JSZip.loadAsync(bytes);
  let expandedCells = 0;
  const sheetPaths = Object.keys(zip.files).filter((name) => /^xl\/worksheets\/[^/]+\.xml$/i.test(name)).sort();
  for (const name of sheetPaths) {
    await saxScan(zip.file(name).nodeStream(), {
      opentag(node) {
        const local = node.name.replace(/^.*:/, '');
        if (local === 'dataValidation' && node.attributes.sqref) expandedCells += sqrefCellCount(node.attributes.sqref);
        else if (local === 'mergeCell' && node.attributes.ref) expandedCells += sqrefCellCount(node.attributes.ref);
      }
    });
    if (expandedCells > MAX_EXPANDED_CELLS) break;
  }
  const sheetNames = [];
  const printAreas = new Map();
  const workbookXml = zip.file('xl/workbook.xml');
  if (workbookXml) {
    let printArea = null;
    await saxScan(workbookXml.nodeStream(), {
      opentag(node) {
        const local = node.name.replace(/^.*:/, '');
        if (local === 'sheet') sheetNames.push(String(node.attributes.name || ''));
        if (local === 'definedName' && node.attributes.name === '_xlnm.Print_Area' && node.attributes.localSheetId !== undefined) {
          printArea = { sheetIndex: Number(node.attributes.localSheetId), formula: '' };
        }
      },
      text(text) {
        if (printArea) printArea.formula += text;
      },
      closetag(name) {
        if (!printArea || name.replace(/^.*:/, '') !== 'definedName') return;
        const sheetName = sheetNames[printArea.sheetIndex];
        if (sheetName !== undefined) printAreas.set(sheetName, [...(printAreas.get(sheetName) || []), ...definedNameRanges(printArea.formula)]);
        printArea = null;
      }
    });
  }
  return { expandedCells, printAreas, sheetNames };
}

// 输出端按结果行数调整打印区域，只支持每个工作表一个、写明首尾单元格的区域（如 $A$1:$AW$100）：
//   多个区域逐段延伸会重叠；整列（$A:$AW）、整行（$1:$3）与单个单元格，ExcelJS 读入后变成无效区域或丢失。
const EXPLICIT_RANGE = /^\$?[A-Z]{1,3}\$?\d+:\$?[A-Z]{1,3}\$?\d+$/i;
function printAreaChecks(list, printAreas, sheetNames) {
  const multiple = sheetNames.filter((name) => (printAreas.get(name) || []).length > 1);
  if (multiple.length) {
    list.add('打印区域', 'fail', `${multiple.map((name) => `「${name}」`).join('、')}设置了多个打印区域，导出时无法按结果行数调整，请在 Excel 中只保留一个区域后再导入`);
  }
  const unsupported = sheetNames.filter((name) => (printAreas.get(name) || []).length === 1 && !EXPLICIT_RANGE.test(printAreas.get(name)[0]));
  if (unsupported.length) {
    list.add('打印区域', 'fail', `${unsupported.map((name) => `「${name}」的打印区域 ${printAreas.get(name)[0]}`).join('、')} 不是明确的单元格区域，导出时无法按结果行数调整，请设置为如 $A$1:$AW$100 的区域后再导入`);
  }
}

// 资金对账与平盘按工作表名称与顺序使用模板；图表工作表等非普通工作表不在 ExcelJS 的工作表列表中，
// 会让打印区域等按序号对应的定义落到错误的工作表上，不接受。
function sheetKindCheck(list, workbook, rawSheetNames) {
  if (!rawSheetNames || rawSheetNames.length === workbook.worksheets.length) return true;
  const worksheetNames = new Set(workbook.worksheets.map((sheet) => sheet.name));
  const others = rawSheetNames.filter((name) => !worksheetNames.has(name));
  list.add('Sheet 结构', 'fail', `含图表工作表等非普通工作表${others.length ? `（${listText(others)}）` : ''}，请删除后再导入`);
  return false;
}

async function loadExcelWorkbook(bytes) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  return workbook;
}

// 第 1 行在指定列之后仍有内容的表头（ExcelJS 口径）。
function extraHeaders(worksheet, expectedCount) {
  const row = worksheet.getRow(1);
  const width = Math.max(worksheet.columnCount, row.cellCount);
  const extras = [];
  for (let column = expectedCount + 1; column <= width; column += 1) {
    const text = cellText(row.getCell(column).value).trim();
    if (text) extras.push(text);
  }
  return extras;
}

// 数字格式按 ; 分段（忽略引号内）：第 4 段作用于文本，不含 @ 时会替换文本；前三段全空（;;;）会隐藏数值。
function formatMasksContent(numFmt) {
  const format = String(numFmt || '');
  if (!format.includes(';')) return false;
  const sections = [];
  let current = '';
  let quoted = false;
  for (const char of format) {
    if (char === '"') quoted = !quoted;
    if (char === ';' && !quoted) {
      sections.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  sections.push(current);
  if (sections.length >= 3 && sections.slice(0, 3).every((section) => !section.trim())) return true;
  return sections.length >= 4 && !sections[3].includes('@');
}

// 输出模板的列隐藏与数字格式会原样带进导出：金额等数据仍为原值，但人工核对时可能看不到或看错。
//   只提示（warn），由用户确认是否有意为之。
function presentationWarnings(list, worksheet, headers, { label = '', rowNumbers = [] } = {}) {
  const hidden = [];
  const masked = [];
  headers.forEach((header, index) => {
    const column = worksheet.getColumn(index + 1);
    const name = header || cellText(worksheet.getRow(1).getCell(index + 1).value) || `第 ${index + 1} 列`;
    if (column.hidden) hidden.push(name);
    const formats = [column.numFmt, ...rowNumbers.map((rowNumber) => worksheet.getRow(rowNumber).getCell(index + 1).numFmt)];
    if (formats.some(formatMasksContent)) masked.push(name);
  });
  const where = label ? `「${label}」` : '';
  if (hidden.length) list.add('隐藏列', 'warn', `${where}${listText(hidden, 5)} 在导出中隐藏`);
  if (masked.length) list.add('数字格式', 'warn', `${where}${listText(masked, 5)} 的数字格式会遮盖或替换显示内容`);
}

const prefundContract = {
  engine: 'exceljs',
  check(workbook, list, context) {
    if (!sheetKindCheck(list, workbook, context.rawSheetNames)) return;
    try {
      validateTemplateWorkbook(workbook);
    } catch (error) {
      if (error && error.code === 'pre-fund-export-template-sheet-structure') {
        list.add('Sheet 结构', 'fail', `应为「${TEMPLATE_SHEETS.map((sheet) => sheet.name).join('、')}」，实际为「${(error.actualSheetNames || []).join('、') || '无'}」`);
      } else {
        list.add('表头', 'fail', errorText(error));
      }
      return;
    }
    list.add('Sheet 结构', 'pass', `${TEMPLATE_SHEETS.length} 个，名称与顺序一致`);
    list.add('表头', 'pass', `${TEMPLATE_SHEETS.length} 个 Sheet 的表头均一致`);
    // 导出复制每列的宽度、隐藏与列样式，数据行沿用列样式；筛选与打印区域按各 Sheet 的结果行数调整。
    printAreaChecks(list, context.printAreas, TEMPLATE_SHEETS.map((sheet) => sheet.name));
    for (const contract of TEMPLATE_SHEETS) {
      presentationWarnings(list, workbook.getWorksheet(contract.name), contract.headers, { label: contract.name });
    }
  }
};

const mailContract = {
  engine: 'exceljs',
  check(workbook, list) {
    let sheet;
    try {
      sheet = validateMailTemplateWorkbook(workbook);
    } catch (error) {
      list.add(error && error.code === 'duplicate-inbound-mail-template-sheet-count' ? 'Sheet 结构' : '表头', 'fail', errorText(error));
      return;
    }
    list.add('Sheet 结构', 'pass', '1 个');
    list.add('表头', 'pass', `前 ${MAIL_HEADERS.length} 列一致`);
    const extras = extraHeaders(sheet, MAIL_HEADERS.length);
    if (extras.length) list.add('多余表头', 'warn', `不会写入导出：${listText(extras)}`);
  }
};

const bankStatementContract = {
  engine: 'exceljs',
  check(workbook, list) {
    let sheet;
    try {
      sheet = validateBankTemplateWorkbook(workbook);
    } catch (error) {
      list.add(error && error.code === 'duplicate-inbound-bank-template-sheet-missing' ? 'Sheet 结构' : '表头', 'fail', errorText(error));
      return;
    }
    list.add('Sheet 结构', 'pass', `包含「${sheet.name}」`);
    list.add('表头', 'pass', `前 ${BANK_STATEMENT_FIELDS.length} 列一致`);
    const extras = extraHeaders(sheet, BANK_STATEMENT_FIELDS.length);
    if (extras.length) list.add('多余表头', 'warn', `不会写入导出：${listText(extras)}`);
  }
};

const positionContract = {
  engine: 'exceljs',
  check(workbook, list, context) {
    if (!sheetKindCheck(list, workbook, context.rawSheetNames)) return;
    let sheet;
    try {
      sheet = validateResultTemplateWorkbook(workbook);
    } catch (error) {
      list.add(error && error.code === 'position-template-sheet-missing' ? 'Sheet 结构' : '表头', 'fail', errorText(error));
      return;
    }
    // 整本模板会随结果写出：只允许内置模板已有的 Sheet。
    const allowed = new Set(context.builtinSheetNames || [BANK_SHEET_NAME]);
    const unexpected = workbook.worksheets.map((item) => item.name).filter((name) => !allowed.has(name));
    if (unexpected.length) list.add('Sheet 结构', 'fail', `多出 ${listText(unexpected)}，会被一并写入结果`);
    else list.add('Sheet 结构', 'pass', `包含「${BANK_SHEET_NAME}」`);
    // 结果回读要求列数与契约完全一致，多余表头会让导出的结果无法再导入。
    const extras = extraHeaders(sheet, POSITION_BANK_HEADERS.length);
    if (extras.length) list.add('表头', 'fail', `存在多余表头：${listText(extras)}；要求固定 ${POSITION_BANK_HEADERS.length} 列`);
    else list.add('表头', 'pass', `${POSITION_BANK_HEADERS.length} 列一致`);
    // 写出时只保留表头，第 2 行起的内容（如把旧结果当模板导入）会被清空，不进入结果。
    let dataRows = 0;
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber > 1 && row.values.some((value) => cellText(value).trim())) dataRows += 1;
    });
    if (dataRows) list.add('数据区', 'warn', `第 2 行起有 ${dataRows} 行内容，导出时清空，不会写入结果`);
    // 筛选与打印区域在写出时随结果行数调整（只支持一个打印区域）；Excel 表（Table）的范围无法安全调整，不接受。
    printAreaChecks(list, context.printAreas, [BANK_SHEET_NAME]);
    const tables = typeof sheet.getTables === 'function' ? sheet.getTables() : [];
    if (tables.length) {
      const names = tables.map((table) => (table.table && table.table.name) || table.name).filter(Boolean);
      list.add('Excel 表', 'fail', `含 ${tables.length} 个 Excel 表${names.length ? `（${listText(names)}）` : ''}，结果行数变化后范围无法调整，请在 Excel 中转换为普通区域后再导入`);
    }
    // 数据验证与条件格式按模板中的范围原样带入结果，不随结果行数调整（ExcelJS 读入后数据验证按单元格展开，只判断有无）。
    const parts = [
      Object.keys((sheet.dataValidations && sheet.dataValidations.model) || {}).length ? '数据验证' : '',
      (sheet.conditionalFormattings || []).length ? '条件格式' : ''
    ].filter(Boolean);
    if (parts.length) list.add('数据验证与条件格式', 'warn', `模板中的${parts.join('与')}按原范围带入结果，不随结果行数调整`);
    presentationWarnings(list, sheet, POSITION_BANK_HEADERS);
  }
};

const fundTypeContract = {
  engine: 'sheetjs',
  check(workbook, list, context) {
    const values = parseFundTypeEnumWorkbook(workbook);
    list.add('读取范围', 'pass', '第 1 个 Sheet 第 1 列，第 2 行起');
    if (!values.length) {
      list.add('枚举值', 'fail', '未读取到取值');
      return { enumValues: values };
    }
    list.add('枚举值', 'pass', `${values.length} 个`);
    const diff = diffValues(context.currentValues, values);
    // FundType 区分大小写，下游规则按原值匹配；新增值与已有值仅大小写或空格不同时多半是笔误。
    const normalized = new Map(context.currentValues.map((value) => [value.toLowerCase().replace(/\s+/g, ''), value]));
    const lookalikes = diff.added.filter((value) => normalized.has(value.toLowerCase().replace(/\s+/g, '')))
      .map((value) => `${value}（已有 ${normalized.get(value.toLowerCase().replace(/\s+/g, ''))}）`);
    if (lookalikes.length) list.add('相近取值', 'warn', `与已有取值仅大小写或空格不同：${listText(lookalikes, 5)}`);
    const blocked = diff.removed.filter((value) => context.references.fundTypeValues.has(value));
    if (blocked.length) list.add('场景引用', 'fail', `已被场景使用：${listText(blocked, 5)}`);
    else list.add('场景引用', 'pass', '不影响已有场景');
    return { enumValues: values, diff };
  }
};

// Pending 计算表只取第 1 个 Sheet 的列隐藏、第 1 行与第 2 行样式；用正式导出的 Writer 与校验器试写一次，
// 保证导出时的写出与样式校验能通过。
const vccPendingContract = {
  engine: 'exceljs',
  async check(workbook, list) {
    const sheet = workbook.worksheets[0];
    if (!sheet) {
      list.add('Sheet 结构', 'fail', '缺少工作表');
      return;
    }
    list.add('Sheet 结构', 'pass', `使用第 1 个 Sheet「${sheet.name}」`);
    const tooTall = [1, 2].filter((rowNumber) => Number(sheet.getRow(rowNumber).height) > MAX_EXCEL_ROW_HEIGHT);
    if (tooTall.length) {
      list.add('行高', 'fail', `第 ${tooTall.join('、')} 行超过 ${MAX_EXCEL_ROW_HEIGHT}`);
      return;
    }
    try {
      await probePendingTemplate({ pendingTemplateSheet: sheet });
      list.add('样式', 'pass', '表头行与数据行样式可正常写出');
    } catch (error) {
      if (isEnvironmentError(error)) list.environment('样式', error);
      else list.add('样式', 'fail', `无法按原样写出：${errorText(error)}`);
    }
    // 金额列 F/G/K 的数字格式由程序固定；列隐藏与其余列的第 2 行格式随模板写出。
    presentationWarnings(list, sheet, VCC_PENDING_HEADERS, { rowNumbers: [2] });
    list.add('生效范围', 'info', '表头文字、列宽、冻结、筛选、打印设置由程序固定，模板中的修改不会生效');
  }
};

const sameHeaders = (left = [], right = []) => left.length === right.length && left.every((header, index) => header === right[index]);

// 表头行以下有文本的行数（只数有值的单元格，不展开整张表）。
function rowsBelowHeader(sheet, headerRow) {
  const rows = new Set();
  for (const cell of sheetCells(sheet, ALL_CELLS)) {
    if (cell.r > headerRow - 1 && String(cell.value ?? '').trim()) rows.add(cell.r);
  }
  return rows.size;
}

// 用模块导入时的读取函数读模板文件的表头（写入检查 Worker 的临时目录，读完即删）。
async function readRuntimeHeaders(spec, bytes) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'template-input-headers-'));
  try {
    const filePath = path.join(directory, 'template.xlsx');
    await fs.promises.writeFile(filePath, bytes);
    return await spec.runtimeHeaders(filePath);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

// v3.2.22 B60：VCC 原表表头（去除首尾空白后，即导入交接收到的列名）含控制字符的列号（从 1 起）；其他输入原表返回空。
//   specOrResourceId：输入结构规格或模板 ID
const VCC_HEADER_CONTROL_CHARACTER_MESSAGE = '表头含换行、制表符等控制字符，请改为单行文本';
function vccHeaderControlColumns(specOrResourceId, headers) {
  const spec = typeof specOrResourceId === 'string' ? inputStructureOf(specOrResourceId) : specOrResourceId;
  if (!spec || spec.group !== 'vcc-sources' || !Array.isArray(headers)) return [];
  return headers.map((header, column) => (header && hasHandoffControlCharacter(header) ? column + 1 : 0)).filter(Boolean);
}

// 输入原表：模板中对应工作表的表头行即导入识别结构，启用后对应模块导入时只认这一结构。
//   必用列与被场景引用的列须保留且同名；同组的表结构不能相同（导入时无法区分）；与当前版本的列变化写入 diff，
//   由“取值变化”展示。单表原表读第 1 个工作表，检查项不带工作表名；多表原表逐表检查，检查项带工作表名。
function inputStructureContract(resourceId) {
  const spec = inputStructureOf(resourceId);
  const headerRow = TEMPLATE_RESOURCES.find((resource) => resource.id === resourceId).headerRow;
  const single = isSingleSheetStructure(spec);
  return {
    engine: 'sheetjs',
    async check(workbook, list, context) {
      const label = (base, sheet) => (single ? base : `${base} · ${sheet.name}`);
      let sheetNames;
      if (single) {
        // 单表：第 1 个工作表，或规格指定名称的工作表（如银行对账单的「渠道对账单」）。
        const named = spec.sheets[0].name;
        const sheetName = named === null ? workbook.SheetNames[0] : named;
        if (!sheetName) {
          list.add('Sheet 结构', 'fail', '文件中没有工作表');
          return {};
        }
        if (named !== null && !workbook.SheetNames.includes(named)) {
          list.add('Sheet 结构', 'fail', `缺少工作表「${named}」`);
          return {};
        }
        if (workbook.SheetNames.length > 1) {
          list.add('Sheet 结构', 'warn', named === null
            ? `共 ${workbook.SheetNames.length} 个工作表，只读取第 1 个「${sheetName}」`
            : `共 ${workbook.SheetNames.length} 个工作表，只读取「${sheetName}」`);
        } else {
          list.add('Sheet 结构', 'pass', `读取「${sheetName}」`);
        }
        sheetNames = [sheetName];
      } else {
        const missingSheets = spec.sheets.filter((sheet) => !workbook.SheetNames.includes(sheet.name));
        if (missingSheets.length) {
          list.add('Sheet 结构', 'fail', `缺少工作表 ${listText(missingSheets.map((sheet) => `「${sheet.name}」`), 5)}`);
          return {};
        }
        const extra = workbook.SheetNames.filter((name) => !spec.sheets.some((sheet) => sheet.name === name));
        list.add('Sheet 结构', extra.length ? 'warn' : 'pass', extra.length
          ? `其余 ${extra.length} 个工作表不读取：${listText(extra, 3)}`
          : `${spec.sheets.length} 个工作表`);
        sheetNames = spec.sheets.map((sheet) => sheet.name);
      }

      const headersBySheet = sheetNames.map((name) => sheetHeaders(workbook, name, headerRow));
      spec.sheets.forEach((sheet, index) => {
        const headers = headersBySheet[index];
        if (!headers.length) {
          list.add(label('表头', sheet), 'fail', `第 ${headerRow} 行没有表头`);
          return;
        }
        const blankColumns = spec.allowBlank ? [] : headers.map((header, column) => (header ? 0 : column + 1)).filter(Boolean);
        const duplicates = [...new Set(headers.filter((header, column) => header && headers.indexOf(header) !== column))];
        // v3.2.22 B60：VCC 导入交接不接受含控制字符（换行、制表符等）的表头，导入新版本时按同一规则拒绝，避免启用后导入必然失败。
        //   只在导入新版本时检查：已存版本的兼容复核（升级后选文件时逐张核对 VCC 来源）不因此判为不可用，否则一张旧模板会让
        //   其他来源也无法导入；这类旧版本另在「启用」时拦下（service.js setCurrentVersion）
        const controlColumns = context.importingNewVersion ? vccHeaderControlColumns(spec, headers) : [];
        if (blankColumns.length) list.add(label('表头', sheet), 'fail', `第 ${listText(blankColumns.map(String), 5)} 列表头为空`);
        else if (duplicates.length) list.add(label('表头', sheet), 'fail', `列名重复：${listText(duplicates, 5)}`);
        else if (controlColumns.length) {
          list.add(label('表头', sheet), 'fail', `第 ${listText(controlColumns.map(String), 5)} 列${VCC_HEADER_CONTROL_CHARACTER_MESSAGE}`);
        }
        else list.add(label('表头', sheet), 'pass', `${headers.length} 列`);
      });

      // 快照按 SheetJS 口径解析；导入时用模块自己的读取函数。两者读出的列名必须一致，否则启用后仍无法识别。
      if (typeof spec.runtimeHeaders === 'function' && context.bytes) {
        let runtime;
        try {
          runtime = await readRuntimeHeaders(spec, context.bytes);
        } catch (error) {
          if (isEnvironmentError(error)) list.environment('表头读取', error);
          else list.add('表头读取', 'fail', `导入时无法读取表头：${errorText(error)}`);
          return {};
        }
        const differences = [];
        spec.sheets.forEach((sheet, index) => {
          const headers = headersBySheet[index];
          const read = Array.isArray(runtime[index]) ? runtime[index] : [];
          const prefix = single ? '' : `「${sheet.name}」`;
          for (let column = 0; column < Math.max(headers.length, read.length); column += 1) {
            if (headers[column] === read[column]) continue;
            const want = column < headers.length ? `「${headers[column]}」` : '（模板中没有）';
            const got = column < read.length ? `「${read[column]}」` : '（没有）';
            differences.push(`${prefix}第 ${column + 1} 列${want}导入时读作${got}`);
          }
        });
        if (differences.length) {
          list.add('表头读取', 'fail', `${listText(differences, 3)}：表头含富文本、数字、布尔、首尾空格或多余空单元格，请改为普通文本后导入`);
          return {};
        }
      }

      spec.sheets.forEach((sheet, index) => {
        const headers = headersBySheet[index];
        const required = sheet.required();
        const missing = required.filter((header) => !headers.includes(header));
        if (missing.length) list.add(label('必用列', sheet), 'fail', `缺少 ${listText(missing, 10)}（程序按列名读取，区分大小写）`);
        else if (required.length) list.add(label('必用列', sheet), 'pass', `${required.length} 个均存在`);
        const referenced = sheet.referenceKey && context.references[sheet.referenceKey]
          ? [...context.references[sheet.referenceKey]]
          : [];
        // 按内置列存储的表：场景按入库后的列名引用（按位置改名的列仍是内置名，keepExtra 时新增列也可引用）。
        const available = spec.storage === 'canonical'
          ? storedHeaderNames(sheet.builtinHeaders(), canonicalHeaderMapping(sheet.builtinHeaders(), headers), { keepExtra: spec.keepExtra === true })
          : headers;
        // 只拦截当前版本中可用、新版本中不可用的被引用列（与切换版本时 removedReferencedValues 同口径）：
        //   场景引用了当前版本本来就没有的列（如预置 C3 场景的 Amount、MerchantId）时不因此拦下新版本。
        //   当前取值取不到时 currentValues 为全部被引用值（见 service.prepareImport），按逐项核对处理。
        const current = new Set(context.currentValues);
        const unreferenced = referenced.filter((header) => current.has(single ? header : structureLabel(sheet.name, header))
          && !available.includes(header));
        if (unreferenced.length) list.add(label('场景引用', sheet), 'fail', `已被场景使用：${listText(unreferenced, 5)}`);
        else if (sheet.referenceKey) list.add(label('场景引用', sheet), 'pass', '不影响已有场景');
      });

      // 按内置列存储的模块：展示当前版本对应回内置列的结果（改名按位置对应、导入后为空、不导入）。
      if (spec.storage === 'canonical') {
        spec.sheets.forEach((sheet, index) => {
          const lines = describeCanonicalMapping(canonicalHeaderMapping(sheet.builtinHeaders(), headersBySheet[index]));
          if (lines.length) list.add(label('列对应', sheet), 'warn', `入库与导出仍按内置列：${lines.join('；')}`);
        });
      }
      // 🔴 C3「自取值」保留值不能作为网关字段（见 gateway-recon-headers-loader.js），下拉取值中已剔除。
      if (spec.values === 'stored' && headersBySheet[0].includes(CUSTOM_VALUE_SENTINEL)) {
        list.add('保留值', 'warn', `已忽略 ${CUSTOM_VALUE_SENTINEL}`);
      }
      if (single) {
        const peers = [...context.peerStructures, ...(typeof spec.fixedPeers === 'function' ? spec.fixedPeers() : [])];
        const conflict = peers.find((peer) => sameHeaders(peer.headers, headersBySheet[0]));
        if (conflict) list.add('识别冲突', 'fail', `与「${conflict.name}」当前结构相同，导入时无法区分`);
      }
      spec.sheets.forEach((sheet, index) => {
        const dataRows = rowsBelowHeader(workbook.Sheets[sheetNames[index]], headerRow);
        if (dataRows) list.add(label('数据行', sheet), 'warn', `表头以下有 ${dataRows} 行内容：只使用表头，但版本文件会保留这些内容，建议删除后再导入`);
      });

      const values = inputStructureValuesFromHeaders(spec, headersBySheet);
      const current = context.currentValues;
      const diff = diffValues(current, values);
      if (current.length && !sameHeaders(current, values)) {
        const parts = [];
        if (diff.added.length) parts.push(`增加 ${listText(diff.added, 5)}`);
        if (diff.removed.length) parts.push(`删除 ${listText(diff.removed, 5)}`);
        if (!parts.length) parts.push('列顺序调整');
        list.add('结构变化', 'warn', `启用后导入只认新结构：${parts.join('；')}`);
      }
      return { diff };
    }
  };
}

const CONTRACTS = Object.freeze({
  'prefund-unbalanced': prefundContract,
  'dup-recall-mail': mailContract,
  'bank-statement': bankStatementContract,
  'position-bank': positionContract,
  'fund-type-enum': fundTypeContract,
  'vcc-pending-calc': vccPendingContract,
  ...Object.fromEntries(Object.keys(INPUT_STRUCTURES).map((resourceId) => [resourceId, inputStructureContract(resourceId)]))
});

function diffValues(before = [], after = []) {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return {
    added: after.filter((value) => !beforeSet.has(value)),
    removed: before.filter((value) => !afterSet.has(value))
  };
}

// 场景配置中仍被引用的 FundType 取值（任意 {field:'FundType', value}）、C3 网关字段与 C4 单据模式的主 / 从边账单字段。
function collectScenarioReferences(scenarios = []) {
  const fundTypeValues = new Set();
  const gatewayFields = new Set();
  const reconIdFixMainFields = new Set();
  const reconIdFixOppFields = new Set();
  const bankFields = new Set();
  const addGateway = (value) => {
    const text = String(value ?? '').trim();
    if (text && text !== CUSTOM_VALUE_SENTINEL) gatewayFields.add(text);
  };
  const walk = (node) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (node.field === 'FundType' && typeof node.value === 'string' && node.value.trim()) fundTypeValues.add(node.value.trim());
    Object.values(node).forEach(walk);
  };
  for (const scenario of scenarios) {
    const config = scenario && scenario.config;
    if (!config || typeof config !== 'object') continue;
    walk(config);
    if (scenario.category === 'recon-id-fix') {
      collectReconIdFixFields(config, reconIdFixMainFields, reconIdFixOppFields);
      continue;
    }
    collectBankFields(scenario.category, config, bankFields);
    if (scenario.category !== 'gateway-recon-join') continue;
    (Array.isArray(config.reconFields) ? config.reconFields : []).forEach((item) => addGateway(item && item.gwField));
    (Array.isArray(config.conditions) ? config.conditions : [])
      .filter((item) => item && item.side === '网关')
      .forEach((item) => addGateway(item.field));
    addGateway(config.assign && config.assign.gwField);
  }
  return { fundTypeValues, gatewayFields, reconIdFixMainFields, reconIdFixOppFields, bankFields };
}

// 场景引用的银行对账单字段（内置 46 列名）：C1 / C2 / 内置固定场景按 field、searchFields、leftField、rightField、
//   requireBankZeroField 读银行行；C3 只取银行侧（bankField、银行侧条件）。字段缺失时引擎静默按空值处理，被引用的列视同必用列。
//   v3.2.28：退款回填「根据特征值匹配」的特征值按 featureValues[].sourceField 读银行行（场景 config 里只有这一处用该键）。
const BANK_FIELD_KEYS = new Set(['field', 'searchFields', 'leftField', 'rightField', 'requireBankZeroField', 'sourceField']);
function collectBankFields(category, config, target) {
  const add = (value) => {
    let text;
    // v3.2.28：库被手改成含非函数 toString 的对象时转换会抛错，忽略该值（引擎同样不认），不让一条坏配置中止所有模板的导入预检
    try { text = String(value ?? '').trim(); } catch (_error) { return; }
    if (BANK_STATEMENT_FIELDS.includes(text)) target.add(text);
  };
  if (category === 'gateway-recon-join') {
    (Array.isArray(config.reconFields) ? config.reconFields : []).forEach((item) => add(item && item.bankField));
    (Array.isArray(config.conditions) ? config.conditions : [])
      .filter((item) => item && item.side === '银行')
      .forEach((item) => add(item.field));
    add(config.assign && config.assign.bankField);
    return;
  }
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (BANK_FIELD_KEYS.has(key)) (Array.isArray(value) ? value : [value]).forEach(add);
      else walk(value);
    }
  };
  walk(config);
}

// C4 单据模式场景引用的账单字段：条件字段按主 / 从边，字段对的 leftField 读主边（业务部门账单）、rightField 读从边
//   （对手部门账单），旧版 reconFields 同口径。字段缺失时引擎静默按空值处理，所以被引用的列视同必用列。
function collectReconIdFixFields(config, mainFields, oppFields) {
  const add = (target, value) => {
    const text = String(value ?? '').trim();
    if (text) target.add(text);
  };
  for (const billType of Array.isArray(config.billTypes) ? config.billTypes : []) {
    const target = billType && billType.side === 'opp' ? oppFields : mainFields;
    for (const condition of Array.isArray(billType && billType.conditions) ? billType.conditions : []) add(target, condition && condition.field);
  }
  const pairs = [
    ...(Array.isArray(config.reconGroups) ? config.reconGroups : [])
      .flatMap((group) => (Array.isArray(group && group.fieldPairs) ? group.fieldPairs : [])),
    ...(Array.isArray(config.reconFields) ? config.reconFields : [])
  ];
  for (const pair of pairs) {
    add(mainFields, pair && pair.leftField);
    add(oppFields, pair && pair.rightField);
  }
}

function hasContract(resourceId) {
  return Object.hasOwn(CONTRACTS, resourceId);
}

// 契约检查：不含文件格式、大小与重复版本等导入专属检查，用于导入预检与已存版本的兼容复核。
//   context: { builtinSheetNames, currentValues, peerStructures, references }
async function inspectContract(resourceId, bytes, context = {}) {
  const contract = CONTRACTS[resourceId];
  if (!contract) throw new Error(`模板「${resourceId}」没有导入契约`);
  const list = createCheckList();
  const fullContext = {
    builtinSheetNames: context.builtinSheetNames,
    currentValues: context.currentValues || [],
    peerStructures: context.peerStructures || [],
    importingNewVersion: context.importingNewVersion === true,
    references: {
      fundTypeValues: new Set(),
      gatewayFields: new Set(),
      reconIdFixMainFields: new Set(),
      reconIdFixOppFields: new Set(),
      bankFields: new Set(),
      ...(context.references || {})
    },
    printAreas: new Map(),
    bytes
  };
  const failed = () => ({ checks: list.checks, ok: false, message: `${list.checks[0].label}：${list.checks[0].detail}`, diff: { added: [], removed: [] } });
  // ExcelJS 读入会逐格展开数据验证与合并单元格：先扫描原始 XML，超出上限时不再读入。扫描失败同样不读入（无法确认安全）。
  if (contract.engine === 'exceljs') {
    let scan;
    try {
      scan = await scanWorkbookXml(bytes);
    } catch (error) {
      list.add('读取文件', 'fail', `文件无法读取：${errorText(error)}`);
      return failed();
    }
    if (scan.expandedCells > MAX_EXPANDED_CELLS) {
      list.add('表格范围', 'fail', `数据验证或合并单元格覆盖约 ${scan.expandedCells} 个单元格，超过 ${MAX_EXPANDED_CELLS} 个的上限，请缩小到实际使用的区域后再导入`);
      return failed();
    }
    fullContext.printAreas = scan.printAreas;
    fullContext.rawSheetNames = scan.sheetNames;
  }
  let workbook;
  try {
    workbook = contract.engine === 'sheetjs'
      ? XLSX.read(bytes, { type: 'buffer', cellFormula: false, cellHTML: false, cellText: false })
      : await loadExcelWorkbook(bytes);
  } catch (error) {
    list.add('读取文件', 'fail', `文件无法读取：${errorText(error)}`);
    return { checks: list.checks, ok: false, message: list.checks[0].detail, diff: { added: [], removed: [] } };
  }
  let extra = {};
  try {
    extra = (await contract.check(workbook, list, fullContext)) || {};
  } catch (error) {
    if (isEnvironmentError(error)) list.environment('读取文件', error);
    else list.add('读取文件', 'fail', `文件无法解析：${errorText(error)}`);
  }
  const failure = list.checks.find((check) => check.status === 'fail');
  return {
    checks: list.checks,
    ok: !failure,
    transient: list.transient,
    message: failure ? `${failure.label}：${failure.detail}` : '',
    diff: extra.diff || { added: [], removed: [] },
    enumValues: extra.enumValues
  };
}

function usageChecks(resource, compatible) {
  return resource.bindings.map((binding) => {
    const label = MODULE_NAMES.get(binding.moduleId) || binding.moduleId;
    if (binding.read === 'none') return { group: 'usage', label, status: 'info', detail: `${binding.use} · 不受影响` };
    return { group: 'usage', label, status: compatible ? 'pass' : 'fail', detail: `${binding.use} · ${compatible ? '兼容' : '不兼容'}` };
  });
}

function verdictOf(checks) {
  if (checks.some((check) => check.status === 'fail')) return 'fail';
  if (checks.some((check) => check.status === 'warn')) return 'warn';
  return 'pass';
}

module.exports = {
  MAX_IMPORT_BYTES,
  VCC_HEADER_CONTROL_CHARACTER_MESSAGE,
  collectScenarioReferences,
  diffValues,
  hasContract,
  inspectContract,
  usageChecks,
  vccHeaderControlColumns,
  verdictOf
};
