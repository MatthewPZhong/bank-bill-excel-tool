'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const ExcelJS = require('exceljs');
const sax = require('sax');
const {
  openZipWithEntries,
  readEntryAsString
} = require('../backend/xlsx/zip-reader');
const {
  OFFICE_RELATIONSHIP_NAMESPACES,
  PACKAGE_RELATIONSHIP_NAMESPACES,
  SPREADSHEETML_NAMESPACES,
  namespaceAllowed,
  saxAttributeValue
} = require('../backend/xlsx/ooxml-namespaces');
const {
  normalizeCell: normalizeOutputHeaderCell
} = require('../backend/xlsx/model');
const {
  openToolboxXlsxPass
} = require('../backend/toolbox-format/xlsx-pass');
const {
  ToolboxExcelTextError,
  assertExcelCellTextLength,
  encodeExcelStXstring
} = require('../backend/xlsx/excel-text');
const { EMPTY_CELL_BODY, cellBodyXml, renderRowXml } = require('../backend/xlsx/row-xml-renderer');
const { WATERMARK_AUTHOR } = require('./workbook-watermark');
const { closeZip } = require('../backend/xlsx/zip-lifecycle');
const { installBoundedWorkbookStreams } = require('./bounded-workbook-streams');
const { createSegmentedWorkbookWriter } = require('./segmented-workbook-streams');
const { toolboxReaderOptions, checkExecutionMemory } = require('./background-execution/execution-memory-options');

const MAX_DATA_ROWS_PER_SHEET = 1048575;
const DEFAULT_STYLE_BUDGETS = Object.freeze({
  cellXfs: 50000,
  fonts: 480,
  fills: 240,
  borders: 10000,
  customNumFmts: 180
});
const WARNING_SAMPLE_LIMIT = 20;
const PACKAGE_CONTENT_TYPES_NAMESPACES = Object.freeze(new Set([
  'http://schemas.openxmlformats.org/package/2006/content-types',
  'http://purl.oclc.org/ooxml/package/content-types'
]));
const PACKAGE_RELATIONSHIPS_ENTRY_NAME = '_rels/.rels';
const PACKAGE_RELATIONSHIPS_CONTENT_TYPE =
  'application/vnd.openxmlformats-package.relationships+xml';
const OFFICE_DOCUMENT_RELATIONSHIP_TYPES = Object.freeze(new Set(
  [...OFFICE_RELATIONSHIP_NAMESPACES]
    .map((namespace) => `${namespace}/officeDocument`)
));
const GENERATED_WORKBOOK_CONTENT_TYPES = Object.freeze({
  workbook: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
  styles: 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml',
  worksheet: 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'
});
const EXCELJS_ZERO_HEIGHT_PATCH = Symbol.for(
  'bank-bill-excel-tool.toolbox.exceljs-zero-height'
);

class ToolboxOutputValidationError extends Error {
  constructor(message, detailLines = []) {
    super(message);
    this.name = 'ToolboxOutputValidationError';
    this.detailLines = Array.isArray(detailLines) ? detailLines.slice() : [];
  }
}

function installExcelJsZeroHeightSupport() {
  // ExcelJS 4.4 的 streaming writer 没有透传 sheetFormatPr.zeroHeight。
  // 只在本工具确实需要输出 BIFF8 默认隐藏行时补这一条属性；普通工作簿继续走原实现。
  // package-lock 锁定了该内部入口，若后续升级 ExcelJS 改掉私有契约，应明确失败并由测试暴露。
  let WorksheetWriter;
  let XmlStream;
  try {
    // eslint-disable-next-line global-require
    WorksheetWriter = require('exceljs/lib/stream/xlsx/worksheet-writer');
    // eslint-disable-next-line global-require
    XmlStream = require('exceljs/lib/utils/xml-stream');
  } catch (cause) {
    const error = new ToolboxOutputValidationError(
      '当前 Excel 写入组件无法保留默认隐藏行，请升级后重试'
    );
    error.cause = cause;
    throw error;
  }
  const prototype = WorksheetWriter && WorksheetWriter.prototype;
  if (!prototype || typeof prototype._writeSheetFormatProperties !== 'function') {
    throw new ToolboxOutputValidationError(
      '当前 Excel 写入组件无法保留默认隐藏行，请升级后重试'
    );
  }
  if (prototype[EXCELJS_ZERO_HEIGHT_PATCH]) return;

  const original = prototype._writeSheetFormatProperties;
  Object.defineProperty(prototype, EXCELJS_ZERO_HEIGHT_PATCH, {
    value: true,
    configurable: false,
    enumerable: false,
    writable: false
  });
  prototype._writeSheetFormatProperties = function writeToolboxSheetFormat(
    xmlBuffer,
    properties
  ) {
    if (!properties || properties.zeroHeight !== true) {
      return original.call(this, xmlBuffer, properties);
    }
    const model = {
      defaultRowHeight: properties.defaultRowHeight,
      dyDescent: properties.dyDescent,
      outlineLevelCol: properties.outlineLevelCol,
      outlineLevelRow: properties.outlineLevelRow
    };
    if (properties.defaultColWidth) model.defaultColWidth = properties.defaultColWidth;

    const attributes = {
      defaultRowHeight: model.defaultRowHeight,
      outlineLevelRow: model.outlineLevelRow,
      outlineLevelCol: model.outlineLevelCol,
      'x14ac:dyDescent': model.dyDescent,
      zeroHeight: '1'
    };
    if (model.defaultColWidth) attributes.defaultColWidth = model.defaultColWidth;
    if (!model.defaultRowHeight || model.defaultRowHeight !== 15) {
      attributes.customHeight = '1';
    }
    const xmlStream = new XmlStream();
    xmlStream.leafNode('sheetFormatPr', attributes);
    xmlBuffer.addText(xmlStream.xml);
    return undefined;
  };
}

function columnName(columnIndex) {
  let value = Number.isInteger(columnIndex) && columnIndex >= 0 ? columnIndex + 1 : 1;
  let result = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    value = Math.floor((value - 1) / 26);
  }
  return result;
}

function sourceCellRef(context = {}) {
  if (context.cellRef) return String(context.cellRef);
  const rowIndex = Number.isInteger(context.rowIndex) ? context.rowIndex : null;
  const columnIndex = Number.isInteger(context.columnIndex) ? context.columnIndex : null;
  return rowIndex && columnIndex !== null
    ? `${columnName(columnIndex)}${rowIndex}`
    : '（未知）';
}

function prepareExcelTextValue(value, context = {}) {
  try {
    const text = assertExcelCellTextLength(value);
    return encodeExcelStXstring(text);
  } catch (error) {
    if (!(error instanceof ToolboxExcelTextError)) throw error;
    throw new ToolboxOutputValidationError(
      '工具箱输出文本超出 Excel 可保真范围',
      [
        error.message,
        `来源：${context.sourceFile || '（未知）'}`,
        `Sheet：${context.sourceSheet || '（未知）'}`,
        `单元格：${sourceCellRef(context)}`
      ]
    );
  }
}

function prepareOutputValue(value, context = {}) {
  if (typeof value === 'string') return prepareExcelTextValue(value, context);
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new ToolboxOutputValidationError(
      '工具箱输出包含非有限数值',
      [
        `值：${String(value)}`,
        `来源：${context.sourceFile || '（未知）'}`,
        `Sheet：${context.sourceSheet || '（未知）'}`,
        `单元格：${sourceCellRef(context)}`
      ]
    );
  }
  return value;
}

function sanitizeSheetName(name) {
  return String(name || 'COMMON').replace(/[\/\\*?\[\]:]/g, '-').slice(0, 31) || 'COMMON';
}

function createToolboxWarningCollector(limit = WARNING_SAMPLE_LIMIT) {
  let warningCount = 0;
  const warningSamples = [];
  return {
    add(warning) {
      warningCount += 1;
      if (warningSamples.length < limit) {
        warningSamples.push({ ...(warning || {}) });
      }
    },
    summary() {
      return {
        warningCount,
        warningSamples: warningSamples.map((item) => ({ ...item }))
      };
    }
  };
}

function getRegistry(sourceRegistryResolver, sourceRegistryId) {
  if (!sourceRegistryResolver || !sourceRegistryId) return null;
  if (typeof sourceRegistryResolver === 'function') {
    return sourceRegistryResolver(sourceRegistryId) || null;
  }
  if (typeof sourceRegistryResolver.get === 'function') {
    return sourceRegistryResolver.get(sourceRegistryId) || null;
  }
  return sourceRegistryResolver[sourceRegistryId] || null;
}

function resolveSourceStyle(styleRef, sourceRegistryResolver) {
  if (!styleRef || typeof styleRef !== 'object') return Object.freeze({});
  const registry = getRegistry(sourceRegistryResolver, styleRef.sourceRegistryId);
  if (!registry || typeof registry.get !== 'function') {
    throw new ToolboxOutputValidationError(
      '工具箱输出无法解析来源样式',
      [`来源样式注册表：${styleRef.sourceRegistryId || '（空）'}`, `样式引用：${styleRef.styleRef}`]
    );
  }
  const style = registry.get(styleRef.styleRef);
  if (!style) {
    throw new ToolboxOutputValidationError(
      '工具箱输出引用了不存在的来源样式',
      [`来源样式注册表：${styleRef.sourceRegistryId}`, `样式引用：${styleRef.styleRef}`]
    );
  }
  return style;
}

// 逐单元格调用 require 的模块解析开销不可忽略；首次加载成功后复用，失败时下次照常重试。
// require 处保持按名解构，架构检查据此识别对 projectOutputCell 的约定依赖。
let cachedProjectOutputCell = null;
function loadProjectOutputCell() {
  if (!cachedProjectOutputCell) {
    // eslint-disable-next-line global-require
    const { projectOutputCell } = require('../backend/xlsx/model');
    cachedProjectOutputCell = projectOutputCell;
  }
  return cachedProjectOutputCell;
}

function defaultProjectCell(cell, warningCollector = null) {
  if (!cell || cell.isExplicitCell === false) return { value: null };
  if (Object.prototype.hasOwnProperty.call(cell, 'outputValue')) {
    return {
      value: cell.outputValue,
      ...(cell.outputNumFmt ? { numFmtOverride: cell.outputNumFmt } : {})
    };
  }

  const semantic = cell.decodedSemanticValue;
  if (semantic && typeof semantic === 'object') {
    switch (semantic.kind) {
      case 'blank':
        return { value: null };
      case 'text':
        return { value: String(semantic.value == null ? '' : semantic.value) };
      case 'boolean':
        return { value: !!semantic.value };
      case 'error':
        return { value: { error: String(semantic.code || semantic.value || '#VALUE!') } };
      case 'number': {
        const lexical = String(semantic.lexical == null ? '' : semantic.lexical);
        const numeric = Number(lexical);
        if (Number.isFinite(numeric) && lexical !== '') return { value: numeric };
        return { value: lexical, numFmtOverride: '@' };
      }
      case 'iso-date':
        if (warningCollector) {
          warningCollector.add({
            code: 'toolbox-date-text-fallback',
            sourceFileName: cell.sourceFile ? path.basename(cell.sourceFile) : '',
            sourceSheet: cell.sourceSheet || '',
            cellRef: cell.cellRef || '',
            message: '日期超出安全转换范围，已按文本保留'
          });
        }
        return { value: String(semantic.lexical || ''), numFmtOverride: '@' };
      default:
        break;
    }
  }

  try {
    // 正式统一模型负责十进制、日期系统和长 ID 输出决策。
    const projectOutputCell = loadProjectOutputCell();
    if (typeof projectOutputCell === 'function') return projectOutputCell(cell, warningCollector);
  } catch (_error) {
    // 增量接线时保留下方兼容投影。
  }

  const type = String(cell.cellType || '');
  if (type === 'b' || type === 'boolean') return { value: cell.decodedSemanticValue === true };
  if (type === 'e' || type === 'error') {
    return { value: { error: String(cell.decodedSemanticValue || cell.rawLexicalValue || '#VALUE!') } };
  }
  if (type === 'blank') return { value: null };
  return {
    value: cell.decodedSemanticValue == null
      ? (cell.rawLexicalValue == null ? '' : cell.rawLexicalValue)
      : cell.decodedSemanticValue
  };
}

function stripNullish(value) {
  if (Array.isArray(value)) return value.map(stripNullish);
  if (!value || typeof value !== 'object') return value;
  const output = {};
  for (const [key, child] of Object.entries(value)) {
    if (child === null || child === undefined) continue;
    output[key] = stripNullish(child);
  }
  return output;
}

function applyExcelJsStyle(target, style) {
  if (!target || !style || typeof style !== 'object') return;
  if (style.numFmt) target.numFmt = style.numFmt;
  if (style.font && Object.keys(style.font).length > 0) target.font = stripNullish(style.font);
  if (style.fill && Object.keys(style.fill).length > 0) target.fill = stripNullish(style.fill);
  if (style.border && Object.keys(style.border).length > 0) target.border = stripNullish(style.border);
  if (style.alignment && Object.keys(style.alignment).length > 0) {
    target.alignment = stripNullish(style.alignment);
  }
}

const EMPTY_ROW_STYLE = Object.freeze({});
// 直接写行时「没有行样式」的登记项：ExcelJS 给空样式的编号恒为 0。
const NO_ROW_STYLE = Object.freeze({ style: EMPTY_ROW_STYLE, styleId: 0 });

function applyRowMetadata(targetRow, sourceRow) {
  if (!targetRow || !sourceRow) return;
  if (Number.isFinite(Number(sourceRow.height)) && Number(sourceRow.height) > 0) {
    targetRow.height = Number(sourceRow.height);
  }
  if (sourceRow.hidden === true) targetRow.hidden = true;
  if (Number.isInteger(Number(sourceRow.outlineLevel)) && Number(sourceRow.outlineLevel) > 0) {
    targetRow.outlineLevel = Number(sourceRow.outlineLevel);
  }
}

function rowCharLimitError(rowCharLimit, cell) {
  return Object.assign(new ToolboxOutputValidationError(
    '单行内容超过工具箱的写出上限，无法生成输出',
    [
      `单行文本上限：${rowCharLimit} 字符`,
      `来源：${cell.sourceFile || '（未知）'}`,
      `Sheet：${cell.sourceSheet || '（未知）'}`,
      `单元格：${sourceCellRef(cell)}`
    ]
  ), { code: 'TOOLBOX_OUTPUT_ROW_LIMIT' });
}

/**
 * 一行来源数据的输出内容：取值、长度检查与各格的文字，与行号、样式编号、写进哪个文件都无关。
 * 交给写出器的 rowProjector 后，数据行由它直接生成文字，不再逐格建 ExcelJS 对象；多个写出器共用同一个时，
 * 同一行连续写进几个文件只算一次（按行对象认，行对象交出后不得再改）。
 * supported 为 false（列号不是严格递增、或取值类型不支持）的行由写出器改走 ExcelJS。
 */
function createRowProjector({ projectCell = defaultProjectCell, maxRowChars = OUTPUT_BACKPRESSURE_MAX_ROW_CHARS } = {}) {
  let lastRow = null;
  let lastProjection = null;
  return {
    project(sourceRow) {
      if (sourceRow && sourceRow === lastRow) return lastProjection;
      const sourceCells = sourceRow && Array.isArray(sourceRow.cells) ? sourceRow.cells : [];
      const projection = {
        supported: true, cells: [], columns: [], bodies: [], numFmtOverrides: [], hasValues: false, height: 0, hidden: false, outlineLevel: 0
      };
      const { cells, columns, bodies, numFmtOverrides } = projection;
      let rowChars = 0;
      let previousColumn = 0;
      for (let index = 0; index < sourceCells.length; index += 1) {
        const cell = sourceCells[index];
        if (!cell) continue;
        const column = (Number.isInteger(cell.columnIndex) ? cell.columnIndex : index) + 1;
        const projected = projectCell(cell, null);
        const value = prepareOutputValue(projected ? projected.value : null, cell);
        if (typeof value === 'string') {
          rowChars += value.length;
          if (rowChars > maxRowChars) throw rowCharLimitError(maxRowChars, cell);
        }
        const body = cellBodyXml(value);
        if (body === null || column <= previousColumn) projection.supported = false;
        else if (body !== EMPTY_CELL_BODY) projection.hasValues = true;
        previousColumn = column;
        cells.push(cell);
        columns.push(column);
        bodies.push(body);
        numFmtOverrides.push(projected ? projected.numFmtOverride : undefined);
      }
      applyRowMetadata(projection, sourceRow);
      lastRow = sourceRow;
      lastProjection = projection;
      return projection;
    }
  };
}

function sheetPropertiesFromLayout(layoutBaseline) {
  const meta = layoutBaseline || {};
  const properties = {};
  if (Number.isFinite(Number(meta.defaultColWidth)) && Number(meta.defaultColWidth) > 0) {
    properties.defaultColWidth = Number(meta.defaultColWidth);
  }
  const hasDefaultRowHeight = meta.defaultRowHeight !== null
    && meta.defaultRowHeight !== undefined
    && meta.defaultRowHeight !== ''
    && Number.isFinite(Number(meta.defaultRowHeight));
  if (meta.defaultRowHidden === true) {
    const sourceHeight = hasDefaultRowHeight ? Number(meta.defaultRowHeight) : null;
    const defaultRowHeight = sourceHeight !== null && sourceHeight > 0 ? sourceHeight : 15;
    properties.defaultRowHeight = meta.customHeight === true && defaultRowHeight === 15
      ? '15'
      : defaultRowHeight;
    properties.zeroHeight = true;
  } else if (hasDefaultRowHeight && Number(meta.defaultRowHeight) > 0) {
    const defaultRowHeight = Number(meta.defaultRowHeight);
    // ExcelJS 以严格数字 15 判断是否输出 customHeight。来源显式 customHeight=1 且高度恰好
    // 为 15 时传等价字符串，既保持数值又让 OOXML 保留 customHeight 语义。
    properties.defaultRowHeight = meta.customHeight === true && defaultRowHeight === 15
      ? '15'
      : defaultRowHeight;
  }
  return properties;
}

function applySheetLayout(worksheet, layoutBaseline, sourceRegistryResolver) {
  const meta = layoutBaseline || {};

  const ranges = Array.isArray(meta.columnRanges)
    ? meta.columnRanges
    : (Array.isArray(meta.columns) ? meta.columns : []);
  for (const range of ranges) {
    const usesZeroBasedIndexes = Number.isInteger(range && range.minColumnIndex);
    const min = usesZeroBasedIndexes
      ? Math.max(1, Number(range.minColumnIndex) + 1)
      : Math.max(1, Number(range && range.min) || 1);
    const rawMax = usesZeroBasedIndexes
      ? Number(range.maxColumnIndex) + 1
      : (Number(range && range.max) || min);
    const max = Math.min(16384, Math.max(min, rawMax));
    const sourceStyle = range && range.effectiveStyleRef
      ? resolveSourceStyle(range.effectiveStyleRef, sourceRegistryResolver)
      : null;
    for (let columnNumber = min; columnNumber <= max; columnNumber += 1) {
      const column = worksheet.getColumn(columnNumber);
      if (Number.isFinite(Number(range.width)) && Number(range.width) > 0) {
        column.width = Number(range.width);
      } else {
        delete column.width;
      }
      // OOXML 允许范围重叠且后声明覆盖前声明；false/0 也必须能清掉早先范围。
      column.hidden = range.hidden === true
        || (Number.isFinite(range.width) && Number(range.width) === 0);
      column.outlineLevel = Number.isInteger(Number(range.outlineLevel))
        ? Math.max(0, Number(range.outlineLevel))
        : 0;
      if (sourceStyle) applyExcelJsStyle(column, sourceStyle);
    }
  }
}

function createSheetAndHeader({
  writer,
  sheetName,
  normalizedHeaders,
  rawHeaderCells,
  headerRow,
  layoutBaseline,
  sourceRegistryResolver,
  registerOutputStyle
}) {
  const worksheet = writer.addWorksheet(sanitizeSheetName(sheetName), {
    properties: sheetPropertiesFromLayout(layoutBaseline)
  });
  applySheetLayout(worksheet, layoutBaseline, sourceRegistryResolver);

  const outputHeader = worksheet.addRow(normalizedHeaders.slice());
  applyRowMetadata(outputHeader, headerRow);
  const headerRowStyleRef = headerRow && (headerRow.rowStyleRef || headerRow.effectiveStyleRef);
  if (headerRow && headerRow.customFormat && headerRowStyleRef) {
    const sourceStyle = resolveSourceStyle(headerRowStyleRef, sourceRegistryResolver);
    applyExcelJsStyle(outputHeader, registerOutputStyle(sourceStyle, headerRow));
  }
  const headerCellsByColumn = new Map();
  for (let index = 0; index < rawHeaderCells.length; index += 1) {
    const sourceCell = rawHeaderCells[index];
    if (!sourceCell) continue;
    const columnIndex = Number.isInteger(sourceCell.columnIndex) ? sourceCell.columnIndex : index;
    headerCellsByColumn.set(columnIndex, sourceCell);
  }
  for (let index = 0; index < normalizedHeaders.length; index += 1) {
    const sourceCell = headerCellsByColumn.get(index);
    if (!sourceCell || !sourceCell.effectiveStyleRef) continue;
    const sourceStyle = resolveSourceStyle(sourceCell.effectiveStyleRef, sourceRegistryResolver);
    const outputStyle = registerOutputStyle(sourceStyle, sourceCell);
    applyExcelJsStyle(outputHeader.getCell(index + 1), outputStyle);
  }
  outputHeader.commit();
  return worksheet;
}

function createFallbackOutputRegistry(budgets) {
  const styleMap = new Map();
  const componentMaps = {
    fonts: new Map([['{}', 1]]),
    fills: new Map([['{}', 1], ['{"type":"pattern","pattern":"gray125"}', 2]]),
    borders: new Map([['{}', 1]]),
    customNumFmts: new Map()
  };
  const limits = { ...DEFAULT_STYLE_BUDGETS, ...(budgets || {}) };

  function stable(value) {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (!value || typeof value !== 'object') return JSON.stringify(value);
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  function registerComponent(component, value, context) {
    if (value == null || (typeof value === 'object' && Object.keys(value).length === 0)) return;
    const map = componentMaps[component];
    const signature = stable(value);
    if (map.has(signature)) return;
    const projected = map.size + 1;
    if (projected > limits[component]) {
      throw new ToolboxOutputValidationError(
        `工具箱输出样式组件超过安全预算：${component}`,
        [
          `projected count：${projected}`,
          `预算：${limits[component]}`,
          `来源：${context && context.sourceFile ? context.sourceFile : '（未知）'}`,
          `Sheet：${context && context.sourceSheet ? context.sourceSheet : '（未知）'}`,
          `单元格：${context && context.cellRef ? context.cellRef : '（未知）'}`
        ]
      );
    }
    map.set(signature, projected);
  }

  return {
    register(style, context) {
      const signature = stable(style || {});
      if (!styleMap.has(signature)) {
        const projected = styleMap.size + 2; // ExcelJS base/default XF + new effective XF.
        if (projected > limits.cellXfs) {
          throw new ToolboxOutputValidationError(
            '工具箱输出单元格样式超过安全预算：cellXfs',
            [`projected count：${projected}`, `预算：${limits.cellXfs}`]
          );
        }
        registerComponent('fonts', style && style.font, context);
        registerComponent('fills', style && style.fill, context);
        registerComponent('borders', style && style.border, context);
        if (style && style.numFmt && !/^(General|0|0\.00|@|m\/d\/yy|h:mm(?::ss)?(?: AM\/PM)?)$/i.test(style.numFmt)) {
          registerComponent('customNumFmts', style.numFmt, context);
        }
        styleMap.set(signature, Object.freeze({ ...(style || {}) }));
      }
      return { style: styleMap.get(signature) };
    },
    stats() {
      return {
        projectedFinalCounts: {
          cellXfs: styleMap.size + 1,
          fonts: componentMaps.fonts.size,
          fills: componentMaps.fills.size,
          borders: componentMaps.borders.size,
          customNumFmts: componentMaps.customNumFmts.size
        }
      };
    }
  };
}

function loadOutputRegistry(budgets) {
  try {
    // style-registry 是工具箱专用纯 Node 模块；在旧分支或隔离单测中不存在时使用本文件的保守实现。
    // eslint-disable-next-line global-require
    const { OutputStyleRegistry } = require('../backend/xlsx/style-registry');
    if (typeof OutputStyleRegistry === 'function') return new OutputStyleRegistry({ budgets });
  } catch (_error) {
    // Fallback 仅用于兼容增量接线；生产 3.1.2 会提供正式 registry。
  }
  return createFallbackOutputRegistry(budgets);
}

function registerStyle(registry, style, context) {
  const result = registry.register(style || {}, context || {});
  if (result && result.style) return result.style;
  if (Number.isInteger(result) && typeof registry.get === 'function') return registry.get(result);
  if (result && Number.isInteger(result.styleRef) && typeof registry.get === 'function') {
    return registry.get(result.styleRef);
  }
  return result || style || {};
}

async function closeWorkbookOutputStream(writer) {
  const outputStream = writer && writer.stream;
  try {
    if (writer && writer.zip && typeof writer.zip.abort === 'function') {
      await writer.zip.abort();
    }
  } catch (_error) {
    // 继续关闭输出流。
  }
  if (!outputStream || outputStream.closed) return;
  await new Promise((resolve) => {
    let doneCalled = false;
    const finish = () => {
      if (doneCalled) return;
      doneCalled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 2000);
    outputStream.once('close', finish);
    outputStream.once('error', finish);
    try {
      outputStream.destroy();
      if (outputStream.closed) finish();
    } catch (_error) {
      finish();
    }
  });
}

async function removeFileWithRetry(filePath) {
  const retryable = new Set(['EBUSY', 'EACCES', 'EPERM']);
  let lastError = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await fs.promises.rm(filePath, { force: true });
      return;
    } catch (error) {
      lastError = error;
      if (!retryable.has(error && error.code) || attempt === 5) break;
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  throw lastError;
}

function countStyleComponents(stylesXml) {
  const xml = String(stylesXml || '');
  const sections = new Map([
    ['cellXfs', { outputKey: 'cellXfs', childName: 'xf', required: true }],
    ['fonts', { outputKey: 'fonts', childName: 'font', required: true }],
    ['fills', { outputKey: 'fills', childName: 'fill', required: true }],
    ['borders', { outputKey: 'borders', childName: 'border', required: true }],
    ['numFmts', { outputKey: 'customNumFmts', childName: 'numFmt', required: false }]
  ]);
  const counts = {
    cellXfs: 0,
    fonts: 0,
    fills: 0,
    borders: 0,
    customNumFmts: 0
  };
  const seenSections = new Set();
  let depth = 0;
  let rootSeen = false;
  let rootClosed = false;
  let activeSection = null;
  let activeSectionDepth = -1;

  const localName = (name) => String(name || '').split(':').pop();
  const recognizedNamesByFold = new Map(
    ['styleSheet', ...sections.keys(), ...[...sections.values()].map((section) => section.childName)]
      .map((name) => [name.toLowerCase(), name])
  );
  const fail = (message, detailLines = []) => {
    throw new ToolboxOutputValidationError(message, detailLines);
  };
  const exactCountAttribute = (attributes, sectionName) => {
    let countValue;
    for (const [rawName, attribute] of Object.entries(attributes || {})) {
      const name = attribute && typeof attribute === 'object' && attribute.local
        ? attribute.local
        : localName(attribute && attribute.name ? attribute.name : rawName);
      if (String(name).toLowerCase() !== 'count') continue;
      if (name !== 'count') {
        fail(`工具箱临时产物的 styles.xml 中 ${sectionName}.count 大小写无效`);
      }
      if (countValue !== undefined) {
        fail(`工具箱临时产物的 styles.xml 中 ${sectionName}.count 重复`);
      }
      countValue = saxAttributeValue(attribute);
    }
    return countValue;
  };

  if (!xml.trim()) fail('工具箱临时产物的 styles.xml 为空');
  const parser = sax.parser(true, { trim: false, normalize: false, xmlns: true });
  parser.onopentag = (node) => {
    depth += 1;
    const name = node && node.local ? String(node.local) : localName(node.name);
    const canonicalName = recognizedNamesByFold.get(name.toLowerCase());
    if (canonicalName && name !== canonicalName) {
      fail(`工具箱临时产物的 styles.xml 元素 ${name} 大小写无效`);
    }
    const isMonitoredElement = name === 'styleSheet' || sections.has(name) ||
      (activeSection && name === activeSection.childName);
    if (isMonitoredElement &&
        !namespaceAllowed(node.uri, SPREADSHEETML_NAMESPACES)) {
      fail(`工具箱临时产物的 styles.xml 元素 ${name} 命名空间无效`);
    }
    if (depth === 1) {
      if (rootSeen || name !== 'styleSheet') {
        fail('工具箱临时产物的 styles.xml 根节点无效');
      }
      rootSeen = true;
      return;
    }
    if (!rootSeen || rootClosed) {
      fail('工具箱临时产物的 styles.xml 包含根节点外内容');
    }
    const section = sections.get(name);
    if (section) {
      if (depth !== 2) {
        fail(`工具箱临时产物的 styles.xml 中 ${name} 层级无效`);
      }
      if (seenSections.has(name)) {
        fail(`工具箱临时产物的 styles.xml 重复声明 ${name}`);
      }
      const declaredValue = exactCountAttribute(node.attributes, name);
      const declaredLexical = String(declaredValue == null ? '' : declaredValue);
      if (!/^\d+$/.test(declaredLexical)) {
        fail(`工具箱临时产物的 styles.xml 中 ${name}.count 无效`);
      }
      const declared = Number(declaredLexical);
      if (!Number.isSafeInteger(declared)) {
        fail(`工具箱临时产物的 styles.xml 中 ${name}.count 超出安全范围`);
      }
      seenSections.add(name);
      activeSection = {
        name,
        ...section,
        declared,
        actual: 0
      };
      activeSectionDepth = depth;
      return;
    }
    if (activeSection && name === activeSection.childName) {
      if (depth !== activeSectionDepth + 1) {
        fail(
          `工具箱临时产物的 styles.xml 中 ${name} 必须是 ${activeSection.name} 的直接子元素`
        );
      }
      activeSection.actual += 1;
    }
  };
  parser.onclosetag = (rawName) => {
    const name = localName(rawName);
    if (activeSection && name === activeSection.name && depth === activeSectionDepth) {
      if (activeSection.declared !== activeSection.actual) {
        fail(
          `工具箱临时产物的 styles.xml 中 ${activeSection.name}.count 与实际节点数不一致`,
          [
            `声明数量：${activeSection.declared}`,
            `实际数量：${activeSection.actual}`
          ]
        );
      }
      counts[activeSection.outputKey] = activeSection.actual;
      activeSection = null;
      activeSectionDepth = -1;
    }
    if (name === 'styleSheet' && depth === 1) rootClosed = true;
    depth -= 1;
  };

  try {
    parser.write(xml).close();
  } catch (error) {
    if (error instanceof ToolboxOutputValidationError) throw error;
    fail(
      '工具箱临时产物的 styles.xml 不是完整有效的 XML',
      [error && error.message ? error.message : String(error)]
    );
  }
  if (!rootSeen || !rootClosed || depth !== 0 || activeSection) {
    fail('工具箱临时产物的 styles.xml 未完整闭合');
  }
  for (const [sectionName, section] of sections) {
    if (section.required && !seenSections.has(sectionName)) {
      fail(`工具箱临时产物的 styles.xml 缺少 ${sectionName}`);
    }
  }
  return counts;
}

function parseGeneratedContentTypes(
  contentTypesXml,
  worksheetEntryNames,
  zipEntryNames
) {
  const xml = String(contentTypesXml || '');
  const expectedWorksheets = new Set(worksheetEntryNames || []);
  const packagedEntries = new Set(zipEntryNames || []);
  const defaults = new Map();
  const overrides = new Map();
  const recognizedElements = new Map([
    ['types', 'Types'],
    ['default', 'Default'],
    ['override', 'Override']
  ]);
  const recognizedAttributes = Object.freeze({
    Default: new Map([
      ['extension', 'Extension'],
      ['contenttype', 'ContentType']
    ]),
    Override: new Map([
      ['partname', 'PartName'],
      ['contenttype', 'ContentType']
    ])
  });
  let rootSeen = false;
  let rootClosed = false;
  let depth = 0;

  const fail = (message, detailLines = []) => {
    throw new ToolboxOutputValidationError(message, detailLines);
  };
  const exactAttributes = (node, elementName) => {
    const output = {};
    const expected = recognizedAttributes[elementName];
    for (const [rawName, attribute] of Object.entries(node.attributes || {})) {
      const qualifiedName = attribute && attribute.name ? attribute.name : rawName;
      if (qualifiedName === 'xmlns' || String(qualifiedName).startsWith('xmlns:')) continue;
      const local = attribute && typeof attribute.local === 'string'
        ? attribute.local
        : String(qualifiedName).split(':').pop();
      const canonical = expected.get(String(local).toLowerCase());
      if (!canonical || local !== canonical) {
        fail(
          `工具箱临时产物的 [Content_Types].xml 中 ${elementName}.${local} 无效`
        );
      }
      if (Object.prototype.hasOwnProperty.call(output, canonical)) {
        fail(
          `工具箱临时产物的 [Content_Types].xml 中 ${elementName}.${canonical} 重复`
        );
      }
      output[canonical] = String(saxAttributeValue(attribute) || '');
    }
    for (const required of expected.values()) {
      if (!output[required]) {
        fail(
          `工具箱临时产物的 [Content_Types].xml 中 ${elementName} 缺少 ${required}`
        );
      }
    }
    return output;
  };

  if (!xml.trim()) fail('工具箱临时产物的 [Content_Types].xml 为空');
  const parser = sax.parser(true, { trim: false, normalize: false, xmlns: true });
  parser.onopentag = (node) => {
    depth += 1;
    const local = node && node.local
      ? String(node.local)
      : String(node && node.name ? node.name : '').split(':').pop();
    const canonical = recognizedElements.get(local.toLowerCase());
    if (!canonical || local !== canonical) {
      fail(`工具箱临时产物的 [Content_Types].xml 元素 ${local} 无效`);
    }
    if (!namespaceAllowed(node.uri, PACKAGE_CONTENT_TYPES_NAMESPACES)) {
      fail(`工具箱临时产物的 [Content_Types].xml 元素 ${local} 命名空间无效`);
    }
    if (depth === 1) {
      if (rootSeen || canonical !== 'Types') {
        fail('工具箱临时产物的 [Content_Types].xml 根节点无效');
      }
      rootSeen = true;
      return;
    }
    if (!rootSeen || rootClosed || depth !== 2 || canonical === 'Types') {
      fail(`工具箱临时产物的 [Content_Types].xml 元素 ${local} 层级无效`);
    }
    const attributes = exactAttributes(node, canonical);
    if (canonical === 'Default') {
      const extension = String(attributes.Extension || '').toLowerCase();
      if (defaults.has(extension)) {
        fail(
          '工具箱临时产物的 [Content_Types].xml 重复声明 Extension',
          [`Extension：${attributes.Extension}`]
        );
      }
      defaults.set(extension, attributes.ContentType);
      return;
    }
    if (canonical !== 'Override') return;
    const partName = attributes.PartName;
    if (!partName.startsWith('/') || partName.includes('\\')) {
      fail(
        '工具箱临时产物的 [Content_Types].xml PartName 无效',
        [`PartName：${partName}`]
      );
    }
    const entryName = partName.slice(1);
    if (overrides.has(entryName)) {
      fail(
        '工具箱临时产物的 [Content_Types].xml 重复声明 PartName',
        [`PartName：${partName}`]
      );
    }
    overrides.set(entryName, attributes.ContentType);
  };
  parser.onclosetag = (rawName) => {
    const local = String(rawName || '').split(':').pop();
    if (local === 'Types' && depth === 1) rootClosed = true;
    depth -= 1;
  };

  try {
    parser.write(xml).close();
  } catch (error) {
    if (error instanceof ToolboxOutputValidationError) throw error;
    fail(
      '工具箱临时产物的 [Content_Types].xml 不是完整有效的 XML',
      [error && error.message ? error.message : String(error)]
    );
  }
  if (!rootSeen || !rootClosed || depth !== 0) {
    fail('工具箱临时产物的 [Content_Types].xml 未完整闭合');
  }
  const relationshipsContentType = defaults.get('rels');
  if (relationshipsContentType !== PACKAGE_RELATIONSHIPS_CONTENT_TYPE) {
    fail(
      '工具箱临时产物的 [Content_Types].xml 缺少有效的 rels Default',
      [
        `预计类型：${PACKAGE_RELATIONSHIPS_CONTENT_TYPE}`,
        `实际类型：${relationshipsContentType || '（缺失）'}`
      ]
    );
  }

  const requiredOverrides = new Map([
    ['xl/workbook.xml', GENERATED_WORKBOOK_CONTENT_TYPES.workbook],
    ['xl/styles.xml', GENERATED_WORKBOOK_CONTENT_TYPES.styles],
    ...[...expectedWorksheets].map((entryName) => [
      entryName,
      GENERATED_WORKBOOK_CONTENT_TYPES.worksheet
    ])
  ]);
  for (const [entryName, expectedContentType] of requiredOverrides) {
    const actualContentType = overrides.get(entryName);
    if (actualContentType !== expectedContentType) {
      fail(
        '工具箱临时产物的 [Content_Types].xml 声明与产物结构不一致',
        [
          `PartName：/${entryName}`,
          `预计类型：${expectedContentType}`,
          `实际类型：${actualContentType || '（缺失）'}`
        ]
      );
    }
  }
  const worksheetOverrides = new Set(
    [...overrides.entries()]
      .filter(([, contentType]) => (
        contentType === GENERATED_WORKBOOK_CONTENT_TYPES.worksheet
      ))
      .map(([entryName]) => entryName)
  );
  const missingOrExtraWorksheetOverrides = [
    ...[...expectedWorksheets]
      .filter((entryName) => !worksheetOverrides.has(entryName))
      .map((entryName) => `缺少 worksheet Override：/${entryName}`),
    ...[...worksheetOverrides]
      .filter((entryName) => !expectedWorksheets.has(entryName))
      .map((entryName) => `游离 worksheet Override：/${entryName}`)
  ];
  const missingOverrideParts = [...overrides.keys()]
    .filter((entryName) => !packagedEntries.has(entryName))
    .map((entryName) => `Override 指向不存在的 Part：/${entryName}`);
  if (missingOrExtraWorksheetOverrides.length > 0 || missingOverrideParts.length > 0) {
    fail(
      '工具箱临时产物的 [Content_Types].xml 包含悬空或不一致声明',
      [...missingOrExtraWorksheetOverrides, ...missingOverrideParts]
    );
  }
  return overrides;
}

function normalizePackageRootRelationshipTarget(target) {
  const value = String(target || '').trim();
  if (!value || value.includes('\\') || value.includes('\0')) return null;
  const packageRelative = value.startsWith('/') ? value.slice(1) : value;
  if (!packageRelative) return null;
  const normalized = path.posix.normalize(packageRelative);
  if (
    !normalized
    || normalized === '.'
    || normalized === '..'
    || normalized.startsWith('../')
    || path.posix.isAbsolute(normalized)
  ) {
    return null;
  }
  return normalized;
}

function parseGeneratedPackageRelationships(relationshipsXml, zipEntryNames) {
  const xml = String(relationshipsXml || '');
  const packagedEntries = new Set(zipEntryNames || []);
  const relationships = new Map();
  const recognizedElements = new Map([
    ['relationships', 'Relationships'],
    ['relationship', 'Relationship']
  ]);
  const recognizedAttributes = new Map([
    ['id', 'Id'],
    ['type', 'Type'],
    ['target', 'Target'],
    ['targetmode', 'TargetMode']
  ]);
  let rootSeen = false;
  let rootClosed = false;
  let depth = 0;

  const fail = (message, detailLines = []) => {
    throw new ToolboxOutputValidationError(message, detailLines);
  };
  const exactRelationshipAttributes = (node) => {
    const output = {};
    for (const [rawName, attribute] of Object.entries(node.attributes || {})) {
      const qualifiedName = attribute && attribute.name ? attribute.name : rawName;
      if (qualifiedName === 'xmlns' || String(qualifiedName).startsWith('xmlns:')) continue;
      const prefix = attribute && typeof attribute.prefix === 'string'
        ? attribute.prefix
        : String(qualifiedName).includes(':')
          ? String(qualifiedName).split(':')[0]
          : '';
      const local = attribute && typeof attribute.local === 'string'
        ? attribute.local
        : String(qualifiedName).split(':').pop();
      const canonical = recognizedAttributes.get(String(local).toLowerCase());
      if (prefix || !canonical || local !== canonical) {
        fail(
          `工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} 中 ` +
            `Relationship.${qualifiedName} 无效`
        );
      }
      if (Object.prototype.hasOwnProperty.call(output, canonical)) {
        fail(
          `工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} 中 ` +
            `Relationship.${canonical} 重复`
        );
      }
      output[canonical] = String(saxAttributeValue(attribute) || '').trim();
    }
    for (const required of ['Id', 'Type', 'Target']) {
      if (!output[required]) {
        fail(
          `工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} 中 ` +
            `Relationship 缺少 ${required}`
        );
      }
    }
    return output;
  };

  if (!xml.trim()) {
    fail(`工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} 为空`);
  }
  const parser = sax.parser(true, { trim: false, normalize: false, xmlns: true });
  parser.onopentag = (node) => {
    depth += 1;
    const local = node && node.local
      ? String(node.local)
      : String(node && node.name ? node.name : '').split(':').pop();
    const canonical = recognizedElements.get(local.toLowerCase());
    if (!canonical || local !== canonical) {
      fail(`工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} 元素 ${local} 无效`);
    }
    if (!namespaceAllowed(node.uri, PACKAGE_RELATIONSHIP_NAMESPACES)) {
      fail(
        `工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} ` +
          `元素 ${local} 命名空间无效`
      );
    }
    if (depth === 1) {
      if (rootSeen || canonical !== 'Relationships') {
        fail(`工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} 根节点无效`);
      }
      rootSeen = true;
      return;
    }
    if (!rootSeen || rootClosed || depth !== 2 || canonical !== 'Relationship') {
      fail(
        `工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} 元素 ${local} 层级无效`
      );
    }
    const attributes = exactRelationshipAttributes(node);
    if (relationships.has(attributes.Id)) {
      fail(
        `工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} 包含重复关系 Id`,
        [`Id：${attributes.Id}`]
      );
    }
    const targetMode = attributes.TargetMode || 'Internal';
    if (targetMode !== 'Internal' && targetMode !== 'External') {
      fail(
        `工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} TargetMode 无效`,
        [`Id：${attributes.Id}`, `TargetMode：${targetMode}`]
      );
    }
    const target = targetMode === 'External'
      ? attributes.Target
      : normalizePackageRootRelationshipTarget(attributes.Target);
    if (!target) {
      fail(
        `工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} 关系目标越界或无效`,
        [`Id：${attributes.Id}`, `Target：${attributes.Target}`]
      );
    }
    relationships.set(attributes.Id, {
      id: attributes.Id,
      type: attributes.Type,
      target,
      targetMode
    });
  };
  parser.onclosetag = (rawName) => {
    const local = String(rawName || '').split(':').pop();
    if (local === 'Relationships' && depth === 1) rootClosed = true;
    depth -= 1;
  };

  try {
    parser.write(xml).close();
  } catch (error) {
    if (error instanceof ToolboxOutputValidationError) throw error;
    fail(
      `工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} 不是完整有效的 XML`,
      [error && error.message ? error.message : String(error)]
    );
  }
  if (!rootSeen || !rootClosed || depth !== 0) {
    fail(`工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} 未完整闭合`);
  }

  const internalRelationships = [...relationships.values()]
    .filter((relationship) => relationship.targetMode !== 'External');
  const danglingRelationships = internalRelationships
    .filter((relationship) => !packagedEntries.has(relationship.target));
  if (danglingRelationships.length > 0) {
    fail(
      `工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} 包含悬空内部关系`,
      danglingRelationships.map((relationship) => (
        `${relationship.id}：${relationship.target}`
      ))
    );
  }

  const officeDocumentRelationships = [...relationships.values()]
    .filter((relationship) => OFFICE_DOCUMENT_RELATIONSHIP_TYPES.has(relationship.type));
  if (
    officeDocumentRelationships.length !== 1
    || officeDocumentRelationships[0].targetMode === 'External'
    || officeDocumentRelationships[0].target !== 'xl/workbook.xml'
  ) {
    fail(
      `工具箱临时产物的 ${PACKAGE_RELATIONSHIPS_ENTRY_NAME} ` +
        '必须唯一指向 xl/workbook.xml',
      officeDocumentRelationships.length === 0
        ? ['缺少 officeDocument relationship']
        : officeDocumentRelationships.map((relationship) => (
          `${relationship.id}：${relationship.targetMode} → ${relationship.target}`
        ))
    );
  }
  return relationships;
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', resolve);
  });
  return hash.digest('hex');
}

function normalizeExpectedWorkbookStructure(expectedStructure) {
  if (expectedStructure == null) return null;
  if (!expectedStructure || typeof expectedStructure !== 'object' || Array.isArray(expectedStructure)) {
    throw new ToolboxOutputValidationError('工具箱输出结构预计值无效');
  }
  const sheetCount = Number(expectedStructure.sheetCount);
  const dataRowCount = Number(expectedStructure.dataRowCount);
  const normalizedHeaders = expectedStructure.normalizedHeaders;
  if (!Number.isSafeInteger(sheetCount) || sheetCount < 1) {
    throw new ToolboxOutputValidationError(
      '工具箱输出预计 Sheet 数无效',
      [`预计数量：${expectedStructure.sheetCount}`]
    );
  }
  if (!Number.isSafeInteger(dataRowCount) || dataRowCount < 0) {
    throw new ToolboxOutputValidationError(
      '工具箱输出预计数据行数无效',
      [`预计数量：${expectedStructure.dataRowCount}`]
    );
  }
  if (
    !Array.isArray(normalizedHeaders)
    || normalizedHeaders.length === 0
    || normalizedHeaders.some((header) => typeof header !== 'string')
  ) {
    throw new ToolboxOutputValidationError('工具箱输出预计表头无效');
  }
  const auxiliarySheetNames = expectedStructure.auxiliarySheetNames == null ? [] : expectedStructure.auxiliarySheetNames;
  if (!Array.isArray(auxiliarySheetNames) || auxiliarySheetNames.some((name) => typeof name !== 'string' || name === '')) {
    throw new ToolboxOutputValidationError('工具箱输出预计附加 Sheet 名称无效');
  }
  return Object.freeze({
    sheetCount,
    dataRowCount,
    normalizedHeaders: Object.freeze(normalizedHeaders.slice()),
    auxiliarySheetNames: Object.freeze(auxiliarySheetNames.slice())
  });
}

function normalizedHeadersFromOutputRow(row) {
  const cells = row && Array.isArray(row.cells) ? row.cells : [];
  const highestColumnIndex = cells.reduce(
    (highest, cell) => (
      cell && Number.isInteger(cell.columnIndex)
        ? Math.max(highest, cell.columnIndex)
        : highest
    ),
    -1
  );
  const headers = new Array(highestColumnIndex + 1).fill('');
  for (const cell of cells) {
    if (!cell || !Number.isInteger(cell.columnIndex)) continue;
    headers[cell.columnIndex] = normalizeOutputHeaderCell(cell.matchProjectionValue);
  }
  while (headers.length > 0 && headers[headers.length - 1] === '') headers.pop();
  return headers;
}

function formatHeadersForDetail(headers) {
  return headers.length > 0 ? headers.join(' | ') : '（空）';
}

// 严格扫描一张生成的工作表，返回 { rowCount, headers }；一行都没有时 headers 为 null。
//   只取表头行；其余行照常严格解析、解码与计数，但不构造行模型。
async function scanGeneratedSheet(pass, sheet, { cancelToken = null } = {}) {
  let headers = null;
  const summary = await pass.scanSheet(sheet, {
    cancelToken,
    rowCallbackLimit: 1,
    onRow: (row) => { if (headers === null) headers = normalizedHeadersFromOutputRow(row); }
  });
  return { rowCount: summary.rowCount, headers };
}

// options.scanSheet：可选，(sheetIndex) => Promise<scanGeneratedSheet 的结果>。提供时各张表同时交给它（例如分给几个线程），
//   结果仍按原来的先后核对；所有扫描都结束后本函数才返回或抛错，之后调用方可以放心删除文件。
// options.onSheetVerified：可选，每核对完一张明细工作表调用一次，参数是它的数据行数；抛错即中止核对。
async function validateGeneratedWorkbookStructure(filePath, expectedStructure = null, options = {}) {
  const expected = normalizeExpectedWorkbookStructure(expectedStructure);
  let pass = null;
  let scans = null;
  try {
    pass = await openToolboxXlsxPass(filePath, options.readerOptions);
    // 附加 Sheet（如汇总表）不是明细分页：照常严格解析，不核对表头、不计入明细 Sheet 数与数据行数。
    const auxiliaryNames = new Set(expected ? expected.auxiliarySheetNames : []);
    const auxiliarySheets = pass.sheets.filter((sheet) => auxiliaryNames.has(sheet.name));
    if (auxiliarySheets.length !== auxiliaryNames.size) {
      throw new ToolboxOutputValidationError(
        '工具箱临时产物的附加 Sheet 与预计不一致',
        [`预计数量：${auxiliaryNames.size}`, `实际数量：${auxiliarySheets.length}`, `临时产物：${filePath}`]
      );
    }
    const actualSheetCount = pass.sheets.length - auxiliarySheets.length;
    const declaredWorksheetEntries = new Set(pass.sheets.map((sheet) => sheet.entryPath));
    const packagedWorksheetEntries = [...pass.entries.keys()]
      .filter((entryName) => /^xl\/worksheets\/[^/]+\.xml$/i.test(entryName));
    const orphanWorksheetEntries = packagedWorksheetEntries
      .filter((entryName) => !declaredWorksheetEntries.has(entryName));
    if (
      declaredWorksheetEntries.size !== packagedWorksheetEntries.length
      || orphanWorksheetEntries.length > 0
    ) {
      throw new ToolboxOutputValidationError(
        '工具箱临时产物包含未声明的 worksheet',
        [
          ...orphanWorksheetEntries.map((entryName) => `孤立 worksheet：${entryName}`),
          `workbook 声明数量：${declaredWorksheetEntries.size}`,
          `ZIP worksheet 数量：${packagedWorksheetEntries.length}`,
          `临时产物：${filePath}`
        ]
      );
    }
    const declaredRelationshipIds = new Set(
      pass.sheets.map((sheet) => sheet.relationshipId)
    );
    const worksheetRelationshipTypes = new Set(
      [...OFFICE_RELATIONSHIP_NAMESPACES]
        .map((namespace) => `${namespace}/worksheet`)
    );
    const worksheetRelationships = pass.workbookRelationships.filter((relationship) => (
      worksheetRelationshipTypes.has(relationship.type)
      || /^xl\/worksheets\/[^/]+\.xml$/i.test(relationship.target)
    ));
    const invalidWorksheetRelationships = worksheetRelationships.filter((relationship) => (
      !worksheetRelationshipTypes.has(relationship.type)
      || String(relationship.targetMode || '').toLowerCase() === 'external'
      || !declaredRelationshipIds.has(relationship.id)
      || !declaredWorksheetEntries.has(relationship.target)
      || !pass.entries.has(relationship.target)
    ));
    if (
      worksheetRelationships.length !== pass.sheets.length
      || invalidWorksheetRelationships.length > 0
    ) {
      throw new ToolboxOutputValidationError(
        '工具箱临时产物包含未被 workbook Sheet 使用的 worksheet relationship',
        [
          ...invalidWorksheetRelationships.map((relationship) => (
            `游离 relationship：${relationship.id} → ${relationship.target}`
          )),
          `workbook Sheet 数量：${pass.sheets.length}`,
          `worksheet relationship 数量：${worksheetRelationships.length}`,
          `临时产物：${filePath}`
        ]
      );
    }
    const danglingInternalRelationships = pass.workbookRelationships.filter((relationship) => (
      String(relationship.targetMode || '').toLowerCase() !== 'external'
      && (!relationship.target || !pass.entries.has(relationship.target))
    ));
    if (danglingInternalRelationships.length > 0) {
      throw new ToolboxOutputValidationError(
        '工具箱临时产物的 workbook relationships 包含悬空内部关系',
        danglingInternalRelationships.map((relationship) => (
          `${relationship.id}：${relationship.target || '（无效目标）'}`
        ))
      );
    }
    let actualPhysicalRowCount = 0;
    let actualDataRowCount = 0;

    // 严格 opener 只解析 workbook/rels 和工作簿级元数据；必须逐个 scan，
    // 才会严格解析并完整闭合验证每个已声明 worksheet。
    if (typeof options.scanSheet === 'function') {
      scans = pass.sheets.map((sheet) => options.scanSheet(sheet.sheetIndex));
      for (const scan of scans) scan.catch(() => {});
    }
    for (const sheet of pass.sheets) {
      // eslint-disable-next-line no-await-in-loop
      const summary = await (scans ? scans[sheet.sheetIndex] : scanGeneratedSheet(pass, sheet));
      if (auxiliaryNames.has(sheet.name)) continue;
      const actualHeaders = summary.headers;
      if (actualHeaders === null || summary.rowCount < 1) {
        throw new ToolboxOutputValidationError(
          '工具箱临时产物缺少分页表头',
          [`Sheet：${sheet.name}`, `临时产物：${filePath}`]
        );
      }
      if (
        expected
        && (
          actualHeaders.length !== expected.normalizedHeaders.length
          || actualHeaders.some((header, index) => header !== expected.normalizedHeaders[index])
        )
      ) {
        throw new ToolboxOutputValidationError(
          '工具箱临时产物表头与预计不一致',
          [
            `Sheet：${sheet.name}`,
            `预计表头：${formatHeadersForDetail(expected.normalizedHeaders)}`,
            `实际表头：${formatHeadersForDetail(actualHeaders)}`,
            `临时产物：${filePath}`
          ]
        );
      }
      actualPhysicalRowCount += summary.rowCount;
      actualDataRowCount += summary.rowCount - 1;
      if (options.onSheetVerified) options.onSheetVerified(summary.rowCount - 1);
    }

    if (expected && actualSheetCount !== expected.sheetCount) {
      throw new ToolboxOutputValidationError(
        '工具箱临时产物 Sheet 数与预计不一致',
        [
          `预计数量：${expected.sheetCount}`,
          `实际数量：${actualSheetCount}`,
          `临时产物：${filePath}`
        ]
      );
    }
    if (expected && actualDataRowCount !== expected.dataRowCount) {
      throw new ToolboxOutputValidationError(
        '工具箱临时产物数据行数与预计不一致',
        [
          `预计数据行数：${expected.dataRowCount}`,
          `实际数据行数：${actualDataRowCount}`,
          `实际物理行数：${actualPhysicalRowCount}`,
          `临时产物：${filePath}`
        ]
      );
    }
    return {
      actualSheetCount,
      actualDataRowCount,
      actualPhysicalRowCount
    };
  } catch (error) {
    if (error instanceof ToolboxOutputValidationError) throw error;
    const validationError = new ToolboxOutputValidationError(
      '工具箱临时产物结构复核失败',
      [
        `原因：${error && error.message ? error.message : String(error)}`,
        `临时产物：${filePath}`
      ]
    );
    validationError.cause = error;
    throw validationError;
  } finally {
    if (scans) await Promise.allSettled(scans);
    if (pass) await pass.close();
  }
}

async function validateGeneratedWorkbook(
  filePath,
  budgets = DEFAULT_STYLE_BUDGETS,
  projectedStyleCounts = null,
  expectedStructure = null,
  options = {}
) {
  const initialStat = await fs.promises.stat(filePath);
  if (!initialStat.isFile() || initialStat.size <= 0) {
    throw new ToolboxOutputValidationError('工具箱临时产物为空或不是普通文件');
  }
  // 结构/样式解析会按 part 多次打开同一路径；先记录整文件身份，最终再取一次，
  // 防止校验期间被同大小换内容后为新内容重新背书。
  const initialSha256 = await sha256File(filePath);

  const { zip, entries } = await openZipWithEntries(path.basename(filePath), filePath, {
    rejectDuplicateEntries: true
  });
  let actualCounts;
  try {
    const required = [
      '[Content_Types].xml',
      PACKAGE_RELATIONSHIPS_ENTRY_NAME,
      'xl/workbook.xml',
      'xl/styles.xml'
    ];
    const missing = required.filter((entryName) => !entries.has(entryName));
    const worksheets = [...entries.keys()].filter((name) => /^xl\/worksheets\/[^/]+\.xml$/i.test(name));
    if (missing.length > 0 || worksheets.length === 0) {
      throw new ToolboxOutputValidationError(
        '工具箱临时产物结构不完整',
        [...missing.map((name) => `缺少：${name}`), ...(worksheets.length === 0 ? ['缺少 worksheet'] : [])]
      );
    }
    const metadataLimit = options.memoryConfig ? options.memoryConfig.styleCacheBytes : 32 * 1024 ** 2;
    for (const name of ['[Content_Types].xml', PACKAGE_RELATIONSHIPS_ENTRY_NAME, 'xl/styles.xml']) {
      if (entries.get(name).uncompressedSize > metadataLimit) {
        throw new ToolboxOutputValidationError('输出元数据超过回读预算', [name]);
      }
    }
    const contentTypesXml = await readEntryAsString(
      zip,
      entries.get('[Content_Types].xml')
    );
    parseGeneratedContentTypes(contentTypesXml, worksheets, entries.keys());
    const packageRelationshipsXml = await readEntryAsString(
      zip,
      entries.get(PACKAGE_RELATIONSHIPS_ENTRY_NAME)
    );
    parseGeneratedPackageRelationships(packageRelationshipsXml, entries.keys());
    const styleEntry = entries.get('xl/styles.xml');
    const stylesXml = await readEntryAsString(zip, styleEntry);
    actualCounts = countStyleComponents(stylesXml);
  } finally {
    await closeZip(zip);
  }

  const limits = { ...DEFAULT_STYLE_BUDGETS, ...(budgets || {}) };
  for (const component of Object.keys(DEFAULT_STYLE_BUDGETS)) {
    if (actualCounts[component] > limits[component]) {
      throw new ToolboxOutputValidationError(
        `工具箱临时产物样式组件超过安全预算：${component}`,
        [`实际数量：${actualCounts[component]}`, `预算：${limits[component]}`, `临时产物：${filePath}`]
      );
    }
  }
  if (projectedStyleCounts && typeof projectedStyleCounts === 'object') {
    for (const component of Object.keys(DEFAULT_STYLE_BUDGETS)) {
      const projected = Number(projectedStyleCounts[component]);
      if (!Number.isSafeInteger(projected) || projected < 0) {
        throw new ToolboxOutputValidationError(
          `工具箱输出样式预计数量无效：${component}`,
          [`预计数量：${projectedStyleCounts[component]}`, `临时产物：${filePath}`]
        );
      }
      if (actualCounts[component] !== projected) {
        throw new ToolboxOutputValidationError(
          `工具箱临时产物样式组件数量与预计不一致：${component}`,
          [
            `预计数量：${projected}`,
            `实际数量：${actualCounts[component]}`,
            `临时产物：${filePath}`
          ]
        );
      }
    }
  }

  checkExecutionMemory(options.memoryConfig);
  const structure = await validateGeneratedWorkbookStructure(filePath, expectedStructure, options);
  const finalStat = await fs.promises.stat(filePath);
  const finalSha256 = await sha256File(filePath);
  if (
    !finalStat.isFile()
    || finalStat.size !== initialStat.size
    || finalSha256 !== initialSha256
  ) {
    throw new ToolboxOutputValidationError(
      '工具箱临时产物在写后复核期间发生变化，已阻止发布',
      [
        `复核前大小：${initialStat.size}`,
        `复核后大小：${finalStat.size}`,
        `复核前 SHA-256：${initialSha256}`,
        `复核后 SHA-256：${finalSha256}`,
        `临时产物：${filePath}`
      ]
    );
  }
  return {
    byteSize: finalStat.size,
    sha256: finalSha256,
    actualStyleCounts: actualCounts,
    ...structure
  };
}

// 写出反压的水位（每个输出文件各算各的）：未被压缩与落盘取走的数据超过高水位时，读取在批边界暂停，
//   等它回落到低水位再继续。留一段低水位是为了让压缩线程在读取恢复后仍有数据可做，不必交替空等。
const OUTPUT_BACKPRESSURE_HIGH_WATER_BYTES = 8 * 1024 ** 2;
const OUTPUT_BACKPRESSURE_LOW_WATER_BYTES = 2 * 1024 ** 2;
// 写出反压下单行文本的字符数上限。一行是同步写出的最小单位，读取只能在行与行之间暂停，所以未写出量的上界是
//   「高水位 + 一行的展开量」；而一行的展开量与输入长度不成比例（XLSX 的一个共享字符串引用只有几个字节，
//   写出时展开成整段文本），必须单独设限。4 Mi 字符远高于正常表格的行（Excel 单格上限 32767 字符），
//   只有刻意构造的文件才会达到。
const OUTPUT_BACKPRESSURE_MAX_ROW_CHARS = 4 * 1024 ** 2;

// 生成批边界钩子：没有输出超过高水位时返回 undefined（读取不等待），否则返回等待回落的 Promise。
function createOutputBackpressureHook(getWriters, {
  highWaterBytes = OUTPUT_BACKPRESSURE_HIGH_WATER_BYTES,
  lowWaterBytes = OUTPUT_BACKPRESSURE_LOW_WATER_BYTES
} = {}) {
  return () => {
    let waiting = null;
    for (const writer of getWriters()) {
      if (!writer || typeof writer.waitOutputBelow !== 'function') continue;
      if (writer.pendingOutputBytes > highWaterBytes) (waiting || (waiting = [])).push(writer.waitOutputBelow(lowWaterBytes));
    }
    return waiting ? Promise.all(waiting) : undefined;
  };
}

function createToolboxOutputWriter({
  savePath,
  normalizedHeaders,
  rawHeaderCells = [],
  headerRow = null,
  layoutBaseline = null,
  sourceRegistryResolver,
  sheetBaseName = 'COMMON',
  maxRowsPerSheet = MAX_DATA_ROWS_PER_SHEET,
  budgets = DEFAULT_STYLE_BUDGETS,
  projectCell = defaultProjectCell,
  outputId = null,
  memoryConfig = null,
  privateDirectory = null,
  boundedOutput = false,
  // 只计量、不按预算拒绝：emitRow 仍是同步的，调用方在读取的批边界用 waitOutputBelow 等待落盘追上。
  outputBackpressure = false,
  // outputBackpressure 下单行文本的字符数上限（见 OUTPUT_BACKPRESSURE_MAX_ROW_CHARS）。
  maxRowChars = OUTPUT_BACKPRESSURE_MAX_ROW_CHARS,
  // 可选：收尾时调用，返回 [{ name, rows }]（rows 是二维数组，单元格为文本、有限数字或 null）。
  //   这些附加 Sheet 不带样式，排在明细 Sheet 之前；不传时行为与原来完全相同。
  auxiliarySheets = null,
  // 可选：createRowProjector 的结果。传入时数据行直接生成文字（内容与 ExcelJS 写出的逐字符相同），取值与单行上限由它决定；
  //   warningSummary 不再计数。不传时行为与原来完全相同。
  rowProjector = null,
  // 数据行由别的线程生成并压缩（与 outputBackpressure 一起用）：用 registerSourceStyle、styleNumber、reserveRows 代替 emitRow。
  //   表头、样式、分页、附加 Sheet 与写后核对都不变。
  segmentedOutput = false,
  // 可选：写后核对时逐张扫描工作表的办法、每核对完一张的通知，见 validateGeneratedWorkbookStructure 的 options.scanSheet、onSheetVerified。
  scanSheet = null,
  onSheetVerified = null,
  // 可选，只用于 segmentedOutput：写盘失败时马上通知一次，不必等到下一次调用才抛出。
  onWriteFailure = undefined
}) {
  if (!savePath) throw new ToolboxOutputValidationError('未提供工具箱临时产物路径');
  if ((boundedOutput || outputBackpressure || rowProjector || segmentedOutput) && require('exceljs/package.json').version !== '4.4.0') {
    throw new ToolboxOutputValidationError('ExcelJS 版本变化，需要重新验证流式输出');
  }
  if (!Array.isArray(normalizedHeaders) || normalizedHeaders.length === 0) {
    throw new ToolboxOutputValidationError('未提供工具箱输出表头');
  }
  if (outputBackpressure && (!Number.isSafeInteger(maxRowChars) || maxRowChars < 1)) {
    throw new TypeError('工具箱输出的单行字符数上限无效');
  }
  const rowCharLimit = outputBackpressure && !boundedOutput ? maxRowChars : Infinity;
  const headerCellsByColumn = new Map();
  rawHeaderCells.forEach((sourceCell, index) => {
    if (!sourceCell) return;
    const columnIndex = Number.isInteger(sourceCell.columnIndex) ? sourceCell.columnIndex : index;
    headerCellsByColumn.set(columnIndex, sourceCell);
  });
  const outputHeaders = normalizedHeaders.map((value, columnIndex) => (
    prepareExcelTextValue(value, headerCellsByColumn.get(columnIndex) || {
      ...headerRow,
      rowIndex: Number.isInteger(headerRow && headerRow.rowIndex)
        ? headerRow.rowIndex
        : 1,
      columnIndex
    })
  ));
  fs.mkdirSync(path.dirname(savePath), { recursive: true });

  const warningCollector = createToolboxWarningCollector();
  let outputRegistry = loadOutputRegistry(budgets);
  const registerOutputStyle = (style, context) => registerStyle(outputRegistry, style, context);

  // 逐单元格规范化来源样式并生成签名是写入阶段的主要开销。来源注册表条目只增不改，
  // 同一（注册表, styleRef, 数字格式覆盖）必然得到同一输出样式；首次出现时照常注册
  // （预算校验与注册顺序不变），之后直接复用。
  const outputStyleCache = new Map();
  function cachedOutputStyle(effectiveStyleRef, numFmtOverride, context) {
    const isRef = Boolean(effectiveStyleRef) && typeof effectiveStyleRef === 'object';
    const registry = isRef
      ? getRegistry(sourceRegistryResolver, effectiveStyleRef.sourceRegistryId)
      : null;
    if (isRef && (!registry || typeof registry.get !== 'function')) {
      // 无法解析时沿用原路径抛出同一错误。
      resolveSourceStyle(effectiveStyleRef, sourceRegistryResolver);
    }
    let byRef = outputStyleCache.get(registry);
    if (!byRef) {
      byRef = new Map();
      outputStyleCache.set(registry, byRef);
    }
    const styleRefKey = isRef ? effectiveStyleRef.styleRef : null;
    const key = numFmtOverride ? `${styleRefKey}\u0000${numFmtOverride}` : styleRefKey;
    if (byRef.has(key)) return byRef.get(key);
    const sourceStyle = isRef
      ? resolveSourceStyle(effectiveStyleRef, sourceRegistryResolver)
      : {};
    const finalStyle = numFmtOverride ? { ...sourceStyle, numFmt: numFmtOverride } : sourceStyle;
    const outputStyle = registerOutputStyle(finalStyle, context);
    byRef.set(key, outputStyle);
    return outputStyle;
  }

  // ExcelJS 按样式对象身份（WeakMap）复用 styleId；每个单元格各持一份新对象时每格都要
  // 重新渲染字体/边框/填充 XML 去重。输出样式五个组成部分齐全时，单元格最终样式与行/列
  // 样式无关（applyExcelJsStyle 会全部覆盖，行列样式不含 protection），可共享同一对象。
  const sharedCellStyles = new WeakMap();
  function sharedCellStyleFor(outputStyle) {
    if (!outputStyle || typeof outputStyle !== 'object') return null;
    if (sharedCellStyles.has(outputStyle)) return sharedCellStyles.get(outputStyle);
    const style = {};
    applyExcelJsStyle(style, outputStyle);
    const complete = Boolean(style.numFmt && style.font && style.fill && style.border && style.alignment);
    const shared = complete ? style : null;
    sharedCellStyles.set(outputStyle, shared);
    return shared;
  }

  // 直接写行时按列记住上一行用的样式：来源样式引用（读取器按样式共用同一个对象）与数字格式都没变就直接复用，不再查表。
  const lastStyles = [];
  function directStyleFor(column, effectiveStyleRef, numFmtOverride, context) {
    const last = lastStyles[column];
    if (last !== undefined && last.styleRef === effectiveStyleRef && last.numFmtOverride === numFmtOverride) return last;
    const style = sharedCellStyleFor(cachedOutputStyle(effectiveStyleRef, numFmtOverride, context));
    if (!style) return null;
    const entry = { styleRef: effectiveStyleRef, numFmtOverride, style, styleId: -1 };
    lastStyles[column] = entry;
    return entry;
  }
  function styleIdOf(entry) {
    if (entry.styleId < 0) entry.styleId = writer.styles.addStyleModel(entry.style);
    return entry.styleId;
  }

  // 先校验首个 Sheet 提交前必需的表头行/表头单元格/列样式预算，再创建文件流；预算失败时 generation path
  // 尚未被触碰，避免构造函数抛错后留下无法由调用方 abort 的半开 stream。
  const headerRowStyleRef = headerRow && (headerRow.rowStyleRef || headerRow.effectiveStyleRef);
  if (headerRow && headerRow.customFormat && headerRowStyleRef) {
    registerOutputStyle(
      resolveSourceStyle(headerRowStyleRef, sourceRegistryResolver),
      headerRow
    );
  }
  for (const sourceCell of rawHeaderCells) {
    if (!sourceCell || !sourceCell.effectiveStyleRef) continue;
    registerOutputStyle(
      resolveSourceStyle(sourceCell.effectiveStyleRef, sourceRegistryResolver),
      sourceCell
    );
  }
  const layoutRanges = layoutBaseline && Array.isArray(layoutBaseline.columnRanges)
    ? layoutBaseline.columnRanges
    : (layoutBaseline && Array.isArray(layoutBaseline.columns) ? layoutBaseline.columns : []);
  for (const range of layoutRanges) {
    if (!range || !range.effectiveStyleRef) continue;
    registerOutputStyle(
      resolveSourceStyle(range.effectiveStyleRef, sourceRegistryResolver),
      range
    );
  }

  // 私有兼容契约必须在创建文件流前完成；安装失败时不得留下半文件或打开句柄。
  if (layoutBaseline && layoutBaseline.defaultRowHidden === true) {
    installExcelJsZeroHeightSupport();
  }
  // 表头每个 Sheet 写一次，同样是同步写出的一整行：在创建输出流之前按同一上限核对。
  if (rowCharLimit !== Infinity) {
    let headerChars = 0;
    for (let columnIndex = 0; columnIndex < outputHeaders.length; columnIndex += 1) {
      const header = outputHeaders[columnIndex];
      if (typeof header !== 'string') continue;
      headerChars += header.length;
      if (headerChars > rowCharLimit) {
        const sourceCell = headerCellsByColumn.get(columnIndex) || {};
        throw Object.assign(new ToolboxOutputValidationError(
          '单行内容超过工具箱的写出上限，无法生成输出',
          [
            `单行文本上限：${rowCharLimit} 字符`,
            `来源：${sourceCell.sourceFile || (headerRow && headerRow.sourceFile) || '（未知）'}`,
            `Sheet：${sourceCell.sourceSheet || (headerRow && headerRow.sourceSheet) || '（未知）'}`,
            `位置：表头第 ${columnIndex + 1} 列`
          ]
        ), { code: 'TOOLBOX_OUTPUT_ROW_LIMIT' });
      }
    }
  }
  const workbookOptions = { filename: savePath, useStyles: true, useSharedStrings: false };
  let writer;
  let flow = null;
  if (segmentedOutput) {
    ({ writer, flow } = createSegmentedWorkbookWriter(ExcelJS.stream.xlsx.WorkbookWriter, { ...workbookOptions, onWriteFailure }));
  } else {
    writer = new ExcelJS.stream.xlsx.WorkbookWriter(workbookOptions);
    if (boundedOutput || outputBackpressure) {
      flow = installBoundedWorkbookStreams(writer, {
        maxInFlightBytes: memoryConfig ? memoryConfig.maxInFlightBytes : 8 * 1024 ** 2,
        maxSingleRecordBytes: memoryConfig ? memoryConfig.maxSingleRecordBytes : 4 * 1024 ** 2,
        rejectOverBudget: !!boundedOutput,
        // 逐行等待的有界模式保持逐条转交（预算按单条计）；只计量的模式把逐行文本攒成块再交给压缩。
        coalesceChars: boundedOutput ? 0 : 64 * 1024
      });
    }
  }
  writer.lastModifiedBy = WATERMARK_AUTHOR;
  let flowStats = null;

  let sheetIndex = 1;
  let worksheet = createSheetAndHeader({
    writer,
    sheetName: sheetBaseName,
    normalizedHeaders: outputHeaders,
    rawHeaderCells,
    headerRow,
    layoutBaseline,
    sourceRegistryResolver,
    registerOutputStyle
  });
  let currentSheetDataRows = 0;
  let dataRowCount = 0;
  let state = 'open';

  function addPage() {
    worksheet.commit();
    sheetIndex += 1;
    worksheet = createSheetAndHeader({
      writer,
      sheetName: `${sheetBaseName}(${sheetIndex})`,
      normalizedHeaders: outputHeaders,
      rawHeaderCells,
      headerRow,
      layoutBaseline,
      sourceRegistryResolver,
      registerOutputStyle
    });
    currentSheetDataRows = 0;
  }

  // 直接写出一行的文字；这一行不支持时返回 false，改走 ExcelJS。顺序与 ExcelJS 路径相同：先登记行样式与各格样式（预算按这个
  //   顺序检查），写出时再按「行样式 → 各格」取编号；既没有内容也没有行高的行不写出、不取编号，行号照样占用。
  function emitRowXml(sourceRow) {
    const projected = rowProjector.project(sourceRow);
    if (!projected.supported) return false;
    const rowStyleRef = sourceRow && (sourceRow.rowStyleRef || sourceRow.effectiveStyleRef);
    const rowStyle = sourceRow && sourceRow.customFormat && rowStyleRef
      ? directStyleFor(0, rowStyleRef, null, sourceRow)
      : NO_ROW_STYLE;
    if (!rowStyle) return false;
    const { cells, columns, numFmtOverrides } = projected;
    const styles = new Array(cells.length);
    for (let index = 0; index < cells.length; index += 1) {
      const style = directStyleFor(columns[index], cells[index].effectiveStyleRef || null, numFmtOverrides[index], cells[index]);
      if (!style) return false;
      styles[index] = style;
    }
    const rowNumber = worksheet._rowZero;
    if (projected.hasValues || projected.height) {
      const rowStyleId = styleIdOf(rowStyle);
      for (let index = 0; index < styles.length; index += 1) styles[index] = styleIdOf(styles[index]);
      worksheet.stream.write(renderRowXml(projected, rowNumber, rowStyleId, styles));
    }
    worksheet._rowZero = rowNumber + 1;
    return true;
  }

  function emitRow(sourceRow) {
    if (state !== 'open') throw new Error(`工具箱输出已结束：${savePath}`);
    if (currentSheetDataRows >= maxRowsPerSheet) addPage();
    if (rowProjector && emitRowXml(sourceRow)) {
      currentSheetDataRows += 1;
      dataRowCount += 1;
      return;
    }

    const sourceCells = sourceRow && Array.isArray(sourceRow.cells) ? sourceRow.cells : [];
    let highestColumnIndex = -1;
    for (let index = 0; index < sourceCells.length; index += 1) {
      const sourceCell = sourceCells[index];
      if (!sourceCell) continue;
      const columnIndex = Number.isInteger(sourceCell.columnIndex) ? sourceCell.columnIndex : index;
      highestColumnIndex = Math.max(highestColumnIndex, columnIndex);
    }
    const width = Math.max(normalizedHeaders.length, highestColumnIndex + 1);
    const values = new Array(width);
    // ExcelJS 的 addRow 以「数组有没有 0 号元素」判断下标从 0 还是从 1 起算：来源行第一列没有单元格时
    //   values[0] 是空洞，整行会被当成从 1 起算而左移一列。显式占住 0 号位（undefined 不会生成单元格）。
    if (width > 0) values[0] = undefined;
    // 本行投影结果用三个局部数组记录（不为每个单元格分配记录对象）；随本次调用结束释放，
    // 不跨行持有已写出的单元格。
    const projectedColumns = [];
    const projectedCells = [];
    const projectedNumFmtOverrides = [];
    let rowChars = 0;
    for (let index = 0; index < sourceCells.length; index += 1) {
      const cell = sourceCells[index];
      if (!cell) continue;
      const columnIndex = Number.isInteger(cell.columnIndex) ? cell.columnIndex : index;
      const projection = projectCell(cell, warningCollector);
      const outputValue = prepareOutputValue(
        projection ? projection.value : null,
        cell
      );
      values[columnIndex] = outputValue;
      if (typeof outputValue === 'string') {
        rowChars += outputValue.length;
        // 在交给 ExcelJS 拼出整行 XML 之前拒绝：超限的行不进入输出流。
        if (rowChars > rowCharLimit) throw rowCharLimitError(rowCharLimit, cell);
      }
      projectedColumns.push(columnIndex);
      projectedCells.push(cell);
      projectedNumFmtOverrides.push(projection ? projection.numFmtOverride : undefined);
    }

    const outputRow = worksheet.addRow(values);
    applyRowMetadata(outputRow, sourceRow);
    const rowStyleRef = sourceRow && (sourceRow.rowStyleRef || sourceRow.effectiveStyleRef);
    if (sourceRow && sourceRow.customFormat && rowStyleRef) {
      applyExcelJsStyle(outputRow, cachedOutputStyle(rowStyleRef, null, sourceRow));
    } else {
      // 没有行样式时内容与 ExcelJS 新建行的空样式 {} 相同；换成同一个冻结空对象，提交时
      // addStyleModel 的身份缓存即可命中，不再每行重新登记一次空样式（样式编号与登记顺序不变）。
      outputRow.style = EMPTY_ROW_STYLE;
    }
    for (let index = 0; index < projectedCells.length; index += 1) {
      const cell = projectedCells[index];
      const targetCell = outputRow.getCell(projectedColumns[index] + 1);
      const outputStyle = cachedOutputStyle(
        cell.effectiveStyleRef || null,
        projectedNumFmtOverrides[index],
        cell
      );
      const sharedStyle = sharedCellStyleFor(outputStyle);
      if (sharedStyle) targetCell.style = sharedStyle;
      else applyExcelJsStyle(targetCell, outputStyle);
    }
    outputRow.commit();
    currentSheetDataRows += 1;
    dataRowCount += 1;
  }

  // 给接下来的 count 个数据行占位：分页规则同 emitRow，每一段给出起始行号、行数，以及用来填入内容的 slot。
  function reserveRows(count) {
    if (state !== 'open') throw new Error(`工具箱输出已结束：${savePath}`);
    if (!segmentedOutput) throw new Error('工具箱输出未启用分段写出');
    if (flow.failure) throw flow.failure;
    const segments = [];
    for (let left = count; left > 0;) {
      if (currentSheetDataRows >= maxRowsPerSheet) addPage();
      const taken = Math.min(left, maxRowsPerSheet - currentSheetDataRows);
      segments.push({ startRow: worksheet._rowZero, rowCount: taken, slot: worksheet.stream.reserve() });
      worksheet._rowZero += taken;
      currentSheetDataRows += taken;
      dataRowCount += taken;
      left -= taken;
    }
    return segments;
  }

  return {
    emitRow,
    // 分段写出时逐个登记用到的来源样式，再按写出的先后取编号；登记顺序、预算与报错同 emitRow。
    //   返回交给 styleNumber 的样式；样式不完整、不能直接写成行文字时返回 null。
    registerSourceStyle(styleRef, numFmtOverride, context) {
      return sharedCellStyleFor(cachedOutputStyle(styleRef, numFmtOverride, context));
    },
    styleNumber(style) { return writer.styles.addStyleModel(style); },
    reserveRows,
    async emitRowAsync(row) {
      if (flow) await flow.drain();
      emitRow(row);
      if (flow) await flow.drain();
      checkExecutionMemory(memoryConfig);
    },
    get bufferStats() { return flow ? flow.snapshot() : flowStats; },
    // 已交给输出流、尚未被压缩与落盘取走的字节数；未启用计量时恒为 0。
    get pendingOutputBytes() { return flow ? flow.snapshot().pendingBytes : 0; },
    async waitOutputBelow(limitBytes) {
      if (flow) await flow.waitBelow(limitBytes);
    },
    get dataRowCount() {
      return dataRowCount;
    },
    get sheetCount() {
      return sheetIndex;
    },
    async commitAndValidate() {
      if (state !== 'open') throw new Error(`工具箱输出已结束：${savePath}`);
      state = 'committing';
      try {
        worksheet.commit();
        const auxiliarySheetNames = appendAuxiliarySheets();
        await writer.commit();
        const registryStats = typeof outputRegistry.stats === 'function' ? outputRegistry.stats() : {};
        const projectedStyleCounts = registryStats.projectedFinalCounts || registryStats.counts || {};
        // commit 结束后先关闭文件、解除 writer/样式注册表引用，再构造 validator。
        await releaseWriter();
        const validation = await validateGeneratedWorkbook(
          savePath,
          budgets,
          projectedStyleCounts,
          {
            sheetCount: sheetIndex,
            dataRowCount,
            normalizedHeaders,
            auxiliarySheetNames
          },
          {
            memoryConfig,
            ...(privateDirectory ? { readerOptions: toolboxReaderOptions(memoryConfig, privateDirectory) } : {}),
            ...(scanSheet ? { scanSheet: (sheetIndex) => scanSheet(savePath, sheetIndex) } : {}),
            ...(onSheetVerified ? { onSheetVerified } : {})
          }
        );
        state = 'committed';
        return {
          outputId,
          sourcePath: savePath,
          generationPath: savePath,
          filePath: savePath,
          dataRowCount,
          sheetCount: sheetIndex,
          warningSummary: warningCollector.summary(),
          styleStats: {
            ...registryStats,
            actualCounts: validation.actualStyleCounts
          },
          byteSize: validation.byteSize,
          sha256: validation.sha256
        };
      } catch (error) {
        state = 'failed';
        throw error;
      }
    },
    async release() {
      if (state !== 'committed') throw new Error('工具箱输出尚未完成校验，不能释放');
      await releaseWriter();
    },
    async abort() {
      if (state === 'aborted') return;
      const previous = state;
      state = 'aborted';
      if (flow) flow.abort();
      if (previous !== 'committed') await closeWorkbookOutputStream(writer);
      writer = null;
      worksheet = null;
      outputRegistry = null;
      outputStyleCache.clear();
      flow = null;
      await removeFileWithRetry(savePath);
    }
  };

  // 附加 Sheet 在明细全部写完后才有内容，只能最后追加；ExcelJS 按 _worksheets 的数组顺序生成工作簿清单与关系，
  //   把它们挪到数组前面即排在明细之前（Sheet 文件名与 id 不变）。依赖的私有字段与本文件其余部分一样以 ExcelJS 4.4.0 为准。
  function appendAuxiliarySheets() {
    if (typeof auxiliarySheets !== 'function') return [];
    const sheets = auxiliarySheets();
    if (!Array.isArray(sheets) || sheets.length === 0) return [];
    if (require('exceljs/package.json').version !== '4.4.0' || !Array.isArray(writer._worksheets)) {
      throw new ToolboxOutputValidationError('ExcelJS 版本变化，需要重新验证附加 Sheet 的写出');
    }
    const detailSheets = writer._worksheets.filter(Boolean);
    const usedNames = new Set(detailSheets.map((sheet) => String(sheet.name).toLowerCase()));
    const added = [];
    for (const sheet of sheets) {
      const name = sanitizeSheetName(sheet && sheet.name);
      if (usedNames.has(name.toLowerCase())) {
        throw new ToolboxOutputValidationError('附加 Sheet 名称与已有 Sheet 重复', [`名称：${name}`]);
      }
      usedNames.add(name.toLowerCase());
      const auxiliary = writer.addWorksheet(name);
      for (const values of (Array.isArray(sheet.rows) ? sheet.rows : [])) {
        const outputRow = auxiliary.addRow(values.map((value) => (
          value == null ? null : prepareOutputValue(value, { sourceSheet: name })
        )));
        outputRow.style = EMPTY_ROW_STYLE;
        outputRow.commit();
      }
      auxiliary.commit();
      added.push(auxiliary);
    }
    writer._worksheets = [...added, ...detailSheets];
    return added.map((sheet) => sheet.name);
  }

  async function releaseWriter() {
      if (!writer) return;
      const stream = writer.stream;
      if (stream && !stream.closed) {
        await new Promise((resolve, reject) => {
          const cleanup = () => {
            clearTimeout(timer);
            stream.removeListener('close', closed);
            stream.removeListener('error', failed);
          };
          const closed = () => { cleanup(); resolve(); };
          const failed = (error) => { cleanup(); reject(error); };
          const timer = setTimeout(() => failed(new Error('工具箱输出流未能关闭')), 5000);
          stream.once('close', closed);
          stream.once('error', failed);
          // commit 已完成，关闭文件句柄不会截断尚未提交的数据。
          stream.destroy();
        });
      }
      worksheet = null;
      writer = null;
      outputRegistry = null;
      // 输出样式缓存引用来源注册表与样式对象；写出结束后与 writer 一同释放。
      outputStyleCache.clear();
      flowStats = flow ? flow.snapshot() : null;
      flow = null;
  }
}

async function writeToolboxRows({
  writeRows,
  ...options
}) {
  const output = createToolboxOutputWriter(options);
  try {
    await writeRows(output.emitRow);
    return await output.commitAndValidate();
  } catch (error) {
    try {
      await output.abort();
    } catch (cleanupError) {
      const finalError = error && typeof error === 'object' ? error : new Error(String(error));
      finalError.detailLines = [
        ...(Array.isArray(finalError.detailLines) ? finalError.detailLines : []),
        `清理临时产物失败：${cleanupError.message || cleanupError}`
      ];
      finalError.preserveTemporaryFiles = true;
      throw finalError;
    }
    throw error;
  }
}

module.exports = {
  DEFAULT_STYLE_BUDGETS,
  MAX_DATA_ROWS_PER_SHEET,
  OUTPUT_BACKPRESSURE_HIGH_WATER_BYTES,
  OUTPUT_BACKPRESSURE_LOW_WATER_BYTES,
  OUTPUT_BACKPRESSURE_MAX_ROW_CHARS,
  WARNING_SAMPLE_LIMIT,
  ToolboxOutputValidationError,
  applyExcelJsStyle,
  applyRowMetadata,
  applySheetLayout,
  countStyleComponents,
  createFallbackOutputRegistry,
  createOutputBackpressureHook,
  createRowProjector,
  createToolboxOutputWriter,
  createToolboxWarningCollector,
  defaultProjectCell,
  resolveSourceStyle,
  sanitizeSheetName,
  scanGeneratedSheet,
  sheetPropertiesFromLayout,
  sha256File,
  stripNullish,
  validateGeneratedWorkbook,
  writeToolboxRows
};
