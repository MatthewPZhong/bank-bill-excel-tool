// 流式 xlsx 读取器（自研）
// 解决 Electron utilityProcess 子进程 ~1GB 内存上限问题：
// ExcelJS readFile 对 30 万行 × 31 列文件内存峰值 >1GB，必 OOM；
// sheet 行边解压边扫描；ZIP Buffer 和共享字符串表仍全量加载。
// maxRows 只限制行扫描，不能限制完整 ZIP/SST 的内存。
//
// 假设（已 probe 用户样本 2602/2603 确认）：
// 1. 31 列固定宽度；
// 2. cell type 仅两种：`inlineStr`（<is><t>值</t></is>）和 `n`（<v>数字</v>）；
// 3. 日期字段（billDate / valueDate / finish_time 等）以 inline-string ISO 文本存储，无 Excel serial；
// 4. styles.xml 里 numFmtId 全为 0（General），无需查样式表。
//
// 若未来样本出现 t="s"（shared string）、t="d"、t="b"、t="e" 或 Excel serial 日期，
// 需扩展 parseCellFromBody；当前降级为空字符串，不会崩。

const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');
const JSZip = require('jszip');
// v3.0.4 块 A · A1：JSZip loadAsync 前的入口尺寸预检（≥2^31 抛明确中文错误，预检自身失败 fail-open）。
const { assertXlsxEntriesUnderLimit } = require('./entry-size-preflight');

function lettersToIndex(letters) {
  let n = 0;
  for (let i = 0; i < letters.length; i++) {
    n = n * 26 + (letters.charCodeAt(i) - 64);
  }
  return n - 1;
}

function xmlUnescape(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(/&(amp|lt|gt|quot|apos|#x?[0-9A-Fa-f]+);/g, (_m, e) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    if (e[0] === '#') {
      const code = e.startsWith('#x') ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return String.fromCodePoint(code);
    }
    return '';
  });
}

// 正则：匹配单个 <c ...>...</c> 或自闭合 <c .../>；attrs 任意顺序后再独立提取 r/t。
// 🔴 资金红线（v2.1.12 codex review Critical 修复）：旧版写死 `<c\s+r="..."` 要求 r 是**第一个**属性，
//   但 OOXML 不保证属性顺序——合法单元格如 `<c s="2" r="N2"><v>123.45</v></c>`（s 在 r 前）会被漏读，
//   若漏的是「对账金额」列 → 后续按空值计 0 → 少算发生额 + 错期末 OP（不报错的静默资金事故）。
//   改为：先匹配整个 <c> 标签取 attrs（分支1 自闭合 / 分支2 带 body），再用 CELL_R_RE/extractTypeFromAttrs
//   从 attrs 任意位置提取 r、t，不依赖属性顺序。
// OOXML 文本转义 _xHHHH_ 还原为对应字符（Excel 与 SheetJS 读取时的口径；字面下划线写成 _x005F_）。
//   只在调用方要求时（decodeTextEscapes）用：工具箱大文件通道的写出端（excel-text.js，B140）尚未转义字面 _xHHHH_，
//   其读写目前按原文往返，单独还原会使字面 _xHHHH_ 写出后被 Excel 读成别的字符
function decodeOoxmlTextEscapes(value) {
  if (typeof value !== 'string' || value.indexOf('_x') < 0 && value.indexOf('_X') < 0) return value;
  return value.replace(TEXT_ESCAPE_RE, (_match, hex) => String.fromCharCode(parseInt(hex, 16)));
}

const TEXT_ESCAPE_RE = /_[xX]([0-9A-Fa-f]{4})_/g;

// 还原后无法确认原值的单元格文本（只在 decodeTextEscapes 时出现）；value 为先拼接各 <t> 段再还原的结果（与 SheetJS 相同）
class UnverifiableCellText {
  constructor(value) {
    this.value = value;
  }
}

// 还原了转义的单元格文本（只在 decodeTextEscapes 时出现）：Excel、SheetJS 还原，ExcelJS 等按字面读写，不同写出端写出的同一段
//   原文可能表示不同的值，按键幂等写入的键列据此不能确认原值（Codex 第十八轮 P1）。trimSensitive：还原出的空白落在首尾，
//   调用方去掉首尾空白时「TX_x000D_」与「TX」读成同一个值（第十七轮 P1）。值照常给出，另行标出列下标，由调用方决定是否拒绝
class DecodedCellText {
  constructor(value, trimSensitive) {
    this.value = value;
    this.trimSensitive = trimSensitive;
  }
}

function cellTextValue(cell) {
  return cell instanceof UnverifiableCellText || cell instanceof DecodedCellText ? cell.value : cell;
}

// 一格文本按 OOXML 转义还原（runs：各 <t> 段经 XML 实体还原后的文本）。以下情形两种读取方式或与 Excel 显示的值不一致，
//   返回 UnverifiableCellText 由调用方决定是否拒绝（Codex 第七轮 P1 ×3）：
//   - 转义由相邻 <t> 段拼成：Excel 按段还原（原样显示），SheetJS 与此处先拼接再还原，不同的原值会读成同一个值；
//   - 转义表示非 ASCII 字符：SheetJS 对公式字符串（t="str"）还原后再按 UTF-8 解码，读成「�」等，与此处不同
//     （Excel 写出时不把非 ASCII 字符写成转义，只有手工生成的文件会这样）；
//   - 还原后含未配对的代理项：写入数据库时被替换为同一个字符，不同的值落成同一个键；
//   - 大写 X 的转义（_XHHHH_）：SheetJS 与此处还原，XlsxWriter、openpyxl 等按字面保存与读取，「TX_X0041_」与「TXA」
//     会读成同一个键（Codex 第十四轮 P1）；
//   - 表示可打印字符的转义（如 _x004a_）：Excel 写出端只把控制字符写成转义、只在字面「_xHHHH」前把下划线写成 _x005F_，
//     不会这样写；ExcelJS 等不转义的写出端会把字面「TX_x004a_」原样写出，Excel 与 SheetJS 读成「TXJ」，ExcelJS 读回原文，
//     与另一笔「TXJ」会落成同一个键（Codex 第十五轮 P1）。只还原控制字符（含 DEL，第十六轮 P2），以及在同一文本段内后接
//     「x + 4 位十六进制」、起保护作用的 _x005F_：保护目标在下一个富文本段时，Excel 按段还原、ExcelJS 读回原文，两者不同
//     （第十六轮 P1）。按从左到右的还原顺序判断，被 _x005F_ 保护的字面「_X0041_」「_x0041_」不受影响。
const ESCAPE_PROTECTED_TAIL_RE = /^[xX][0-9A-Fa-f]{4}/;
function isExcelWrittenEscape(match, run) {
  if (match[0][1] !== 'x') return false;
  const code = parseInt(match[1], 16);
  if (code < 0x20 || code === 0x7F) return true;
  return code === 0x5F && ESCAPE_PROTECTED_TAIL_RE.test(run.slice(match.index + match[0].length));
}

function decodeCellTextRuns(runs) {
  const joined = runs.join('');
  const value = decodeOoxmlTextEscapes(joined);
  const consistent = value.isWellFormed() && (value === joined || (
    runs.map(decodeOoxmlTextEscapes).join('') === value
    && runs.every((run) => Array.from(run.matchAll(TEXT_ESCAPE_RE)).every((match) => isExcelWrittenEscape(match, run)))
  ));
  if (!consistent) return new UnverifiableCellText(value);
  if (value === joined) return value;
  return new DecodedCellText(value, value.trim() !== decodeOoxmlTextEscapes(joined.trim()));
}

// decode 时文本段内出现标记（CDATA、注释等）也按无法确认原值处理：此处的 XML 实体还原不区分 CDATA 与字面文本，
//   SheetJS 对 CDATA 按字面保留、富文本段内的 CDATA 直接丢弃，不同的原值可能读成同一个值（Codex 第八轮 P1）；
//   原始回车同样如此：XML 解析（Excel）把它规范为换行，此处与 SheetJS 保留为回车，与 _x000D_ 读成同一个值（Codex 第九轮 P1）
function textOf(runs, decode) {
  if (!decode) return xmlUnescape(runs.join(''));
  if (runs.some((run) => run.includes('<') || run.includes('\r'))) {
    return new UnverifiableCellText(decodeOoxmlTextEscapes(xmlUnescape(runs.join(''))));
  }
  return decodeCellTextRuns(runs.map(xmlUnescape));
}

// 字符引用（&#…;）表示非 ASCII 字符：SheetJS 对公式字符串（t="str"）还原后再按 UTF-8 解码，读成「�」等，与此处不同（Codex 第九轮 P2）
const CHAR_REFERENCE_RE = /&#(x[0-9A-Fa-f]+|\d+);/g;
function hasNonAsciiCharReference(raw) {
  return Array.from(raw.matchAll(CHAR_REFERENCE_RE))
    .some((match) => (match[1][0] === 'x' ? parseInt(match[1].slice(1), 16) : parseInt(match[1], 10)) >= 0x80);
}

// 行内出现注释、CDATA、处理指令、带命名空间前缀的元素，或单元格缺少 r（坐标）时，按坐标逐格读取与 SheetJS 的结果不能对应
//   （注释中的单元格被读出、带前缀或缺坐标的单元格被跳过），该行各列都按无法确认原值处理（Codex 第九轮）
const ROW_NONCANONICAL_RE = /<!--|<!\[CDATA\[|<\?|<\/?[A-Za-z_][\w.-]*:/;
const CELL_TAG_RE = /<c\b([^>]*?)\/?>/g;
function isRowNonCanonical(rowXml) {
  if (ROW_NONCANONICAL_RE.test(rowXml)) return true;
  CELL_TAG_RE.lastIndex = 0;
  let m;
  while ((m = CELL_TAG_RE.exec(rowXml))) {
    if (!CELL_R_RE.test(m[1])) return true;
  }
  return false;
}

const RPH_RE = /<rPh\b[^>]*>[\s\S]*?<\/rPh>/g;
const PREFIXED_STRING_ITEM_RE = /<[A-Za-z_][\w.-]*:si[\s/>]/;
const PREFIXED_ELEMENT_RE = /<\/?[A-Za-z_][\w.-]*:/;
const PLAIN_TEXT_START_RE = /^\s*<t[\s/>]/;
const RICH_RUN_RE = /<r>/;

// 共享字符串 <si> 与内联字符串 <is> 的正文。decode 时与 SheetJS（parse_si）同口径，只接受 Excel 写出的规范结构：
//   注音（<rPh>，日文输入法生成）不计入正文（Codex 第八轮 P1）；纯文本形式只取唯一的 <t>，富文本形式拼接各段 <t>；
//   多个纯文本 <t>、既非纯文本也非富文本却含 <t>、带命名空间前缀的元素、注释（其中的 <t> 会被取出，Codex 第九轮 P1）、
//   CDATA 与处理指令按无法确认原值处理（两种读取方式结果不同）
function stringItemText(inner, decode) {
  const source = decode ? inner.replace(RPH_RE, '') : inner;
  T_CONTENT_RE.lastIndex = 0;
  const parts = [];
  let m;
  while ((m = T_CONTENT_RE.exec(source))) parts.push(m[1]);
  if (!decode) return textOf(parts, false);
  const plain = PLAIN_TEXT_START_RE.test(inner);
  const canonical = !PREFIXED_ELEMENT_RE.test(inner) && !/<!--|<!\[CDATA\[|<\?/.test(inner)
    && (plain ? parts.length <= 1 : (RICH_RUN_RE.test(inner) || parts.length === 0));
  const text = textOf(parts, true);
  if (canonical) return text;
  return text instanceof UnverifiableCellText ? text : new UnverifiableCellText(cellTextValue(text));
}

const CELL_OPEN_RE = /<c\b([^>]*?)\/>|<c\b([^>]*?)>([\s\S]*?)<\/c>/g;
const CELL_R_RE = /\br="([A-Z]+)\d+"/;   // 从 attrs 提取列字母（r 可在任意位置）
const T_CONTENT_RE = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
// v3.0.8 BUG3 修复：旧版 /<v>...<\/v>/ 要求 <v> 是**裸标签**，但 SheetJS / Excel 写「含首尾空格的字符串」
//   会输出 `<c t="str"><v xml:space="preserve"> A </v></c>`（<v> 带 xml:space 属性）→ 旧正则不匹配 →
//   该单元格被静默读成空串（工具箱合表/拆表读任意用户表头/数据时表头首格丢字、值丢失）。
//   改为容忍 <v> 任意属性（与 T_CONTENT_RE 同款 `(?:\s[^>]*)?`）；裸 <v> 仍匹配，向后兼容。
const V_CONTENT_RE = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/;

function extractTypeFromAttrs(attrs) {
  if (!attrs) return '';
  const m = attrs.match(/\st="([^"]+)"/);
  return m ? m[1] : '';
}

// 解析单行 XML → 31 列字符串数组
function parseRowXml(rowXml, colCount, sharedStrings, decode = false) {
  const cells = new Array(colCount).fill('');
  CELL_OPEN_RE.lastIndex = 0;
  let m;
  while ((m = CELL_OPEN_RE.exec(rowXml))) {
    // 两种匹配分支：自闭合 <c .../>（m[1]=attrs）vs 带 body <c ...>body</c>（m[2]=attrs, m[3]=body）
    const selfClose = m[1] !== undefined;
    const attrs = selfClose ? m[1] : m[2];
    const body = selfClose ? '' : m[3];
    // 从 attrs 独立提取 r（列字母），不依赖属性顺序（🔴资金红线，见 CELL_OPEN_RE 注释）
    const rm = attrs.match(CELL_R_RE);
    if (!rm) continue;   // 无 r 属性（极罕见，非标准）→ 跳过
    const colIdx = lettersToIndex(rm[1]);
    if (colIdx < 0 || colIdx >= colCount) continue;

    if (selfClose || body === '') {
      cells[colIdx] = '';
      continue;
    }

    const type = extractTypeFromAttrs(attrs);
    cells[colIdx] = parseCellBody(body, type, sharedStrings, decode);
  }
  return cells;
}

// decode：还原 OOXML 文本转义（见 decodeCellTextRuns）；共享字符串在读取 sharedStrings 时已按同一选项还原
function parseCellBody(body, type, sharedStrings, decode = false) {
  if (type === 'inlineStr') {
    if (decode) {
      // 与 SheetJS 同口径只读 <is> 内的正文；没有 <is> 却有 <t> 时两种读取方式不同
      const is = /<is>([\s\S]*?)<\/is>/.exec(body);
      if (is) return stringItemText(is[1], true);
      return /<t[\s/>]/.test(body) ? new UnverifiableCellText(stringItemText(body, false)) : '';
    }
    return stringItemText(body, false);
  }
  if (type === 'n' || type === '') {
    const v = V_CONTENT_RE.exec(body);
    if (!v) return '';
    // 对齐 ExcelJS 的 number 语义（String(Number(x))）：
    // - 样本里 <v>0.01</v> parseFloat → 0.01 → String → "0.01"（等价 XML 原文）
    // - xlsx writer 按最简形式序列化，此路径和 ExcelJS 行为一致
    const n = parseFloat(v[1]);
    if (!Number.isFinite(n)) return v[1];
    return String(n);
  }
  if (type === 's') {
    // shared string：<v> 是 sharedStrings 的整数索引
    const v = V_CONTENT_RE.exec(body);
    if (!v) return '';
    const idx = parseInt(v[1], 10);
    // 共享字符串表含带前缀的 <si>（被扫描跳过，后续索引错位）：所有共享字符串都无法确认原值（Codex 第九轮 P1）
    if (decode && sharedStrings && sharedStrings.unverifiable) {
      return new UnverifiableCellText(idx >= 0 && idx < sharedStrings.length ? String(cellTextValue(sharedStrings[idx])) : '');
    }
    if (!sharedStrings || idx < 0 || idx >= sharedStrings.length) return '';
    return sharedStrings[idx];
  }
  if (type === 'str') {
    // formula string
    const v = V_CONTENT_RE.exec(body);
    if (!v) return '';
    if (decode && hasNonAsciiCharReference(v[1])) return new UnverifiableCellText(decodeOoxmlTextEscapes(xmlUnescape(v[1])));
    return textOf([v[1]], decode);
  }
  if (type === 'b') {
    const v = V_CONTENT_RE.exec(body);
    return v ? (v[1] === '1' ? 'TRUE' : 'FALSE') : '';
  }
  // 'd' (ISO date string), 'e' (error), 其他未知 —— 降级取 <v> 或 <t> 首选
  const v = V_CONTENT_RE.exec(body);
  if (v) return textOf([v[1]], decode);
  T_CONTENT_RE.lastIndex = 0;
  const tm = T_CONTENT_RE.exec(body);
  return tm ? textOf([tm[1]], decode) : '';
}

// 流式读 sharedStrings.xml 到数组；不存在返回 null
async function readSharedStrings(zip, decode = false) {
  const entry = zip.file('xl/sharedStrings.xml');
  if (!entry) return null;

  return new Promise((resolve, reject) => {
    const stream = entry.nodeStream();
    const decoder = new StringDecoder('utf8');
    let pending = '';
    const strings = [];
    const notePrefixed = () => {
      if (decode && PREFIXED_STRING_ITEM_RE.test(pending)) strings.unverifiable = true;
    };

    stream.on('data', (chunk) => {
      try {
        pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        notePrefixed();
        // 逐个提取 <si>...</si>
        while (true) {
          const siStart = pending.indexOf('<si>');
          if (siStart < 0) {
            // 兼容 <si 带属性（极少见）
            const siStart2 = pending.indexOf('<si ');
            if (siStart2 < 0) {
              // 保留缓冲少量前缀（防 <si 开标签、带前缀的 <x:si 跨 chunk）
              if (pending.length > 64) pending = pending.slice(-64);
              break;
            }
            const gt = pending.indexOf('>', siStart2);
            if (gt < 0) break;
            const siEnd2 = pending.indexOf('</si>', gt);
            if (siEnd2 < 0) { pending = pending.slice(siStart2); break; }
            const inner = pending.slice(gt + 1, siEnd2);
            pending = pending.slice(siEnd2 + 5);
            strings.push(siInnerToText(inner, decode));
            continue;
          }
          const siEnd = pending.indexOf('</si>', siStart);
          if (siEnd < 0) { pending = pending.slice(siStart); break; }
          const inner = pending.slice(siStart + 4, siEnd);
          pending = pending.slice(siEnd + 5);
          strings.push(siInnerToText(inner, decode));
        }
      } catch (err) {
        try { stream.destroy(); } catch (_e) { /* ignore */ }
        reject(err);
      }
    });
    stream.on('end', () => {
      pending += decoder.end();
      notePrefixed();
      // 最后再扫一遍剩余的 <si>
      while (true) {
        const siStart = pending.indexOf('<si>');
        if (siStart < 0) break;
        const siEnd = pending.indexOf('</si>', siStart);
        if (siEnd < 0) break;
        const inner = pending.slice(siStart + 4, siEnd);
        pending = pending.slice(siEnd + 5);
        strings.push(siInnerToText(inner, decode));
      }
      resolve(strings);
    });
    stream.on('error', reject);
  });
}

function siInnerToText(inner, decode = false) {
  // 单 <si> 可能：纯 <t>文本</t> | 富文本 <r>...<t>X</t>...</r><r>...<t>Y</t></r>
  // 不还原时所有 <t>...</t> 拼接（无论嵌在 <r> 内外，既有行为）；还原时见 stringItemText
  return stringItemText(inner, decode);
}

// 主入口：流式读取 xlsx 的 sheet1.xml，逐行回调
// onRow(cells: string[31], rowIdx: 1-based): void
// 返回 { rowCount }（含表头）
// 选项扩展（向后兼容）：
//   maxRows  可选「读够即停」上限——读到第 maxRows 行后立即 destroy stream 并 resolve，
//            用于「只需文件头部前 N 行」的场景（如 detector 表头识别），只限制 sheet 行扫描。
//            在开始扫描前仍须完整读取 ZIP 和 SST，整体内存/耗时不受 maxRows 有界约束。
//            缺省（undefined/0/负数）= 不设上限，全量扫描（既有调用方行为 100% 不变）。
//   返回值新增 truncated：true 表示因 maxRows 提前终止（文件可能还有更多行），全量读时为 false。
//   decodeTextEscapes 可选（v3.2.22 B113）：为 true 时把单元格文本中的 OOXML 转义 _xHHHH_ 还原（与 SheetJS 读取同一口径；
//            本应用的 XLSX 写出端已把字面 _xHHHH_ 写成 _x005F_xHHHH_），回调另收第三个参数
//            { rowNumber, unverifiableColumns, escapedColumns, trimSensitiveColumns }：rowNumber 为工作表行号，
//            unverifiableColumns 为还原后无法确认原值的列下标（见 decodeCellTextRuns；这些格按 SheetJS 的结果给出），
//            escapedColumns 为还原了转义的列下标，trimSensitiveColumns 为其中还原出的空白落在首尾的列下标（见 DecodedCellText）。
//            缺省不还原（既有调用方行为不变）。
//   sheetEntryName 可选（release/v3.2.24）：要读取的 worksheet 在包内的路径，缺省 xl/worksheets/sheet1.xml（既有行为）。
//   singleSheetFallback 可选（release/v3.2.24）：为 true 且包内没有 sheetEntryName、只有一个 worksheet（如 ExcelJS 建两张表后删掉
//            第一张，剩下 sheet2.xml）时改读这一个。链接表流式入库、模板文件预检与类型识别都开启，三处读同一张表，含转义的
//            落库列照常整批拒绝（Codex 审查第 1、2 轮 P1）；缺省关闭（工具箱等既有调用方行为不变）。
const DEFAULT_SHEET_ENTRY_NAME = 'xl/worksheets/sheet1.xml';

async function readXlsxStreamed(filePath, onRowCallback, {
  colCount = 31, maxRows = 0, decodeTextEscapes = false, sheetEntryName = DEFAULT_SHEET_ENTRY_NAME, singleSheetFallback = false
} = {}) {
  let lastRowNumber = 0;
  const parseRow = (rowXml, rowIdx) => {
    const cells = parseRowXml(rowXml, colCount, sharedStrings, decodeTextEscapes);
    if (!decodeTextEscapes) return onRowCallback(cells, rowIdx);
    const nonCanonical = isRowNonCanonical(rowXml);
    const unverifiableColumns = [];
    const escapedColumns = [];
    const trimSensitiveColumns = [];
    cells.forEach((cell, index) => {
      if (cell instanceof DecodedCellText) {
        cells[index] = cell.value;
        escapedColumns.push(index);
        if (cell.trimSensitive) trimSensitiveColumns.push(index);
      }
      if (cell instanceof UnverifiableCellText) cells[index] = cell.value;
      if (nonCanonical || cell instanceof UnverifiableCellText) unverifiableColumns.push(index);
    });
    // 行号以单元格坐标为准（扫描器会把自闭合的空行与后一行切成同一段，Codex 第九轮 P3）；没有带坐标的单元格时取 <row r>
    //   （单双引号均可），省略时按上一行行号顺推（与 SheetJS 相同；Codex 第八轮 P3）
    const cellRow = /<c\b[^>]*?\sr="[A-Z]+(\d+)"/.exec(rowXml);
    const explicit = /^<row\b[^>]*?\sr=(?:"(\d+)"|'(\d+)')/.exec(rowXml);
    lastRowNumber = cellRow ? Number(cellRow[1]) : (explicit ? Number(explicit[1] || explicit[2]) : lastRowNumber + 1);
    return onRowCallback(cells, rowIdx, { rowNumber: lastRowNumber, unverifiableColumns, escapedColumns, trimSensitiveColumns });
  };
  // v3.0.4 块 A · A1：在 JSZip.loadAsync 之前预检 entry 解压尺寸（≥2^31 → 抛明确中文错误，
  //   不再让 JSZip 抛 `uncompressed data size mismatch` 天书）；预检自身失败时 fail-open 放行。
  //   PR#71 二轮 codex review（P2）：本 reader 硬编码只 inflate xl/worksheets/sheet1.xml（下方第一句）
  //   + xl/sharedStrings.xml（readSharedStrings），故只检这两者；其他未使用的 worksheet 即便超限也不会被
  //   inflate，不应误拒（sharedStrings 由预检恒检）。
  await assertXlsxEntriesUnderLimit(filePath, { sheetEntryNames: [sheetEntryName] });
  const buffer = await fs.promises.readFile(filePath);
  const zip = await JSZip.loadAsync(buffer);
  let sheetEntry = zip.file(sheetEntryName);
  if (!sheetEntry && singleSheetFallback) {
    const worksheetNames = Object.keys(zip.files).filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name));
    if (worksheetNames.length === 1) {
      await assertXlsxEntriesUnderLimit(filePath, { sheetEntryNames: worksheetNames });
      sheetEntry = zip.file(worksheetNames[0]);
    }
  }
  if (!sheetEntry) throw new Error(`xlsx 缺少 ${sheetEntryName}`);

  // 先载入 sharedStrings（可能几 MB - 几百 MB；对 t="s" 类型 cell 必需）
  const sharedStrings = await readSharedStrings(zip, decodeTextEscapes);

  // maxRows ≤ 0 视为不限制（保持既有「全量扫描」语义）
  const hasLimit = Number.isInteger(maxRows) && maxRows > 0;

  return new Promise((resolve, reject) => {
    const stream = sheetEntry.nodeStream();
    // StringDecoder 缓存跨 chunk 的 UTF-8 多字节序列，防止中文被截断成 \ufffd
    const decoder = new StringDecoder('utf8');
    let pending = '';
    let rowIdx = 0;
    let inSheetData = false;
    // 早停幂等收尾标志：destroy 后仍可能有一个 in-flight 的 data/end 事件，用它防重复 resolve/reject。
    let settled = false;

    // 读够 maxRows 时干净终止：destroy stream + resolve（truncated=true 标记文件可能还有更多行）。
    const finishTruncated = () => {
      if (settled) return;
      settled = true;
      try { stream.destroy(); } catch (_e) { /* ignore */ }
      resolve({ rowCount: rowIdx, truncated: true });
    };

    stream.on('data', (chunk) => {
      if (settled) return;
      try {
        pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
        // 找到 <sheetData> 起始后才扫行（避免扫到 <col> 等其它 XML）
        if (!inSheetData) {
          const sd = pending.indexOf('<sheetData>');
          if (sd < 0) {
            // 兼容自闭合 <sheetData/>（空 sheet）
            const sc = pending.indexOf('<sheetData/>');
            if (sc >= 0) {
              inSheetData = true;
              pending = pending.slice(sc + 12);
            } else {
              return;
            }
          } else {
            inSheetData = true;
            pending = pending.slice(sd + 11);
          }
        }

        // 扫完整 <row>...</row> 块
        while (true) {
          const rowStart = pending.indexOf('<row ');
          if (rowStart < 0) {
            // 兼容无属性 <row>
            const rowStart2 = pending.indexOf('<row>');
            if (rowStart2 < 0) break;
            const rowEnd2 = pending.indexOf('</row>', rowStart2);
            if (rowEnd2 < 0) break;
            const rowXml2 = pending.slice(rowStart2, rowEnd2 + 6);
            pending = pending.slice(rowEnd2 + 6);
            rowIdx += 1;
            parseRow(rowXml2, rowIdx);
            if (hasLimit && rowIdx >= maxRows) { finishTruncated(); return; }
            continue;
          }
          const rowEnd = pending.indexOf('</row>', rowStart);
          if (rowEnd < 0) {
            // 截掉 rowStart 之前的无关内容，释放 pending 前半
            if (rowStart > 0) pending = pending.slice(rowStart);
            break;
          }
          const rowXml = pending.slice(rowStart, rowEnd + 6);
          pending = pending.slice(rowEnd + 6);
          rowIdx += 1;
          parseRow(rowXml, rowIdx);
          if (hasLimit && rowIdx >= maxRows) { finishTruncated(); return; }
        }
      } catch (err) {
        try { stream.destroy(); } catch (_e) { /* ignore */ }
        if (!settled) { settled = true; reject(err); }
      }
    });

    stream.on('end', () => {
      if (settled) return;
      // flush decoder 剩余字节（通常为空）
      pending += decoder.end();
      // 处理 end 后还有可能剩半个 <row>
      while (true) {
        const rowStart = pending.indexOf('<row ');
        if (rowStart < 0) break;
        const rowEnd = pending.indexOf('</row>', rowStart);
        if (rowEnd < 0) break;
        const rowXml = pending.slice(rowStart, rowEnd + 6);
        pending = pending.slice(rowEnd + 6);
        rowIdx += 1;
        parseRow(rowXml, rowIdx);
        if (hasLimit && rowIdx >= maxRows) { settled = true; resolve({ rowCount: rowIdx, truncated: true }); return; }
      }
      settled = true;
      resolve({ rowCount: rowIdx, truncated: false });
    });
    stream.on('error', (err) => { if (!settled) { settled = true; reject(err); } });
  });
}

module.exports = {
  readXlsxStreamed,
  parseRowXml,
  parseCellBody,
  lettersToIndex,
  decodeOoxmlTextEscapes,
  decodeCellTextRuns,
  UnverifiableCellText,
  xmlUnescape,
  // v2.1.12 需求1：vcc-op-calc reader 复用（JSZip + central directory 解析，支持 data descriptor）
  readSharedStrings
};
