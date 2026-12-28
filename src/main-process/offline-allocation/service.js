'use strict';

// 线下调拨单制作：模板、导入账单（预检 → 提交）、导出本次调拨单、数据管理。
//   口径见 changes/v3.2.33/feat/offline-allocation/spec.md 与 changes/v3.2.34/feat/offline-allocation-strategy/spec.md（调拨策略表）。预检结果放在内存里并记下当时的修订号，提交时带回；
//   期间数据变过就整体拒绝，不做部分写入。活动日志只写文件数与行数，不写账号、金额与单元格内容。

const crypto = require('node:crypto');
const path = require('node:path');

const { STATE_CHANGED_CODE } = require('../../backend/database/offline-allocation-repository');
const { FileValidationError } = require('../../backend/file-service/common');
const {
  FIELDS, FIELD_BY_KEY, MODE, MODULE_NAME, OUTPUT_HEADERS, TEMPLATE_FILE_TYPE, TEMPLATE_FILE_VERSION, TEMPLATE_NAME_MAX_LENGTH, defaultMappings
} = require('../../backend/offline-allocation/definitions');
const {
  collectStaleReferences, headersIdentity, normalizeAccountMappings, normalizeAllocationStrategies, normalizeFeatureFilters, normalizeHeaders,
  normalizeImportedTemplate, normalizeTemplateName, strategyLookupOf, validateTemplateSettings
} = require('../../backend/offline-allocation/mappings');
const { buildAllocationRows } = require('../../backend/offline-allocation/row-builder');
const { PREVIEW_MAX_ROWS, readSourcePreview } = require('../../backend/offline-allocation/source-preview');
const { currencyCodesOf } = require('../../backend/offline-allocation/values');
const {
  FILE_CHANGED_CODE, FILE_TOO_LARGE_CODE, SUPPORTED_EXTENSIONS, createFileStore, extensionOf, readFileWithCap, writeTarget
} = require('./file-store');
const { TEMPLATE_CONFIG_MODULES, templateConfigFileName } = require('../template-config-file-name');
const { buildAllocationWorkbook } = require('./workbook-writer');

const PENDING_TTL_MS = 30 * 60 * 1000;
const MAX_FILES = 100;
const MAX_ROWS = 100000;
const MAX_DETAIL_LINES = 50;
const MAX_MISSING_ACCOUNTS = 200;
// 模板配置（JSON 文件）的大小上限，导出与导入用同一个：超过的不导出，免得导出来的文件自己导不回去。
const MAX_TEMPLATE_FILE_BYTES = 50 * 1024 * 1024;
const OUTPUT_NAME = '线下调拨单';
const SECTION = Object.freeze({ ROWS: 'rows', FILES: 'files' });
const EXPIRED_MESSAGE = '已超过 30 分钟或已被新的选择替换，请重新选择文件';

const ROW_FILTER_HINT = '合计、说明这类不需要的行，可以在模板的映射关系管理里勾选「过滤账单」去掉';

const pad2 = (value) => String(value).padStart(2, '0');
const quote = (text) => `「${text}」`;
const errorText = (error) => (error && error.message ? String(error.message) : '未知错误');
const failed = (message, detailLines = [], code = '') => ({ status: 'failed', message, detailLines, ...(code ? { code } : {}) });
const isStateChanged = (error) => Boolean(error) && error.code === STATE_CHANGED_CODE;
const dateStamp = (date) => `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
const localDateTime = (date) => `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
const contentKeyOf = (values) => crypto.createHash('sha256').update(JSON.stringify(values)).digest('hex');
const pause = () => new Promise((resolve) => { setImmediate(resolve); });

// 界面日期框的值（YYYY-MM-DD，空串为全部日期）；其他写法一律按无效拒绝，不当成“没选日期”去取全量。
function readDateFilter(value) {
  if (value === undefined || value === null || value === '') return '';
  const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  const date = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
  return date && localDateTime(date).slice(0, 10) === value ? value : null;
}

const NOTICE_TEXT = Object.freeze({
  blank: (label) => `${quote(label)}为空`,
  zero: (label) => `${quote(label)}为 0`,
  negative: (label) => `${quote(label)}为负数`,
  'currency-unknown': (label) => `${quote(label)}认不出币种，保留账单原文`,
  'account-format': (label) => `${quote(label)}是数值，账单里显示的账号可能带前导零或分段，请核对`,
  'account-unmapped': (label) => `${quote(label)}不在账户映射里，保留账单原值`,
  'strategy-missing': (label) => `${quote(label)}在调拨策略表里查不到对应的账户，留空（补齐策略表后请重新导入账单）`,
  'feature-missing': (label) => `${quote(label)}按特征值没有筛出内容，留空`,
  'blank-formula': (label) => `账单列${quote(label)}的公式没有计算结果，按空白处理`,
  'blank-formula-row': () => '整行只有没有计算结果的公式，没有生成',
  'text-only': () => '整行只有文字、没有日期和金额，按说明文字过滤掉，没有生成调拨单，请核对',
  'amount-split': () => '金额或账户紧挨着一列短数字，可能是数字里的逗号（千分位或小数）没有加引号、被拆成了几列，金额、账户会取错列（含可能因此被过滤掉的行）',
  'date-eight-digits': (label) => `${quote(label)}是八位数字日期，按日在前读，不受「存在特殊日期格式」影响，请核对`,
  'date-order': (label) => `${quote(label)}同一列里日、月先后不一致，日期可能读反，请核对模板的「存在特殊日期格式」`
});

const rowsText = (rowNumbers, count) => `${count} 行（第 ${rowNumbers.join('、')}${count > rowNumbers.length ? ' …' : ''} 行）`;

// 查不到的账户逐个列出、各带行号；账户太多时照实写还有几个没列。
function missingAccountsText(accounts) {
  const shown = accounts.slice(0, MAX_MISSING_ACCOUNTS).map(({ account, count, rowNumbers }) => (
    `${account}（第 ${rowNumbers.join('、')}${count > rowNumbers.length ? ` … 行，共 ${count} 行` : ' 行'}）`
  ));
  if (accounts.length > shown.length) shown.push(`……另有 ${accounts.length - shown.length} 个没有列出`);
  return `涉及 ${accounts.length} 个账户：${shown.join('；')}`;
}

function noticeLine(notice, { missingAccounts }) {
  if (notice.kind === 'strategy-missing') return `${NOTICE_TEXT[notice.kind](notice.label)}，${notice.count} 行，${missingAccountsText(missingAccounts)}`;
  const samples = notice.samples.length ? `：${notice.samples.join('、')}` : '';
  return `${NOTICE_TEXT[notice.kind](notice.label)}，${rowsText(notice.rowNumbers, notice.count)}${samples}`;
}

function fileNoticeLines(built) {
  const lines = [];
  if (built.unmappedRequiredFields.length) lines.push(`没有设置映射：${built.unmappedRequiredFields.map(quote).join('')}`);
  if (built.unreadSheets) {
    lines.push(`账单有多个工作表，只读取了第一个${quote(built.unreadSheets.readSheet)}；${built.unreadSheets.names.map(quote).join('')}有内容但没有读取，请核对`);
  }
  if (!built.rows.length) lines.push(built.sourceRowCount ? '账单的行全部被过滤掉，没有生成调拨单' : '账单没有数据行，没有生成调拨单');
  lines.push(...built.notices.map((notice) => noticeLine(notice, built)));
  if (built.repeatedColumns.length) {
    lines.push(`账单里有重名的列，请核对取的是不是要用的那一列：${built.repeatedColumns.map(({ name, column }) => `${quote(name)}取第 ${column} 列`).join('、')}`);
  }
  if (built.unreadRowNumbers.length) {
    const count = built.unreadRowNumbers.length;
    lines.push(`有内容但没有读取的有 ${rowsText(built.unreadRowNumbers.slice(0, 5), count)}：在表头之前、汇总行（总收入笔数等）之后，或在模板的列之外，或只有没有计算结果的公式，请核对`);
  }
  if (built.trailingColumns) lines.push(`csv 每行末尾都比表头多 ${built.trailingColumns} 个空列，按多余的逗号处理，请核对各列有没有错位`);
  return lines;
}

const isPositiveInteger = (value) => Number.isInteger(value) && value > 0;
const invalidRequest = () => new FileValidationError('FILE_READ', '请求内容不完整，请返回后重新打开');

// 一次只保留一份待确认的预检：新的预检、提交、取消或到期都会释放旧的那份。
function createPendingSlot({ ttlMs, onRelease = () => {} }) {
  let current = null;
  const release = () => {
    if (!current) return;
    clearTimeout(current.timer);
    const { payload } = current;
    current = null;
    onRelease(payload);
  };
  return {
    release,
    put(payload) {
      release();
      const token = crypto.randomUUID();
      const timer = setTimeout(release, ttlMs);
      timer.unref();
      current = { token, payload, timer };
      return token;
    },
    peek: (token) => (current && current.token === token ? current.payload : null),
    // 取走后由调用方负责收尾，不再触发 onRelease。
    take(token) {
      if (!current || current.token !== token) return null;
      clearTimeout(current.timer);
      const { payload } = current;
      current = null;
      return payload;
    },
    discard(token) {
      if (current && current.token === token) release();
    }
  };
}

function createOfflineAllocationService({
  userDataRoot,
  store,
  matchTemplates,
  extractTemplateHeaders,
  loadCurrencyMappings,
  createReadGuard = () => undefined,
  log = () => {},
  now = () => new Date(),
  pendingTtlMs = PENDING_TTL_MS,
  maxTemplateFileBytes = MAX_TEMPLATE_FILE_BYTES,
  fileStore = createFileStore({ userDataRoot })
} = {}) {
  let queue = Promise.resolve();
  let swept = null;
  // 本次打开软件后最近一次导入的批次，【导出文件】只导它。
  let lastBatchId = '';
  // 最近一次开始的账单预检；更早开始、更晚读完的结果不再作数。
  let importSequence = 0;

  function serialize(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  const warn = (message, error) => log({ level: 'warning', message: `${MODULE_NAME}：${message}`, details: [errorText(error)] });
  const pendingImport = createPendingSlot({
    ttlMs: pendingTtlMs,
    onRelease: (payload) => { void fileStore.discard(payload.files); }
  });
  const pendingTemplate = createPendingSlot({ ttlMs: pendingTtlMs });

  // 没清掉的（被占用等）下次打开软件首次使用时再清。
  const sweepStored = () => fileStore.sweepStored(store.listStoredFileNames()).catch((error) => warn('清理原始账单文件失败', error));

  function sweepOnce() {
    swept ||= serialize(async () => {
      await fileStore.sweepStaging().catch((error) => warn('清理暂存文件失败', error));
      await sweepStored();
    });
    return swept;
  }

  // 校验类错误照原文给用户；其余视为意外，写日志。
  function toFailure(error, action) {
    if (isStateChanged(error)) return failed('数据已发生变化，请重新操作', [], STATE_CHANGED_CODE);
    if (error instanceof FileValidationError) return failed(error.message, Array.isArray(error.detailLines) ? error.detailLines : []);
    log({ level: 'error', message: `${MODULE_NAME}：${action}失败`, details: [errorText(error)] });
    return failed(`${action}失败：${errorText(error)}`);
  }

  function readState() {
    const overview = store.getOverview();
    const rowCount = lastBatchId ? store.countBatchRows(lastBatchId) : 0;
    return { ...overview, lastBatch: rowCount ? { rowCount } : null };
  }

  async function getState() {
    await sweepOnce();
    return { status: 'success', ...readState() };
  }

  // ---------- 模板 ----------

  function templateView(template) {
    const { headersKey: _headersKey, ...view } = template;
    return { ...view, staleReferences: collectStaleReferences(template, template.headers) };
  }

  const templateList = () => ({ status: 'success', fields: FIELDS, templates: store.listTemplates().map(templateView) });

  const requireTemplate = (templateId) => {
    const template = isPositiveInteger(templateId) ? store.getTemplate(templateId) : null;
    if (!template) throw new FileValidationError('FILE_READ', '模板已不存在，请返回后重新打开');
    return template;
  };

  function assertNameFree(name, exceptId = 0) {
    const owner = store.listTemplates().find((template) => template.id !== exceptId && template.name.toLowerCase() === name.toLowerCase());
    if (owner) throw new FileValidationError('FILE_READ', `模板名称${quote(name)}已存在，请换一个名称`);
  }

  function readTemplateHeaders(filePath, exceptId = 0) {
    const fileName = path.basename(String(filePath || ''));
    if (!SUPPORTED_EXTENSIONS.includes(extensionOf(fileName))) {
      throw new FileValidationError('FILE_READ', `仅支持 .xlsx、.xls、.csv 文件：${fileName}`);
    }
    const headers = normalizeHeaders(extractTemplateHeaders(filePath));
    const headersKey = headersIdentity(headers);
    const owner = store.listTemplates().find((template) => template.id !== exceptId && template.headersKey === headersKey);
    if (owner) throw new FileValidationError('FILE_READ', `${quote(fileName)}的表头与已有模板${quote(owner.name)}完全相同，不需要再建一个`);
    return { fileName, headers, headersKey };
  }

  // 模板的每个写操作：参数校验与落库，统一转成界面用的结果。
  //   已经写进去、只是重新读取模板列表失败的，仍是保存成功：结果里没有 templates，由界面重新读取；
  //   说成保存失败的话，用户会以为「放弃修改」就回到了原来的内容，下次制单却按新的。
  function templateWrite(action, work) {
    let result;
    try {
      result = work();
    } catch (error) {
      return toFailure(error, action);
    }
    log({ level: 'info', message: `${MODULE_NAME}：${action}` });
    try {
      return { ...templateList(), ...result };
    } catch (error) {
      warn(`${action}已完成，重新读取模板失败`, error);
      return { status: 'success', ...result };
    }
  }

  // 旧版本存下的设置里有夹着空字符的账号：不能拿去制单或导出，要用户重新填过（保存时的校验同样不收空字符）。
  function nulSettingLines(template) {
    const hasNul = (value) => value.includes('\u0000');
    const accountRows = template.accountMappings.flatMap((item, index) => (hasNul(item.billAccount) || hasNul(item.officeAccount) ? [index + 1] : []));
    const fixedFields = template.mappings.filter((mapping) => hasNul(mapping.value)).map((mapping) => mapping.field);
    const rows = `${accountRows.slice(0, 20).join('、')}${accountRows.length > 20 ? ` 等 ${accountRows.length} ` : ' '}`;
    return [
      ...(accountRows.length ? [`模板${quote(template.name)}的账户映射第 ${rows}行里有空字符，账号可能不对。请在【账户映射】里把这些行重新填写后保存`] : []),
      ...fixedFields.map((field) => `模板${quote(template.name)}的${quote(FIELD_BY_KEY.get(field)?.label || field)}固定值里有空字符，内容可能不对。请在【模板管理】里点【修改】重新填写后保存`)
    ];
  }

  function prepareTemplateImport({ filePath } = {}) {
    try {
      const source = readTemplateHeaders(filePath);
      const suggestedName = Array.from(source.fileName.replace(/\.[^.]+$/, '').trim()).slice(0, TEMPLATE_NAME_MAX_LENGTH).join('');
      return {
        status: 'success',
        importToken: pendingTemplate.put({ kind: 'create', ...source }),
        fileName: source.fileName,
        headers: source.headers,
        suggestedName
      };
    } catch (error) {
      return toFailure(error, '读取模板');
    }
  }

  // 名称有问题时保留待确认的表头，用户改完名称可以直接再提交。
  function commitTemplateImport({ importToken, name } = {}) {
    const pending = pendingTemplate.peek(importToken);
    if (!pending || pending.kind !== 'create') return failed(EXPIRED_MESSAGE, [], 'expired');
    return templateWrite('导入模板', () => {
      const templateName = normalizeTemplateName(name);
      assertNameFree(templateName);
      const { templateIds } = store.saveTemplates({
        templates: [{
          name: templateName, headers: pending.headers, headersKey: pending.headersKey, featureFilters: [],
          rowFilter: { enabled: false, rules: [] }, dateFormat: 'auto', mappings: defaultMappings(), accountMappings: [], allocationStrategies: []
        }],
        updatedAt: localDateTime(now())
      });
      pendingTemplate.take(importToken);
      return { templateId: templateIds[0], templateName };
    });
  }

  function prepareTemplateUpdate({ templateId, filePath } = {}) {
    try {
      const template = requireTemplate(templateId);
      const source = readTemplateHeaders(filePath, template.id);
      const before = template.headers.filter(Boolean);
      const after = source.headers.filter(Boolean);
      return {
        status: 'success',
        importToken: pendingTemplate.put({ kind: 'update', templateId: template.id, revision: store.getRevision(), ...source }),
        templateName: template.name,
        fileName: source.fileName,
        identical: source.headersKey === template.headersKey,
        added: after.filter((header) => !before.includes(header)),
        removed: before.filter((header) => !after.includes(header)),
        staleReferences: collectStaleReferences(template, source.headers)
      };
    } catch (error) {
      return toFailure(error, '读取模板');
    }
  }

  function commitTemplateUpdate({ importToken } = {}) {
    const pending = pendingTemplate.take(importToken);
    if (!pending || pending.kind !== 'update') return failed(EXPIRED_MESSAGE, [], 'expired');
    return templateWrite('更新模板', () => {
      store.updateTemplate({
        templateId: pending.templateId,
        changes: { headers: pending.headers, headersKey: pending.headersKey },
        updatedAt: localDateTime(now()),
        expectedRevision: pending.revision
      });
      return { templateId: pending.templateId };
    });
  }

  function updateTemplate(action, templateId, changesOf) {
    return templateWrite(action, () => {
      const template = requireTemplate(templateId);
      store.updateTemplate({ templateId: template.id, changes: changesOf(template), updatedAt: localDateTime(now()) });
      return { templateId: template.id };
    });
  }

  const renameTemplate = ({ templateId, name } = {}) => updateTemplate('重命名模板', templateId, (template) => {
    const templateName = normalizeTemplateName(name);
    assertNameFree(templateName, template.id);
    return { name: templateName };
  });

  const deleteTemplate = ({ templateId } = {}) => templateWrite('删除模板', () => {
    store.deleteTemplate({ templateId: requireTemplate(templateId).id });
    return {};
  });

  // 整表保存的列表缺失时拒绝：不当成「全部清空」。
  const requireList = (value) => {
    if (!Array.isArray(value)) throw invalidRequest();
    return value;
  };

  const saveMappings = ({ templateId, mappings, rowFilter, dateFormat } = {}) => updateTemplate('保存映射', templateId, (template) => (
    validateTemplateSettings({
      headers: template.headers, featureFilters: template.featureFilters, allocationStrategies: template.allocationStrategies,
      mappings: requireList(mappings), rowFilter, dateFormat
    }, { currencyCodes: currencyCodesOf(loadCurrencyMappings()) }).settings
  ));

  const saveFeatureFilters = ({ templateId, featureFilters } = {}) => {
    let saved = [];
    const result = updateTemplate('保存特征值', templateId, (template) => {
      saved = normalizeFeatureFilters(requireList(featureFilters), {
        headers: template.headers, saved: template.featureFilters, mappings: template.mappings
      });
      return { featureFilters: saved };
    });
    return result.status === 'success' ? { ...result, featureFilters: saved } : result;
  };

  const saveAccountMappings = ({ templateId, accountMappings } = {}) => updateTemplate('保存账户映射', templateId, () => (
    { accountMappings: normalizeAccountMappings(requireList(accountMappings)) }
  ));

  // 已保存的映射正在用策略表时，按它的查法核对；还没用到时留到保存映射、导入账单时核对。
  const saveAllocationStrategies = ({ templateId, allocationStrategies } = {}) => updateTemplate('保存调拨策略表', templateId, (template) => (
    { allocationStrategies: normalizeAllocationStrategies(requireList(allocationStrategies), { lookup: strategyLookupOf(template.mappings) }) }
  ));

  // ---------- 模板配置（在电脑之间搬模板的 JSON 文件） ----------

  function resolveTemplateFileExport() {
    const { templateCount } = store.getOverview();
    return templateCount
      ? { status: 'success', defaultFileName: templateConfigFileName(TEMPLATE_CONFIG_MODULES.OFFLINE_ALLOCATION, now()) }
      : failed('还没有模板，请先【导入模板】');
  }

  async function exportTemplateFile({ targetPath } = {}) {
    const templates = store.listTemplates();
    const nulLines = templates.flatMap(nulSettingLines);
    if (nulLines.length) return failed('有模板的设置读不完整，没有导出', nulLines);
    const allocationTemplates = templates.map((template) => ({
      name: template.name, headers: template.headers, mappings: template.mappings, featureFilters: template.featureFilters,
      rowFilter: template.rowFilter, dateFormat: template.dateFormat, accountMappings: template.accountMappings,
      allocationStrategies: template.allocationStrategies
    }));
    // 键名不用 templates：网银账单的【导入模板配置】认的是 templates，选错文件时不会被它当成网银模板导进去。
    const content = { type: TEMPLATE_FILE_TYPE, version: TEMPLATE_FILE_VERSION, allocationTemplates };
    const bytes = Buffer.from(`${JSON.stringify(content, null, 2)}\n`, 'utf8');
    if (bytes.length > maxTemplateFileBytes) {
      return failed(`模板配置会超过 ${Math.round(maxTemplateFileBytes / 1024 / 1024)} MB，导入时读不进来，没有导出。请先删掉用不到的模板、账户映射或调拨策略表`);
    }
    const written = await saveTo(targetPath, bytes);
    if (written.status !== 'success') return written;
    log({ level: 'info', message: `${MODULE_NAME}：导出模板配置`, details: [`模板数：${allocationTemplates.length}`] });
    return { ...written, templateCount: allocationTemplates.length };
  }

  function parseTemplateFile(bytes) {
    let text;
    try {
      // 遇到不是 UTF-8 的字节就报错，不替换成 � 继续读：账号坏掉一位也看不出来。开头的 BOM 会自动去掉。
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (_error) {
      throw new FileValidationError('FILE_READ', '模板配置的编码不是 UTF-8，或者内容已经损坏，请重新【导出模板配置】');
    }
    let content;
    try {
      content = JSON.parse(text);
    } catch (_error) {
      throw new FileValidationError('FILE_READ', '这不是模板配置，请选择本模块【导出模板配置】得到的 .json 文件');
    }
    if (!content || content.type !== TEMPLATE_FILE_TYPE || !Array.isArray(content.allocationTemplates)) {
      const isStatementBundle = content && (content.bundleVersion !== undefined || Array.isArray(content.templates));
      throw new FileValidationError('FILE_READ', isStatementBundle
        ? '这是「网银账单生成」的模板配置，不能导入到线下调拨单制作'
        : '这不是线下调拨单制作的模板配置，请选择本模块【导出模板配置】得到的文件');
    }
    if (!Number.isInteger(content.version) || content.version > TEMPLATE_FILE_VERSION) {
      throw new FileValidationError('FILE_READ', '模板配置来自更新版本的软件，请升级后再导入');
    }
    if (!content.allocationTemplates.length) throw new FileValidationError('FILE_READ', '模板配置里没有模板');
    const templates = content.allocationTemplates.map((raw, index) => {
      try {
        return normalizeImportedTemplate(raw, { version: content.version });
      } catch (error) {
        if (!(error instanceof FileValidationError)) throw error;
        throw new FileValidationError('FILE_READ', `第 ${index + 1} 个模板${raw && raw.name ? quote(raw.name) : ''}：${error.message}`);
      }
    });
    return { version: content.version, templates };
  }

  async function prepareTemplateFileImport({ filePath } = {}) {
    try {
      const { version, templates } = parseTemplateFile(await readFileWithCap(filePath, maxTemplateFileBytes));
      const existing = store.listTemplates();
      const nameOf = (template) => template.name.toLowerCase();
      const replaced = existing.filter((item) => templates.some((template) => nameOf(template) === nameOf(item)));
      const seen = [...existing.filter((item) => !replaced.includes(item))];
      templates.forEach((template) => {
        if (templates.filter((item) => nameOf(item) === nameOf(template)).length > 1) {
          throw new FileValidationError('FILE_READ', `模板配置里有重名的模板：${template.name}`);
        }
        const owner = seen.find((item) => item.headersKey === template.headersKey);
        if (owner) throw new FileValidationError('FILE_READ', `模板${quote(template.name)}的表头与模板${quote(owner.name)}完全相同，导入账单时分不开`);
        seen.push(template);
      });
      // 版本 1 的文件没有调拨策略表：覆盖同名模板时沿用现有的，不清空。
      const strategyKeptNames = [];
      const completed = templates.map((template) => {
        if (template.allocationStrategies) return template;
        const current = replaced.find((item) => nameOf(item) === nameOf(template));
        if (current && current.allocationStrategies.length) strategyKeptNames.push(current.name);
        return { ...template, allocationStrategies: current ? current.allocationStrategies : [] };
      });
      return {
        status: 'success',
        importToken: pendingTemplate.put({ kind: 'file', templates: completed, replaceIds: replaced.map((item) => item.id), revision: store.getRevision() }),
        templateCount: templates.length,
        addedNames: templates.filter((template) => !replaced.some((item) => nameOf(item) === nameOf(template))).map((template) => template.name),
        replacedNames: replaced.map((template) => template.name),
        // 文件里有没有调拨策略表看版本；现有策略表是空的也一样保留，只是没什么可写明的。
        hasStrategies: version >= 2,
        strategyKeptNames
      };
    } catch (error) {
      if (error && error.code === FILE_TOO_LARGE_CODE) return failed(`模板配置过大：${errorText(error)}`);
      return toFailure(error, '读取模板配置');
    }
  }

  function commitTemplateFileImport({ importToken } = {}) {
    const pending = pendingTemplate.take(importToken);
    if (!pending || pending.kind !== 'file') return failed(EXPIRED_MESSAGE, [], 'expired');
    return templateWrite('导入模板配置', () => {
      store.saveTemplates({
        templates: pending.templates, replaceIds: pending.replaceIds, updatedAt: localDateTime(now()), expectedRevision: pending.revision
      });
      return { importedCount: pending.templates.length };
    });
  }

  const discardTemplateImport = (importToken) => {
    pendingTemplate.discard(importToken);
    return { status: 'success' };
  };

  // ---------- 导入账单 ----------

  async function stageFiles(filePaths) {
    const staged = [];
    const problems = [];
    for (const filePath of filePaths) {
      const fileName = path.basename(filePath);
      if (!SUPPORTED_EXTENSIONS.includes(extensionOf(fileName))) {
        problems.push(`${fileName}：仅支持 .xlsx、.xls、.csv 文件`);
        continue;
      }
      try {
        const file = await fileStore.stage(filePath);
        const twin = staged.find((item) => item.sha256 === file.sha256);
        staged.push(file);
        if (!file.sizeBytes) problems.push(`${fileName}：文件是空的`);
        else if (twin) problems.push(`${fileName}：与${quote(twin.fileName)}内容完全相同，请只选一份`);
      } catch (error) {
        problems.push(`${fileName}：${errorText(error)}`);
      }
    }
    return { staged, problems };
  }

  // 识别模板 → 取值。返回 { template, built } 或 { lines, problemCount }（该文件的阻断问题；明细有上限，数量照实给）。
  function buildFile(file, templates, currencyMappings) {
    const matched = matchTemplates(file.stagedPath, templates);
    if (!matched.length) return { lines: ['没有匹配的模板，请先用这份账单【导入模板】并设置映射'] };
    if (matched.length > 1) return { lines: [`同时匹配了多个模板：${matched.map((template) => quote(template.name)).join('')}，请删除或更新多余的模板`] };
    const [template] = matched;
    if (!template.mappings.some((mapping) => ![MODE.NONE, MODE.OPTION].includes(mapping.mode))) {
      return { lines: [`模板${quote(template.name)}还没有设置映射，请先在【模板管理】里点【修改】设置`] };
    }
    const nulLines = nulSettingLines(template);
    if (nulLines.length) return { lines: nulLines };
    const built = buildAllocationRows({
      filePath: file.stagedPath, template, currencyMappings, readGuard: createReadGuard(file.stagedPath)
    });
    if (built.problemCount) {
      const lines = built.problems.map((problem) => `第 ${problem.rowNumber} 行${quote(problem.label)}${problem.reason}`);
      return { lines, problemCount: built.problemCount, hasRowProblems: true };
    }
    return { template, built };
  }

  // 与库里已有的行、同批其他文件的行 20 列完全相同的，按来源文件汇总。
  function duplicateLines(files, replaceFileIds) {
    const owners = store.findContentKeyOwners({
      contentKeys: files.flatMap((file) => file.rows.map((row) => row.contentKey)), excludeFileIds: replaceFileIds
    });
    const describe = ({ fileName, importedAt }) => `${quote(fileName)}${importedAt ? `（${importedAt} 导入）` : ''}`;
    return files.map((file) => {
      // 按来源文件计数，不按文件名：两份同名的账单各列一条。
      const counts = new Map();
      file.rows.forEach((row) => (owners.get(row.contentKey) || []).forEach((owner) => {
        const key = owner.fileId ?? owner;
        counts.set(key, { owner, count: (counts.get(key)?.count || 0) + 1 });
      }));
      new Set(file.rows.map((row) => row.contentKey)).forEach((key) => owners.set(key, [...(owners.get(key) || []), file]));
      return [...counts.values()].map(({ owner, count }) => `有 ${count} 行与${describe(owner)}生成的调拨单完全相同，请核对是否重复`);
    });
  }

  async function prepareImport({ filePaths } = {}) {
    // 重新选了文件，上一次还没确认的那份随即作废。
    const sequence = importSequence += 1;
    pendingImport.release();
    const paths = Array.isArray(filePaths) ? filePaths.filter((item) => typeof item === 'string' && item) : [];
    if (!paths.length) return failed('请选择账单文件');
    if (paths.length > MAX_FILES) return failed(`一次最多导入 ${MAX_FILES} 个文件，本次选了 ${paths.length} 个`);
    await sweepOnce();
    let staged = [];
    let kept = false;
    try {
      const revision = store.getRevision();
      const templates = store.listTemplates();
      if (!templates.length) return failed('还没有模板，请先【导入模板】并设置映射');
      const currencyMappings = loadCurrencyMappings();
      const stagedResult = await stageFiles(paths);
      staged = stagedResult.staged;
      const problems = stagedResult.problems;
      const files = [];
      let rowTotal = 0;
      let rowProblems = false;
      let problemTotal = problems.length;
      for (const file of problems.length ? [] : staged) {
        await pause();
        try {
          const { template, built, lines, problemCount = 1, hasRowProblems = false } = buildFile(file, templates, currencyMappings);
          if (lines) {
            rowProblems ||= hasRowProblems;
            problemTotal += problemCount;
            problems.push(...lines.map((line) => `${file.fileName}：${line}`));
            continue;
          }
          rowTotal += built.rows.length;
          files.push({
            ...file,
            templateName: template.name,
            sourceRowCount: built.sourceRowCount,
            rows: built.rows.map((row) => ({ ...row, contentKey: contentKeyOf(row.values) })),
            notices: fileNoticeLines(built)
          });
        } catch (error) {
          if (!(error instanceof FileValidationError)) warn('读取账单失败', error);
          problemTotal += 1;
          problems.push(`${file.fileName}：${errorText(error)}`);
        }
      }
      if (problems.length) {
        log({ level: 'warning', message: `${MODULE_NAME}：导入账单未通过核对`, details: [`文件数：${paths.length}`, `问题数：${problemTotal}`] });
        const shown = problems.slice(0, MAX_DETAIL_LINES);
        if (problemTotal > shown.length) shown.push(`……共 ${problemTotal} 处，这里列出前 ${shown.length} 处`);
        if (rowProblems) shown.push(ROW_FILTER_HINT);
        return failed('没有生成调拨单，请处理以下问题后重新导入', shown);
      }
      if (rowTotal > MAX_ROWS) return failed(`一次最多生成 ${MAX_ROWS} 行调拨单，本次有 ${rowTotal} 行，请分批导入`);
      if (!rowTotal) return failed('没有生成调拨单', files.flatMap((file) => file.notices.map((line) => `${file.fileName}：${line}`)));

      if (sequence !== importSequence) return failed(EXPIRED_MESSAGE, [], 'expired');
      const existing = store.findSourceFilesBySha256(files.map((file) => file.sha256));
      const replaceFileIds = existing.map((file) => file.id);
      duplicateLines(files, replaceFileIds).forEach((lines, index) => files[index].notices.push(...lines));
      const importToken = pendingImport.put({ files, replaceFileIds, revision });
      kept = true;
      return {
        status: 'success',
        importToken,
        rowCount: rowTotal,
        files: files.map((file) => ({
          fileName: file.fileName, templateName: file.templateName, sourceRowCount: file.sourceRowCount, rowCount: file.rows.length, notices: file.notices
        })),
        replacing: existing.map((file) => ({
          fileName: file.fileName,
          importedAt: file.importedAt,
          rowCount: file.rowCount,
          newRowCount: files.find((item) => item.sha256 === file.sha256).rows.length
        }))
      };
    } catch (error) {
      return toFailure(error, '导入账单');
    } finally {
      if (!kept) await fileStore.discard(staged);
    }
  }

  function discardImport(importToken) {
    pendingImport.discard(importToken);
    return { status: 'success' };
  }

  function commitImport({ importToken } = {}) {
    return serialize(async () => {
      const pending = pendingImport.take(importToken);
      if (!pending) return failed(EXPIRED_MESSAGE, [], 'expired');
      const { files, replaceFileIds, revision } = pending;
      try {
        if (store.getRevision() !== revision) return failed('模板或数据已发生变化，请重新导入', [], STATE_CHANGED_CODE);
        await fileStore.adopt(files);
        const batchId = crypto.randomUUID();
        const committed = store.commitImport({ batchId, files, replaceFileIds, importedAt: localDateTime(now()), expectedRevision: revision });
        lastBatchId = batchId;
        log({
          level: 'info',
          message: `${MODULE_NAME}：生成调拨单`,
          details: [`文件数：${committed.fileCount}`, `行数：${committed.rowCount}`, `替换的行数：${committed.replacedRowCount}`]
        });
        return { status: 'success', rowCount: committed.rowCount, fileCount: committed.fileCount, replacedRowCount: committed.replacedRowCount, state: readState() };
      } catch (error) {
        return toFailure(error, '保存调拨单');
      } finally {
        await fileStore.discard(files);
        await sweepStored();
      }
    });
  }

  // ---------- 导出与数据管理 ----------

  async function saveTo(targetPath, bytes) {
    if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath)) return failed('保存位置无效');
    const target = path.resolve(targetPath);
    if (fileStore.ownsPath(target)) return failed('不能保存到软件存放原始账单的目录，请选择其他位置');
    try {
      await writeTarget(target, bytes);
    } catch (error) {
      return failed(`保存失败：${errorText(error)}`);
    }
    return { status: 'success', filePath: target, fileName: path.basename(target) };
  }

  async function exportRows(targetPath, rows) {
    let bytes;
    try {
      bytes = await buildAllocationWorkbook(rows);
    } catch (error) {
      return toFailure(error, '生成调拨单文件');
    }
    const written = await saveTo(targetPath, bytes);
    if (written.status !== 'success') return written;
    log({ level: 'info', message: `${MODULE_NAME}：导出调拨单`, details: [`行数：${rows.length}`] });
    return { ...written, rowCount: rows.length };
  }

  function resolveResultExport() {
    if (!readState().lastBatch) return failed('没有可导出的调拨单，请先【导入文件】；以前生成的在【数据管理】里导出');
    return { status: 'success', defaultFileName: `${OUTPUT_NAME}_${dateStamp(now())}.xlsx` };
  }

  function exportResult({ targetPath } = {}) {
    const target = resolveResultExport();
    return target.status === 'success' ? exportRows(targetPath, store.listRowsForExport({ batchId: lastBatchId })) : target;
  }

  function list(payload, read) {
    const date = readDateFilter(payload.date);
    if (date === null) return failed('所选日期无效，请重新选择', [], 'invalid-date');
    return { status: 'success', ...read({ ...payload, date }) };
  }

  const listRows = (payload = {}) => list(payload, (query) => ({ headers: OUTPUT_HEADERS, ...store.listRows(query) }));
  const listSourceFiles = (payload = {}) => list(payload, (query) => store.listSourceFiles(query));

  function resolveDataExport({ section, date: rawDate } = {}) {
    if (section !== SECTION.ROWS) return failed('请选择「调拨单」后再导出');
    const date = readDateFilter(rawDate);
    if (date === null) return failed('所选日期无效，请重新选择', [], 'invalid-date');
    const rowCount = store.countRows({ date });
    if (!rowCount) return failed(date ? `${date} 没有调拨单` : '还没有调拨单');
    return { status: 'success', rowCount, date, defaultFileName: `${OUTPUT_NAME}_${date ? date.replaceAll('-', '') : `全部_${dateStamp(now())}`}.xlsx` };
  }

  function exportData(payload = {}) {
    const target = resolveDataExport(payload);
    return target.status === 'success' ? exportRows(payload.targetPath, store.listRowsForExport({ date: target.date })) : target;
  }

  const findSourceFile = (fileId) => (isPositiveInteger(fileId) ? store.getSourceFile(fileId) : null);

  // 读取存下来的原始账单；缺失或被改过时给出明确原因。
  async function withStoredFile(fileId, work) {
    const file = findSourceFile(fileId);
    if (!file) return failed('这份原始账单已被删除，请刷新后重试');
    try {
      return await work(file, await fileStore.readStored(file));
    } catch (error) {
      if (error && error.code === 'ENOENT') return failed(`软件里存的${quote(file.fileName)}文件已缺失，调拨单不受影响`);
      if (error && error.code === FILE_CHANGED_CODE) return failed(`软件里存的${quote(file.fileName)}已被改动，与导入时不一致，不能使用`);
      return toFailure(error, '读取原始账单');
    }
  }

  const previewSourceFile = ({ fileId } = {}) => withStoredFile(fileId, (file) => ({
    status: 'success', fileName: file.fileName, maxRows: PREVIEW_MAX_ROWS, ...readSourcePreview(fileStore.storedPathOf(file))
  }));

  function resolveSourceFileSave({ fileId } = {}) {
    const file = findSourceFile(fileId);
    return file
      ? { status: 'success', defaultFileName: file.fileName, extension: file.extension }
      : failed('这份原始账单已被删除，请刷新后重试');
  }

  const saveSourceFile = ({ fileId, targetPath } = {}) => withStoredFile(fileId, async (_file, bytes) => {
    const written = await saveTo(targetPath, bytes);
    if (written.status === 'success') log({ level: 'info', message: `${MODULE_NAME}：另存原始账单` });
    return written;
  });

  function deleteSourceFile({ fileId, revision } = {}) {
    return serialize(async () => {
      try {
        if (!isPositiveInteger(fileId) || !Number.isInteger(revision)) throw invalidRequest();
        const file = store.getSourceFile(fileId);
        const { rowCount } = store.deleteSourceFile({ fileId, expectedRevision: revision });
        await sweepStored();
        // 只看这一份还在不在：清理时删不掉的可能是别的遗留文件。
        const fileRemains = Boolean(file) && fileStore.hasStored(file);
        log({ level: 'info', message: `${MODULE_NAME}：删除原始账单`, details: [`一并删除的调拨单行数：${rowCount}`] });
        return { status: 'success', rowCount, fileRemains, state: readState() };
      } catch (error) {
        return toFailure(error, '删除原始账单');
      }
    });
  }

  // 数据管理【删除】（v3.2.37）：整批删除当前栏在所选日期、查询条件下的全部数据，不只是已经滚动加载出来的。
  //   expectedCount 是确认框里写的行数（原始账单为文件数）、revision 是读取列表时的修订号，有一个对不上就整体拒绝。
  //   日期、查询词缺失按请求无效拒绝：不能当成“全部日期”“没有查询条件”去删更多。
  function deleteData({ section, date: rawDate, query, expectedCount, revision } = {}) {
    return serialize(async () => {
      const isFiles = section === SECTION.FILES;
      const label = isFiles ? '原始账单' : '调拨单';
      try {
        if (!Object.values(SECTION).includes(section) || typeof rawDate !== 'string' || typeof query !== 'string'
          || !isPositiveInteger(expectedCount) || !Number.isInteger(revision)) throw invalidRequest();
        const date = readDateFilter(rawDate);
        if (date === null) return failed('所选日期无效，请重新选择', [], 'invalid-date');
        const request = { date, query, expectedCount, expectedRevision: revision };
        const { files = [], rowCount } = isFiles ? store.deleteSourceFiles(request) : store.deleteRows(request);
        if (isFiles) await sweepStored();
        // 只看这次删的在不在：清理时删不掉的可能是别的遗留文件。
        const remainingFiles = files.filter((file) => fileStore.hasStored(file)).length;
        log({
          level: 'info',
          message: `${MODULE_NAME}：整批删除${label}`,
          details: [
            `范围：${date || '全部日期'}${query.trim() ? '，按查询条件' : ''}`,
            ...(isFiles ? [`文件数：${files.length}`] : []),
            `调拨单行数：${rowCount}`
          ]
        });
        return { status: 'success', fileCount: files.length, rowCount, remainingFiles, state: readState() };
      } catch (error) {
        return toFailure(error, `删除${label}`);
      }
    });
  }

  return Object.freeze({
    commitImport,
    commitTemplateFileImport,
    commitTemplateImport,
    commitTemplateUpdate,
    deleteData,
    deleteSourceFile,
    deleteTemplate,
    discardImport,
    discardTemplateImport,
    exportData,
    exportResult,
    exportTemplateFile,
    getState,
    listRows,
    listSourceFiles,
    listTemplates: templateList,
    prepareImport,
    prepareTemplateFileImport,
    prepareTemplateImport,
    prepareTemplateUpdate,
    previewSourceFile,
    renameTemplate,
    resolveDataExport,
    resolveResultExport,
    resolveSourceFileSave,
    resolveTemplateFileExport,
    saveAccountMappings,
    saveAllocationStrategies,
    saveFeatureFilters,
    saveMappings,
    saveSourceFile
  });
}

module.exports = { createOfflineAllocationService };
