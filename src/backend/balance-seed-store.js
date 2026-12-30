const fs = require('node:fs');
const path = require('node:path');
const { FileValidationError, normalizeCell, parseNumericValue } = require('./file-service');
const { canonicalDecimalText, decimalTextOfNumber, isLosslessDecimalText } = require('./file-service/decimal-text');

// 持久化值（种子文件的「生成方式」）。statement 的持久化值保持「账单里的余额」不变，界面显示为「明细账单里的余额」
//   （v3.2.24，见 formatBalanceSeedGenerationMethod）：主进程按持久化值精确比较决定是否扣回余额附加值，改值会让旧种子、
//   以及降级后旧版本读到的新种子被当成人工录入，附加值重复叠加。
// balanceStatement（v3.2.24，spec：changes/v3.2.24/feat/balance-check/spec.md §3.3）：「余额校验」从余额账单补入的银行原值。
const BALANCE_SEED_GENERATION_METHODS = Object.freeze({
  statement: '账单里的余额',
  calculated: '通过发生额计算',
  manual: '人工录入',
  balanceStatement: '余额账单'
});

// 银行原值口径的生成方式：使用时不扣回余额附加值，可作断档后的锚点，与同日生成结果不一致时须确认替换。
const ORIGINAL_VALUE_SEED_GENERATION_METHODS = Object.freeze([
  BALANCE_SEED_GENERATION_METHODS.manual,
  BALANCE_SEED_GENERATION_METHODS.balanceStatement
]);

function isOriginalValueSeedMethod(generationMethod) {
  return ORIGINAL_VALUE_SEED_GENERATION_METHODS.includes(String(generationMethod === null || generationMethod === undefined ? '' : generationMethod).trim());
}

// 银行原值口径的记录在提示里的来源说法（同日余额不一致的替换确认）：都是余额账单补入的说「余额账单补入」，
//   都是人工录入的（含未写生成方式的旧记录）说「人工补录」，两种都有时并列。
function describeOriginalValueSeedSource(generationMethods) {
  const methods = (Array.isArray(generationMethods) ? generationMethods : [generationMethods])
    .map((value) => String(value === null || value === undefined ? '' : value).trim());
  const fromStatement = methods.filter((value) => value === BALANCE_SEED_GENERATION_METHODS.balanceStatement).length;
  if (!methods.length || fromStatement === 0) return '人工补录';
  return fromStatement === methods.length ? '余额账单补入' : '人工补录或余额账单补入';
}

// 界面、提示与活动日志里显示的生成方式；未知值原样显示。
const BALANCE_SEED_GENERATION_METHOD_LABELS = Object.freeze({
  [BALANCE_SEED_GENERATION_METHODS.statement]: '明细账单里的余额'
});

function formatBalanceSeedGenerationMethod(generationMethod) {
  const value = String(generationMethod === null || generationMethod === undefined ? '' : generationMethod).trim();
  return BALANCE_SEED_GENERATION_METHOD_LABELS[value] || value;
}

// v3.2.25 Billflow 自动化的无交易结转（spec：changes/v3.2.25/feat/billflow-automation/spec.md §4.6、A5）：
//   结转记录的生成方式仍持久化为「通过发生额计算」（资金口径相同：含余额附加值、使用时扣回、不作断档锚点），另带
//   carryForward 标记供界面显示「自动结转」。不新增持久化的生成方式取值：旧版本读到未知取值会当成人工录入，附加值重复叠加。
//   标记只在为 true 时读出、写入；记录被生成、修改覆盖后不再带标记。
const BALANCE_SEED_CARRY_FORWARD_LABEL = '自动结转';

function isCarryForwardSeedRecord(record) {
  return Boolean(record) && record.carryForward === true
    && String(record.generationMethod === null || record.generationMethod === undefined ? '' : record.generationMethod).trim()
      === BALANCE_SEED_GENERATION_METHODS.calculated;
}

// v3.2.38：工具生成的记录写明当天余额由哪些文件算出（spec：changes/v3.2.38/fix/statement-same-day-balance/spec.md §5）：
//   sourceFiles: [{ name, sha256, rowCount, rowsDigest }]，见 main-process/statement-balance-sources.js。旧版本读到会忽略，
//   改写后消失；人工修改的记录、自动结转的记录不带。[] 表示当天没有取自文件的交易，与没有这一项（来源未知）不同。
function readSeedSourceFiles(record) {
  const value = record && record.sourceFiles;
  const valid = Array.isArray(value) && value.every((item) => item && typeof item === 'object'
    && typeof item.name === 'string' && /^[0-9a-f]{32}$/.test(item.sha256)
    && Number.isSafeInteger(item.rowCount) && item.rowCount > 0 && /^[0-9a-f]{16}$/.test(item.rowsDigest));
  return valid ? value.map(({ name, sha256, rowCount, rowsDigest }) => ({ name, sha256, rowCount, rowsDigest })) : null;
}

function seedSourceFilesField(record, generationMethod) {
  const generated = generationMethod === BALANCE_SEED_GENERATION_METHODS.calculated
    || generationMethod === BALANCE_SEED_GENERATION_METHODS.statement;
  const sourceFiles = generated && record.carryForward !== true ? readSeedSourceFiles(record) : null;
  return sourceFiles ? { sourceFiles } : {};
}

// 余额管理界面显示的生成方式：结转记录显示「自动结转」，其余同 formatBalanceSeedGenerationMethod。
function formatBalanceSeedRecordMethod(record) {
  if (isCarryForwardSeedRecord(record)) return BALANCE_SEED_CARRY_FORWARD_LABEL;
  return formatBalanceSeedGenerationMethod(record && record.generationMethod);
}

function sanitizeFileName(value) {
  return String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitTemplateName(templateName) {
  const parts = String(templateName || '').split('-');

  return {
    bankName: parts[0] || '',
    location: parts[1] || ''
  };
}

function getBalanceSeedsDir(storageRoot) {
  return path.join(storageRoot, 'balance-seeds');
}

function getBalanceSeedFilePath(storageRoot, bankName) {
  const safeBankName = (sanitizeFileName(bankName) || 'unknown-bank').replace(/\s+/g, '-');
  return path.join(getBalanceSeedsDir(storageRoot), `${safeBankName}.json`);
}

// 种子文件在磁盘上的实际身份（v3.2.16 Codex 审查）：按 getBalanceSeedFilePath 解析出的文件取 dev + ino（bigint，
// 避免 Windows 64 位文件编号丢精度）。同一个文件的不同写法——空白、特殊字符，以及文件系统不区分时的大小写、
// Unicode NFC/NFD——得到同一身份；不同文件身份不同，不靠字符串规整去猜。种子写入是原地覆盖
// （writeBalanceSeedRecords），同一文件身份不变；文件删除后重建视为新文件。
// 文件不存在时返回 null（没有可保护的记录）；文件系统不提供文件编号（ino 为 0）时退回按解析后的完整路径。
function getBalanceSeedFileIdentity(storageRoot, bankName) {
  const filePath = getBalanceSeedFilePath(storageRoot, bankName);
  let stat;
  try {
    stat = fs.statSync(filePath, { bigint: true });
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
  if (!stat.ino) return `path:${path.resolve(filePath)}`;
  return `file:${stat.dev}:${stat.ino}`;
}

// v1.5.3 R1 (T1.1)：跨模板遍历 balance-seeds 目录，按 bankName 聚合
// 返回值：balance-seeds 目录下所有 *.json 文件去扩展名后的 bankName 列表
// 使用场景：月度余额导出模式下"全部银行渠道"需要枚举有 seeds 数据的所有 bankName
function listBalanceSeedBankNames(storageRoot) {
  const dir = getBalanceSeedsDir(storageRoot);

  if (!fs.existsSync(dir)) {
    return [];
  }

  return fs
    .readdirSync(dir)
    .filter((fileName) => fileName.toLowerCase().endsWith('.json'))
    .map((fileName) => path.basename(fileName, path.extname(fileName)))
    .filter((bankName) => bankName !== '');
}

function toBalanceSeedRecord(record) {
  const generationMethod = normalizeCell(record['生成方式'] || record.generationMethod) || BALANCE_SEED_GENERATION_METHODS.manual;
  return {
    merchantId: normalizeCell(record.merchantId),
    currency: normalizeCell(record.currency),
    billDate: normalizeCell(record.billDate),
    endBalance: parseNumericValue(record.endBalance),
    templateName: normalizeCell(record.templateName),
    generationMethod,
    updatedAt: normalizeCell(record.updatedAt),
    // v3.2.25：自动化无交易结转的标记（读取与无损读取共用；写回时只在生成方式为「通过发生额计算」时保留）
    ...(record.carryForward === true ? { carryForward: true } : {}),
    ...seedSourceFilesField(record, generationMethod)
  };
}

function isReadableBalanceSeedRecord(record) {
  return record.merchantId !== '' && record.billDate !== '' && record.endBalance !== null;
}

// 历史或手工维护的文件可能把账户号写成 JSON 整数，超出精确范围时会读成另一个号（9007199254740993 读成 9007199254740992），
//   写回时还会改掉原文。读成数值会丢位数的（含 9007199254740993.0 这类写法）和整数写法的账户号、币种、日期按文件原文取（v3.2.26：「单一日期文件过滤原始账单」按余额判断某天是否做过，
//   不能认到另一个账户的余额上）。
function parseBalanceSeedJson(text) {
  const identityFields = ['merchantId', 'currency', 'billDate'];
  const parsed = JSON.parse(text);
  // 工具写出的文件这几个字段都是文本，不需要按原文重读
  if (!Array.isArray(parsed) || !parsed.some((record) => record && identityFields.some((field) => typeof record[field] === 'number'))) {
    return parsed;
  }
  return JSON.parse(text, (key, value, context) => (
    identityFields.includes(key) && typeof value === 'number'
      && context && typeof context.source === 'string'
      && (/^-?\d+$/.test(context.source) || !isLosslessDecimalText(context.source, value))
      ? context.source
      : value
  ));
}

function readBalanceSeedRecords(storageRoot, bankName) {
  const filePath = getBalanceSeedFilePath(storageRoot, bankName);

  if (!fs.existsSync(filePath)) {
    return [];
  }

  try {
    const rawContent = fs.readFileSync(filePath, 'utf8');
    const parsed = parseBalanceSeedJson(rawContent);

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .map(toBalanceSeedRecord)
      .filter(isReadableBalanceSeedRecord);
  } catch (error) {
    throw new FileValidationError('FILE_READ', '本地余额种子文件损坏，请检查或删除后重试', {
      context: {
        balanceSeedFilePath: filePath
      },
      detailLines: [`余额种子文件：${filePath}`]
    });
  }
}

function normalizeBalanceSeedRecords(records) {
  if (!Array.isArray(records)) {
    throw new TypeError('余额种子记录必须是数组');
  }
  return records
    .map((record) => ({
      merchantId: normalizeCell(record.merchantId),
      currency: normalizeCell(record.currency),
      billDate: normalizeCell(record.billDate),
      endBalance: parseNumericValue(record.endBalance),
      templateName: normalizeCell(record.templateName),
      '生成方式': normalizeCell(record.generationMethod || record['生成方式']) || BALANCE_SEED_GENERATION_METHODS.manual,
      updatedAt: normalizeCell(record.updatedAt),
      ...(record.carryForward === true
        && (normalizeCell(record.generationMethod || record['生成方式']) === BALANCE_SEED_GENERATION_METHODS.calculated)
        ? { carryForward: true }
        : {}),
      ...seedSourceFilesField(record, normalizeCell(record.generationMethod || record['生成方式']))
    }))
    .filter((record) => record.merchantId !== '' && record.billDate !== '' && record.endBalance !== null)
    .sort((left, right) => {
      return `${left.merchantId}|${left.currency}|${left.billDate}`.localeCompare(
        `${right.merchantId}|${right.currency}|${right.billDate}`
      );
    });
}

function serializeBalanceSeedRecords(records) {
  return `${JSON.stringify(normalizeBalanceSeedRecords(records), null, 2)}\n`;
}

function writeBalanceSeedRecords(storageRoot, bankName, records) {
  const filePath = getBalanceSeedFilePath(storageRoot, bankName);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  fs.writeFileSync(filePath, serializeBalanceSeedRecords(records), 'utf8');
  return filePath;
}

// generationMethod 可选：只取指定生成方式的种子，可传一个值或数组（断档锚点只认银行原值口径的种子，
//   见 ORIGINAL_VALUE_SEED_GENERATION_METHODS）。
function findPreviousBalanceSeed(storageRoot, { bankName, merchantId, currency, beforeBillDate, generationMethod = '' }) {
  const methods = (Array.isArray(generationMethod) ? generationMethod : [generationMethod])
    .map((value) => normalizeCell(value))
    .filter((value) => value !== '');
  const records = readBalanceSeedRecords(storageRoot, bankName)
    .filter((record) => {
      return (
        record.merchantId === normalizeCell(merchantId) &&
        record.currency === normalizeCell(currency) &&
        record.billDate < normalizeCell(beforeBillDate) &&
        (!methods.length || methods.includes(record.generationMethod))
      );
    })
    .sort((left, right) => left.billDate.localeCompare(right.billDate));

  return records.length ? records[records.length - 1] : null;
}

function upsertBalanceSeedRecord(
  storageRoot,
  {
    templateName,
    merchantId,
    currency,
    billDate,
    endBalance,
    generationMethod = BALANCE_SEED_GENERATION_METHODS.manual,
    // 当天余额由哪些文件算出（见 readSeedSourceFiles）；不给出时记录不带来源，已有的随之去掉
    sourceFiles = null,
    overwrite = false
  }
) {
  const bankName = splitTemplateName(templateName).bankName;
  const records = readBalanceSeedRecords(storageRoot, bankName);
  const normalizedRecord = {
    merchantId: normalizeCell(merchantId),
    currency: normalizeCell(currency),
    billDate: normalizeCell(billDate),
    endBalance: parseNumericValue(endBalance),
    templateName: normalizeCell(templateName),
    generationMethod: normalizeCell(generationMethod) || BALANCE_SEED_GENERATION_METHODS.manual,
    updatedAt: new Date().toISOString(),
    ...(sourceFiles ? { sourceFiles } : {})
  };
  const existingIndex = records.findIndex((record) => {
    return (
      record.merchantId === normalizedRecord.merchantId &&
      record.currency === normalizedRecord.currency &&
      record.billDate === normalizedRecord.billDate
    );
  });

  if (existingIndex >= 0 && !overwrite) {
    return {
      status: 'confirm-overwrite',
      existingRecord: records[existingIndex],
      incomingRecord: normalizedRecord
    };
  }

  if (existingIndex >= 0) {
    records[existingIndex] = normalizedRecord;
  } else {
    records.push(normalizedRecord);
  }

  return {
    status: 'success',
    filePath: writeBalanceSeedRecords(storageRoot, bankName, records),
    record: normalizedRecord
  };
}

// 批量补入写入前留的备份（v3.2.24 余额校验，见 commitBalanceSeedRecords）。不以 .json 结尾，不会被当成余额文件列出。
function getBalanceSeedBackupPath(filePath) {
  return `${filePath}.补入前备份`;
}

// 正在写入、尚未写完的备份：写完并落盘后才发布为 getBalanceSeedBackupPath；同时也是同一余额文件的补入互斥标记。
function getBalanceSeedPendingBackupPath(filePath) {
  return `${filePath}.补入前备份.写入中`;
}

// 严格解码 UTF-8：遇到非法字节即失败（Buffer#toString 会把它换成 U+FFFD，写回时永久改掉原文）
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });
function decodeUtf8Strictly(buffer) {
  try {
    return STRICT_UTF8_DECODER.decode(buffer);
  } catch (_error) {
    return null;
  }
}

// 补入中断后怎么核对余额种子文件（release/v3.2.24 Codex 审查第 7 轮 P2）：先把现有文件另存，不让后续操作丢掉之后写入的记录；
//   「设置 → 余额管理」只能修改、删除记录，不能补回，缺的记录用文本编辑器复制回去。
//   BACKUP_RECOVERY_STEPS：有补入前的备份时（补入只会增加记录）；FIRST_CREATE_RECOVERY_STEPS：首次补入（补入前没有余额种子文件）
//   或无法确认进行到哪一步时
const BACKUP_RECOVERY_STEPS = '先把当前的余额种子文件和备份各另存一份，再逐条对比：当前文件包含备份里的全部记录（补入只会增加记录），就只删除备份；'
  + '缺了记录，就用文本编辑器把另存的当前文件里有、备份里没有的记录（之后制作网银账单、补录写入的）复制进备份，再用备份覆盖余额种子文件';
const FIRST_CREATE_RECOVERY_STEPS = '先另存一份余额种子文件（如有），再在「设置 → 余额管理」核对该银行的余额记录：记录完整就只删除「写入中」标记；'
  + '不完整再删除余额种子文件和标记后重试，另存的文件里有、重试后没有的记录（之后制作网银账单、补录写入的）用文本编辑器复制回余额种子文件';

function unsafeBalanceSeedFileError(filePath, detailLine, message = '本地余额种子文件中有无法识别的内容，为避免丢失已有余额，本次没有改动该文件；请检查或修复后重试') {
  return new FileValidationError('BALANCE_SEED_FILE_UNSAFE', message, {
    context: { balanceSeedFilePath: filePath },
    detailLines: [`余额种子文件：${filePath}`, detailLine]
  });
}

// 余额原文：JSON 数字取文件里的写法（JSON.parse 的 context.source），文本按 parseNumericValue 的读法去掉千分位逗号。
//   取不到原文时返回 null（按无法确认处理）。
function balanceSeedSourceText(rawRecord, numberSources) {
  const value = rawRecord.endBalance;
  if (typeof value === 'number') return numberSources.has(rawRecord) ? numberSources.get(rawRecord) : null;
  return normalizeCell(value).replaceAll(',', '');
}

// 无损读取（v3.2.24 余额校验）：文件不是记录数组，或其中有读不出来、写不回去的记录时报错——缺账户号、日期，余额不是
//   有限数值，或余额原文的位数超出数值能精确保存的范围（写回时会改成另一个数，补入一条记录就改动了历史余额）。
//   readBalanceSeedRecords 会跳过前几类记录；据此重写文件会把它们从磁盘上丢掉，批量补入前必须先确认整份文件读得回来、写得回去。
//   上一次批量补入中断后留下的备份还在时同样报错（余额文件可能只写了一半），由用户核对后处理。
//   返回 { records, content }：content 为本次读到的文件原文（Buffer；文件不存在时为 null），批量补入据此确认写入时文件没有变。
function readBalanceSeedFileStrict(storageRoot, bankName) {
  const filePath = getBalanceSeedFilePath(storageRoot, bankName);
  const backupPath = getBalanceSeedBackupPath(filePath);
  const pendingBackupPath = getBalanceSeedPendingBackupPath(filePath);
  if (fs.existsSync(backupPath)) {
    throw unsafeBalanceSeedFileError(
      filePath,
      `补入前的备份：${backupPath}`,
      '上一次补入余额时中断（或另一台电脑正在补入同一银行），余额种子文件可能不完整，本次没有改动该文件；'
        + `确认没有其他电脑正在补入后，${BACKUP_RECOVERY_STEPS}，然后重试`
    );
  }
  if (fs.existsSync(pendingBackupPath)) {
    let markerBytes = null;
    let markerReadError = null;
    try {
      markerBytes = fs.readFileSync(pendingBackupPath);
    } catch (error) {
      markerBytes = null;
      markerReadError = error;
    }
    const markerText = markerBytes ? markerBytes.toString('utf8') : null;
    // 按字节比较前缀：截断在汉字的 UTF-8 字节中间时，按文本解码会多出替换字符、与标记的任何前缀都不同（Codex 审查第 7 轮 P3）
    const isMarkerBytePrefixOf = (marker) => {
      const whole = Buffer.from(marker, 'utf8');
      return markerBytes.length < whole.length && whole.subarray(0, markerBytes.length).equals(markerBytes);
    };
    // 读不出来（权限、被占用等）：可能是首次补入的标记，也可能是没写完的备份，不能断言余额种子文件没有被改动
    //   （release/v3.2.24 Codex 审查第 5 轮 P2）
    if (markerReadError) {
      throw unsafeBalanceSeedFileError(
        filePath,
        `「写入中」标记：${pendingBackupPath}`,
        `上一次补入余额留下的「写入中」标记读不出来（${markerReadError.message || markerReadError}），无法确认上一次补入进行到哪一步，`
          + `余额种子文件可能已被改动。确认没有其他电脑正在补入后，${FIRST_CREATE_RECOVERY_STEPS}`
      );
    }
    if (markerText === COMPLETED_NEW_BALANCE_SEED_FILE_MARKER) {
      throw unsafeBalanceSeedFileError(
        filePath,
        `首次补入的标记：${pendingBackupPath}`,
        '上一次首次补入这家银行的余额已完整写入，只是标记没能删除；余额种子文件是完整的（之后制作网银账单、补录的记录也在里面），'
          + '请不要删除它，只删除这个标记，然后重试'
      );
    }
    // 标记是空的或只写了一部分（改写标记时中断）：可能是首次补入已写完余额、正在改写标记，也可能是备份刚开始写，无法确认
    //   上一次补入进行到哪一步（release/v3.2.24 Codex 审查第 6 轮 P3）
    if (markerText !== null && markerText !== NEW_BALANCE_SEED_FILE_MARKER && markerText !== COMPLETED_NEW_BALANCE_SEED_FILE_MARKER
      && (markerText.trim() === '' || isMarkerBytePrefixOf(NEW_BALANCE_SEED_FILE_MARKER)
        || isMarkerBytePrefixOf(COMPLETED_NEW_BALANCE_SEED_FILE_MARKER))) {
      throw unsafeBalanceSeedFileError(
        filePath,
        `「写入中」标记：${pendingBackupPath}`,
        '上一次补入余额留下的「写入中」标记不完整，无法确认上一次补入进行到哪一步，余额种子文件可能已被改动。确认没有其他电脑正在补入后，'
          + FIRST_CREATE_RECOVERY_STEPS
      );
    }
    if (markerText === NEW_BALANCE_SEED_FILE_MARKER) {
      // 中断后余额种子文件可能已被制作网银账单、补录加了记录：先核对，不直接删除（Codex 审查第 1 轮 P1）
      throw unsafeBalanceSeedFileError(
        filePath,
        `首次补入的标记：${pendingBackupPath}`,
        '上一次首次补入这家银行的余额时中断（或另一台电脑正在首次补入），补入前没有余额种子文件，现在的余额种子文件可能不完整；'
          + `确认没有其他电脑正在补入后，${FIRST_CREATE_RECOVERY_STEPS}`
      );
    }
    throw unsafeBalanceSeedFileError(
      filePath,
      `没有写完的备份：${pendingBackupPath}`,
      '上一次补入余额时在写备份的过程中中断（或另一台电脑正在补入同一银行），余额种子文件没有被改动；'
        + '确认没有其他电脑正在补入后删除这个没有写完的备份，然后重试'
    );
  }
  let content;
  try {
    content = fs.readFileSync(filePath);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { records: [], content: null };
    // 读不到文件（被占用、没有权限等）不等于文件损坏：还没有读到内容，不提示删除（release/v3.2.24 Codex 审查第 6 轮 P2）
    throw new FileValidationError(
      'FILE_READ',
      `读取余额种子文件失败（${error && error.message ? error.message : String(error)}），文件可能被其他程序占用或没有访问权限，`
        + '本次没有改动该文件；请关闭占用它的程序、确认有访问权限后重试，不要删除该文件',
      {
        context: { balanceSeedFilePath: filePath },
        detailLines: [`余额种子文件：${filePath}`]
      }
    );
  }
  // 文件开头有 UTF-8 BOM：严格解码会去掉它、读得出记录，余额管理与制作网银账单的读取（readBalanceSeedRecords）却读不了，
  //   两边对同一份文件的理解不同（Codex 审查第 10 轮）
  if (content.length >= 3 && content[0] === 0xEF && content[1] === 0xBB && content[2] === 0xBF) {
    throw unsafeBalanceSeedFileError(filePath, '文件开头有 UTF-8 BOM',
      '本地余额种子文件开头有 UTF-8 BOM，「设置 → 余额管理」与制作网银账单读不了这份文件，本次没有改动该文件；请用文本编辑器去掉 BOM（另存为不带 BOM 的 UTF-8）后重试');
  }
  const text = decodeUtf8Strictly(content);
  if (text === null) {
    throw unsafeBalanceSeedFileError(filePath, '文件不是有效的 UTF-8 编码（有无法识别的字节，写回会改掉其中的账号等原文）');
  }
  const numberSources = new Map();
  // 写成 JSON 数字的账号、币种、日期（历史或手工维护的文件）：读成字符串时按数值的写法，123456789012345678 变成
  //   123456789012345680，补入一条无关记录就会改写已有记录的主键（Codex 审查第 8 轮）。原文与数值写法不同的记下来，报错
  const unstableKeyRecords = new Set();
  let parsed;
  try {
    parsed = JSON.parse(text, function collectEndBalanceSource(key, value, context) {
      if (key === 'endBalance' && typeof value === 'number' && this && typeof this === 'object') {
        numberSources.set(this, context && typeof context.source === 'string' ? context.source : null);
      }
      if (['merchantId', 'currency', 'billDate'].includes(key) && typeof value === 'number' && this && typeof this === 'object'
        && !(context && typeof context.source === 'string' && context.source === String(value))) {
        unstableKeyRecords.add(this);
      }
      return value;
    });
  } catch (_error) {
    parsed = null;
  }
  if (!Array.isArray(parsed) || !parsed.every((record) => record && typeof record === 'object' && !Array.isArray(record))) {
    throw unsafeBalanceSeedFileError(filePath, '文件内容不是余额记录列表');
  }
  const records = parsed.map(toBalanceSeedRecord);
  const unreadable = records.filter((record) => !isReadableBalanceSeedRecord(record)).length;
  if (unreadable) {
    throw unsafeBalanceSeedFileError(filePath, `无法识别的记录：${unreadable} 条（缺账户号、日期，或余额不是数字）`);
  }
  // 余额读成非有限数值（如位数极多的数字文本读成 Infinity）的记录写回时会变成空值、下次读取被跳过；
  //   原文位数存不下的（100000000000000.01）写回时会变成另一个数
  const unwritable = records.filter((record, index) => (
    !Number.isFinite(record.endBalance) || !isLosslessDecimalText(balanceSeedSourceText(parsed[index], numberSources), record.endBalance)
  )).length;
  if (unwritable) {
    throw unsafeBalanceSeedFileError(filePath, `余额无法按原值写回的记录：${unwritable} 条（不是有限数值，或位数超出可精确保存的范围）`);
  }
  const unstableKeys = parsed.filter((record) => unstableKeyRecords.has(record)).length;
  if (unstableKeys) {
    throw unsafeBalanceSeedFileError(filePath, `账户号、币种或日期写成数字、按原样写回会改变写法的记录：${unstableKeys} 条（请把这些值改成带引号的文本）`);
  }
  return { records, content };
}

function readBalanceSeedRecordsStrict(storageRoot, bankName) {
  return readBalanceSeedFileStrict(storageRoot, bankName).records;
}

function readOpenFile(fd) {
  const size = fs.fstatSync(fd).size;
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const count = fs.readSync(fd, buffer, offset, size - offset, offset);
    if (count === 0) break;
    offset += count;
  }
  return offset === size ? buffer : buffer.subarray(0, offset);
}

function rewriteOpenFile(fd, content) {
  fs.ftruncateSync(fd, 0);
  let offset = 0;
  while (offset < content.length) offset += fs.writeSync(fd, content, offset, content.length - offset, offset);
  fs.fsyncSync(fd);
}

// 句柄与路径是不是同一个文件：按 bigint 取 dev + ino（Windows 的 64 位文件编号超过 2^53 时按 Number 比较会舍入成同一个数）
//   文件系统不提供文件编号（ino 为 0）时无法证明是同一个文件，按不同处理（Codex 审查第 10 轮：两个 0 编号会被当成相同）
function isSameFile(fd, filePath) {
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    const current = fs.statSync(filePath, { bigint: true });
    if (!opened.ino || !current.ino) return false;
    return opened.dev === current.dev && opened.ino === current.ino;
  } catch (_error) {
    return false;
  }
}

// 能确认路径已不存在，或已换成另一个文件（两边都有文件编号且不同）；读不到文件编号等无法确认的情况返回 false
function pathGoneOrReplaced(fd, filePath) {
  let current;
  try {
    current = fs.statSync(filePath, { bigint: true });
  } catch (error) {
    return Boolean(error && error.code === 'ENOENT');
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.ino || !current.ino) return false;
    return opened.dev !== current.dev || opened.ino !== current.ino;
  } catch (_error) {
    return false;
  }
}

// 只删除路径仍指向这个句柄所开文件时的路径（路径已被别的程序换成它们的文件时不删）
function removeIfSameFile(fd, filePath) {
  if (!isSameFile(fd, filePath)) return false;
  try {
    fs.rmSync(filePath, { force: true });
    return true;
  } catch (_error) {
    return false;
  }
}

function closeQuietly(fd) {
  try {
    fs.closeSync(fd);
  } catch (_error) {
    // 内容已落盘（或已按其他错误处理）：关闭失败不改变结果
  }
}

// identityKnown：确认路径上仍是本次写了一半的文件（只是删不掉）。无法确认时（读不到文件信息，可能已被同步盘等换成别的完整文件）
//   不断言文件不完整，提示先备份核对（release/v3.2.24 Codex 审查第 4 轮 P2）
function incompleteNewBalanceSeedFileError(filePath, pendingBackupPath, cause, { identityKnown = true } = {}) {
  const reason = cause && cause.message ? cause.message : String(cause);
  return new FileValidationError(
    'BALANCE_SEED_FILE_UNSAFE',
    identityKnown
      ? `首次补入写入余额种子文件失败（${reason}），写了一半的余额种子文件没能删除，内容不完整；请先删除该文件与同目录的「写入中」标记，再重新点击【开始运行】`
      : `首次补入写入余额种子文件失败（${reason}），且无法确认路径上的余额种子文件是不是本次写了一半的文件。请先备份并核对该文件：`
        + '是本次写了一半的就删除它与同目录的「写入中」标记；里面是完整的余额记录就只删除标记。之后重新点击【开始运行】',
    {
      context: { balanceSeedFilePath: filePath, balanceSeedPendingBackupPath: pendingBackupPath },
      detailLines: [identityKnown ? `余额种子文件（不完整，请删除）：${filePath}` : `余额种子文件（请先备份核对）：${filePath}`,
        `「写入中」标记：${pendingBackupPath}`]
    }
  );
}

// 写完并落盘后读不到路径上的文件信息，无法确认路径上是不是本次写的文件（release/v3.2.24 Codex 审查第 4 轮 P2）：不报「没有改动」，
//   保留「写入中」标记或补入前的备份，提示核对
function writeUnconfirmedBalanceSeedFileError(filePath, keptPath, { firstCreate }) {
  return new FileValidationError(
    'BALANCE_SEED_FILE_UNSAFE',
    firstCreate
      ? '余额已写入，但写入后无法确认路径上的余额种子文件是本次写的（读不到文件信息），本次补入结果未确认。'
        + `${FIRST_CREATE_RECOVERY_STEPS}；重试即重新点击【开始运行】`
      : '余额已写入，但写入后无法确认路径上的余额种子文件是本次写的（读不到文件信息），本次补入结果未确认。补入前的余额保存在备份文件中，'
        + `${BACKUP_RECOVERY_STEPS}，再重新点击【开始运行】`,
    {
      context: { balanceSeedFilePath: filePath, [firstCreate ? 'balanceSeedPendingBackupPath' : 'balanceSeedBackupPath']: keptPath },
      detailLines: [`余额种子文件：${filePath}`, firstCreate ? `「写入中」标记：${keptPath}` : `补入前的备份：${keptPath}`]
    }
  );
}

function changedBalanceSeedFileError(filePath) {
  return new FileValidationError(
    'BALANCE_SEED_FILE_CHANGED',
    '余额种子文件在本次补入期间被改动（如其他程序或同步盘写入），本次没有改动该文件；请重新点击【开始运行】',
    { context: { balanceSeedFilePath: filePath }, detailLines: [`余额种子文件：${filePath}`] }
  );
}

// 补入依赖文件编号确认改写期间文件没有被替换、清理时只删本次所开的文件；文件系统不提供文件编号时不改动（Codex 审查第 10 轮）
function identityUnavailableBalanceSeedFileError(filePath) {
  return new FileValidationError(
    'BALANCE_SEED_FILE_UNSAFE',
    '余额种子文件所在的文件夹不提供文件编号（如部分网络盘、同步盘），无法确认补入期间余额文件没有被替换，本次没有改动该文件；'
      + '请把数据目录放在本地磁盘后重新点击【开始运行】',
    { context: { balanceSeedFilePath: filePath }, detailLines: [`余额种子文件：${filePath}`] }
  );
}

// 首次创建余额文件时「写入中」标记的内容（已有文件时标记里是原文件的完整备份）：中断后据此给出首次创建的恢复提示
const NEW_BALANCE_SEED_FILE_MARKER = '首次补入：补入前没有余额种子文件';
// 首次补入已写完、落盘，只是标记删不掉（如被占用）时改写成这段（release/v3.2.24 Codex 审查第 1 轮 P1）：之后的制作网银账单、
//   人工补录可能已往余额种子文件里加了记录，恢复提示不能再让用户删除余额种子文件
const COMPLETED_NEW_BALANCE_SEED_FILE_MARKER = '首次补入已完成：余额种子文件已完整写入，只是这个标记没有删掉';

function busyBalanceSeedFileError(filePath, lockPath) {
  return new FileValidationError(
    'BALANCE_SEED_FILE_CHANGED',
    '余额种子文件正在被另一次补入改写（如另一台电脑同时在补入同一银行），本次没有改动该文件；请稍后重新点击【开始运行】',
    { context: { balanceSeedFilePath: filePath }, detailLines: [`余额种子文件：${filePath}`, `正在使用的备份：${lockPath}`] }
  );
}

// 把写完的备份按排他方式发布到正式名称：硬链接在目标已存在时失败，不会覆盖另一次补入的备份。文件系统不支持硬链接时
//   退回「确认目标不存在再改名」。返回 false 表示正式名称已被占用（另一次补入正在进行）。
//   硬链接发布后「写入中」副本删不掉（如被占用）时撤回本次发布的正式备份并报错，不改写余额文件：留着副本继续改写，本次虽然
//   成功，下次读取却会因副本被拦住，并提示「余额种子文件没有被改动」（与实际不符）。撤回后副本还在，提示与实际一致。
function publishBackupExclusively(pendingPath, backupPath, filePath) {
  try {
    fs.linkSync(pendingPath, backupPath);
  } catch (error) {
    if (error && error.code === 'EEXIST') return false;
    if (!error || !['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EINVAL'].includes(error.code)) throw error;
    if (fs.existsSync(backupPath)) return false;
    fs.renameSync(pendingPath, backupPath);
    return true;
  }
  try {
    fs.rmSync(pendingPath, { force: true });
  } catch (_error) {
    try {
      fs.rmSync(backupPath, { force: true });
    } catch (_cleanupError) {
      // 正式备份也删不掉：两个文件都是原内容，下次读取按残留备份提示
    }
    throw unsafeBalanceSeedFileError(filePath, `没能删除的副本：${pendingPath}`,
      '补入前备份的「写入中」副本删不掉（可能被其他程序占用），本次没有改动余额种子文件；请确认没有其他电脑正在补入同一银行后删除该副本，再重新点击【开始运行】');
  }
  return true;
}

// 批量补入的落盘（v3.2.24 余额校验）：原文件存在时先把原内容完整写进备份并落盘，再原地改写余额文件，成功后删除备份。
//   原地改写而不是「写临时文件再改名」：改名会换掉文件编号，生成链按文件身份记着的人工补录保护（getBalanceSeedFileIdentity）
//   会失效。改写中途失败（磁盘满等）时把原内容写回、删除备份；写回也失败或进程中途退出时备份留在原处，
//   readBalanceSeedRecordsStrict 下次读取时据此报错，不会在只写了一半的文件上继续。
// 备份先排他创建为「写入中」副本（getBalanceSeedPendingBackupPath，已存在即另一次补入正在写备份），写完并落盘后才按排他方式
//   发布为正式备份（publishBackupExclusively，正式备份已存在即另一次补入正在改写）：正式备份一定是完整的原内容，未取得的
//   一方不改写余额文件、不删除对方的备份。写备份中途失败时余额文件还没动过，删除本次的副本即可。
// expectedContent：合并 records 时读到的文件原文（readBalanceSeedFileStrict 的 content，文件不存在为 null）。落盘前读到的
//   与它不同（其间被别的程序写入）时不写：records 是按旧内容合并的，写下去会丢掉期间新增的记录。备份发布后、截断前用
//   待写文件的句柄再核对一次内容；改写完后核对路径仍指向这个文件（期间被别的程序整个替换时，写进去的是已被换下的旧文件，
//   路径上是对方的内容，按被改动报错）。文件原本不存在时排他创建，其间被别的程序创建了就按被改动报错；写完同样核对路径
//   仍指向本次创建的文件。清理只删除路径仍指向本次所开文件的，不删除对方的文件。
// 返回 { filePath, backupLeftPath }：余额已写完、只是备份没能删除（如被占用）时 backupLeftPath 为备份路径，补入照常算成功。
function commitBalanceSeedRecords(storageRoot, bankName, records, { expectedContent } = {}) {
  const filePath = getBalanceSeedFilePath(storageRoot, bankName);
  const backupPath = getBalanceSeedBackupPath(filePath);
  const pendingBackupPath = getBalanceSeedPendingBackupPath(filePath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // 文件系统不提供文件编号时，任何一步都无法确认路径仍指向本次所开的文件：开始前就停止，不留下标记或备份
  if (!fs.statSync(path.dirname(filePath), { bigint: true }).ino) throw identityUnavailableBalanceSeedFileError(filePath);
  const content = Buffer.from(serializeBalanceSeedRecords(records), 'utf8');
  let original = null;
  try {
    original = fs.readFileSync(filePath);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  if (expectedContent !== undefined) {
    const unchanged = original === null || expectedContent === null
      ? original === expectedContent
      : Buffer.isBuffer(expectedContent) && original.equals(expectedContent);
    if (!unchanged) throw changedBalanceSeedFileError(filePath);
  }
  if (original === null) {
    // 新建文件同样先排他取得「写入中」副本作为互斥，持有到写完并落盘（或清理完）为止（Codex 审查第 9 轮）：否则另一次补入能在
    //   本次落盘前读到完整内容、按已有文件原地追加并报告成功，本次落盘失败清理时会连同对方的记录一起删掉。
    //   标记里写明是首次创建（中断后的恢复提示据此说明：没有原文件可恢复，删除不完整的余额文件与标记即可）
    let lockFd;
    try {
      lockFd = fs.openSync(pendingBackupPath, 'wx');
    } catch (error) {
      if (error && error.code === 'EEXIST') throw busyBalanceSeedFileError(filePath, pendingBackupPath);
      throw error;
    }
    let succeeded = false;
    let markerRemoved = false;
    // 写了一半的新文件没能删掉（release/v3.2.24 Codex 审查第 2 轮 P2 ⚠️ 资金口径）：保留「写入中」标记，否则下次严格读取会接受这份
    //   不完整的文件，重跑时把里面的记录当成已有记录
    let incompleteLeft = false;
    try {
      rewriteOpenFile(lockFd, Buffer.from(NEW_BALANCE_SEED_FILE_MARKER, 'utf8'));
      if (!fs.fstatSync(lockFd, { bigint: true }).ino) throw identityUnavailableBalanceSeedFileError(filePath);
      if (fs.existsSync(backupPath)) throw busyBalanceSeedFileError(filePath, backupPath);
      let fd;
      try {
        fd = fs.openSync(filePath, 'wx');
      } catch (error) {
        if (error && error.code === 'EEXIST') throw changedBalanceSeedFileError(filePath);
        throw error;
      }
      try {
        try {
          rewriteOpenFile(fd, content);
        } catch (error) {
          // 本次新建的文件没有可丢的旧余额：去掉写了一半的文件（只删除路径仍指向本次创建的文件时）
          // 删不掉，或无法确认路径上是不是本次的文件（读不到文件编号等，Codex 审查第 3 轮 P2）：保留标记。只有删掉了、或确认路径
          //   已不存在 / 已换成别的文件时才照常清理标记
          if (!removeIfSameFile(fd, filePath) && !pathGoneOrReplaced(fd, filePath)) {
            incompleteLeft = true;
            throw incompleteNewBalanceSeedFileError(filePath, pendingBackupPath, error, { identityKnown: isSameFile(fd, filePath) });
          }
          throw error;
        }
        // 写入期间路径被换成了别的文件：本次内容写进了被换下的文件，路径上是对方的内容，补入没有生效。读不到文件信息、无法确认时
        //   保留标记，不报「没有改动」
        if (!isSameFile(fd, filePath)) {
          if (!pathGoneOrReplaced(fd, filePath)) {
            incompleteLeft = true;
            throw writeUnconfirmedBalanceSeedFileError(filePath, pendingBackupPath, { firstCreate: true });
          }
          throw changedBalanceSeedFileError(filePath);
        }
      } finally {
        closeQuietly(fd);
      }
      succeeded = true;
    } finally {
      if (succeeded) {
        try {
          rewriteOpenFile(lockFd, Buffer.from(COMPLETED_NEW_BALANCE_SEED_FILE_MARKER, 'utf8'));
        } catch (_error) {
          // 改写不了时标记保持「写入中」：下次运行按中断提示，先核对余额种子文件
        }
      }
      markerRemoved = incompleteLeft ? false : removeIfSameFile(lockFd, pendingBackupPath);
      closeQuietly(lockFd);
    }
    // 余额已写完、只是标记删不掉（如被占用）：照常算成功，标记路径随 backupLeftPath 带出提示用户（下次运行前须处理）
    return { filePath, backupLeftPath: succeeded && !markerRemoved && fs.existsSync(pendingBackupPath) ? pendingBackupPath : '' };
  }

  // 1. 排他取得「写入中」副本并写入完整原内容
  let pendingFd;
  try {
    pendingFd = fs.openSync(pendingBackupPath, 'wx');
  } catch (error) {
    if (error && error.code === 'EEXIST') throw busyBalanceSeedFileError(filePath, pendingBackupPath);
    throw error;
  }
  try {
    rewriteOpenFile(pendingFd, original);
  } catch (error) {
    removeIfSameFile(pendingFd, pendingBackupPath);
    closeQuietly(pendingFd);
    throw error;
  }
  if (!isSameFile(pendingFd, pendingBackupPath)) {
    closeQuietly(pendingFd);
    throw busyBalanceSeedFileError(filePath, pendingBackupPath);
  }
  closeQuietly(pendingFd);
  // 2. 发布为正式备份（排他）
  let published;
  try {
    published = publishBackupExclusively(pendingBackupPath, backupPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(pendingBackupPath, { force: true });
    } catch (_cleanupError) {
      // 保留原错误
    }
    throw error;
  }
  if (!published) {
    try {
      fs.rmSync(pendingBackupPath, { force: true });
    } catch (_cleanupError) {
      // 保留原错误
    }
    throw busyBalanceSeedFileError(filePath, backupPath);
  }
  const removeBackup = () => {
    try {
      fs.rmSync(backupPath, { force: true });
      return true;
    } catch (_cleanupError) {
      return false;
    }
  };
  // 3. 用待写文件的句柄再核对一次内容，原地改写
  let fd;
  try {
    fd = fs.openSync(filePath, 'r+');
  } catch (error) {
    // 没有动过原文件：去掉备份；文件已被移走或替换时按被改动报错
    removeBackup();
    if (error && error.code === 'ENOENT') throw changedBalanceSeedFileError(filePath);
    throw error;
  }
  try {
    if (!fs.fstatSync(fd, { bigint: true }).ino) {
      removeBackup();
      throw identityUnavailableBalanceSeedFileError(filePath);
    }
    let current;
    try {
      current = readOpenFile(fd);
    } catch (error) {
      removeBackup();
      throw error;
    }
    if (!current.equals(original)) {
      removeBackup();
      throw changedBalanceSeedFileError(filePath);
    }
    try {
      rewriteOpenFile(fd, content);
    } catch (error) {
      let restored = false;
      try {
        rewriteOpenFile(fd, original);
        restored = true;
      } catch (_restoreError) {
        restored = false;
      }
      if (restored) {
        // 原内容已写回；备份删不掉时下次读取会提示核对，保留原错误
        removeBackup();
        throw error;
      }
      // 写入与写回都失败时，路径上可能已被同步程序等换成了另一份完整文件：确认仍是本次改写的文件才提示用备份覆盖
      //   （release/v3.2.24 Codex 审查第 5 轮 P2）
      const stillSameFile = isSameFile(fd, filePath);
      throw new FileValidationError(
        'BALANCE_SEED_WRITE_INTERRUPTED',
        stillSameFile
          ? '余额写入中断，余额种子文件可能不完整；补入前的余额已保存在备份文件中，请用备份覆盖余额种子文件后重试'
          : '余额写入中断，且无法确认路径上的余额种子文件是不是本次改写的文件（可能已被其他程序替换）。补入前的余额已保存在备份文件中，'
            + `${BACKUP_RECOVERY_STEPS}，然后重试`,
        {
          context: { balanceSeedFilePath: filePath, balanceSeedBackupPath: backupPath },
          detailLines: [`余额种子文件：${filePath}`, `补入前的备份：${backupPath}`]
        }
      );
    }
    if (!isSameFile(fd, filePath)) {
      // 读不到文件信息、无法确认路径上是不是本次改写的文件：保留备份，提示核对（Codex 审查第 4 轮 P2）
      if (!pathGoneOrReplaced(fd, filePath)) throw writeUnconfirmedBalanceSeedFileError(filePath, backupPath, { firstCreate: false });
      // 改写期间路径被换成了别的文件：新内容写进了被换下的旧文件，路径上是对方的内容，本次补入没有生效
      removeBackup();
      throw changedBalanceSeedFileError(filePath);
    }
  } finally {
    closeQuietly(fd);
  }
  // 新内容已写完并落盘：备份删不掉（Windows 上被占用等）不影响这次补入，交给调用方提示用户处理
  return { filePath, backupLeftPath: removeBackup() ? '' : backupPath };
}

// 批量补入（v3.2.24 余额校验；v3.2.25 自动化无交易结转）：整份文件读一次、写一次。只追加文件里没有的 账号 + 币种 + 日期，已有记录原样保留；
//   写入前按 readBalanceSeedRecordsStrict 确认文件读得回来。返回 { filePath, written, existing, spellingConflicts, backupLeftPath }：
//   written 为实际追加的记录；existing 为 [{ incoming, record, recordCount, records }]——写入时文件里已有同键记录（读取比对之后被
//   别处写入，或本批内重复）的不覆盖，交回调用方按已有记录处理；recordCount 为文件里该键的记录条数（大于 1 时 record
//   只是其中一条，调用方按重复记录处理），records 为这些记录。没有可追加的记录时不写文件。
//   币种写法按本次重读到的文件确定（release/v3.2.24 Codex 审查第 5 轮 P2 ⚠️ 资金口径）：该账号（同一账号、大写后相同的币种）
//   已有记录只有一种写法时沿用它（制作网银账单按币种原文分账户），没有已有记录时用传入的写法；有多种写法时不写，放进
//   spellingConflicts（[{ incoming, spellings }]）交回调用方。
//   exactCurrency（v3.2.25 自动化无交易结转，合入 release/v3.2.24 时加）：按币种原文查重、按传入的写法写入，不沿用、不判冲突——
//   结转按制作网银账单的口径逐账户（币种原文）补缺日，usd 与 USD 是两个账户，各自的缺日都要补上。
//   落盘见 commitBalanceSeedRecords：写入中途失败时原有余额仍可恢复；落盘前文件被改动时不写；backupLeftPath 为
//   已写完但没能删除的备份（没有时为 ''）。
function appendMissingBalanceSeedRecords(storageRoot, bankName, incomingRecords, { generationMethod, exactCurrency = false } = {}) {
  const { records, content } = readBalanceSeedFileStrict(storageRoot, bankName);
  // 币种按大写比较，与余额校验的比对同一口径（已有 usd 记录时不再补 USD，release/v3.2.24 Codex 审查第 2 轮 P1）；写入的记录保留原写法
  const currencyKeyOf = (record) => (exactCurrency ? String(record.currency ?? '') : String(record.currency ?? '').toUpperCase());
  const keyOf = (record) => JSON.stringify([record.merchantId, currencyKeyOf(record), record.billDate]);
  const recordsByKey = new Map();
  const accountKeyOf = (record) => JSON.stringify([record.merchantId, currencyKeyOf(record)]);
  const spellingsByAccount = new Map();
  const noteRecord = (record) => {
    if (!recordsByKey.has(keyOf(record))) recordsByKey.set(keyOf(record), []);
    recordsByKey.get(keyOf(record)).push(record);
    if (!spellingsByAccount.has(accountKeyOf(record))) spellingsByAccount.set(accountKeyOf(record), new Set());
    spellingsByAccount.get(accountKeyOf(record)).add(String(record.currency ?? ''));
  };
  records.forEach(noteRecord);
  const updatedAt = new Date().toISOString();
  const written = [];
  const existing = [];
  const spellingConflicts = [];

  (Array.isArray(incomingRecords) ? incomingRecords : []).forEach((incoming) => {
    const normalizedRecord = {
      merchantId: normalizeCell(incoming.merchantId),
      currency: normalizeCell(incoming.currency),
      billDate: normalizeCell(incoming.billDate),
      endBalance: parseNumericValue(incoming.endBalance),
      templateName: normalizeCell(incoming.templateName),
      generationMethod: normalizeCell(generationMethod) || BALANCE_SEED_GENERATION_METHODS.manual,
      updatedAt,
      // v3.2.25：自动化无交易结转补入的记录带 carryForward 标记（只在生成方式为「通过发生额计算」时写入文件）
      ...(incoming.carryForward === true ? { carryForward: true } : {})
    };
    if (normalizedRecord.merchantId === '' || normalizedRecord.billDate === '' || !Number.isFinite(normalizedRecord.endBalance)) {
      throw new TypeError('补入的余额记录缺账户号、日期，或余额不是有限数值');
    }
    const key = keyOf(normalizedRecord);
    if (recordsByKey.has(key)) {
      const sameKey = recordsByKey.get(key);
      existing.push({ incoming, record: sameKey[sameKey.length - 1], recordCount: sameKey.length, records: sameKey.slice() });
      return;
    }
    const spellings = spellingsByAccount.get(accountKeyOf(normalizedRecord));
    if (spellings && spellings.size > 1) {
      spellingConflicts.push({ incoming, spellings: [...spellings] });
      return;
    }
    if (spellings && spellings.size === 1) normalizedRecord.currency = [...spellings][0];
    noteRecord(normalizedRecord);
    records.push(normalizedRecord);
    written.push({ incoming, record: normalizedRecord });
  });

  if (!written.length) {
    return { filePath: getBalanceSeedFilePath(storageRoot, bankName), written, existing, spellingConflicts, backupLeftPath: '' };
  }
  const { filePath, backupLeftPath } = commitBalanceSeedRecords(storageRoot, bankName, records, { expectedContent: content });
  return { filePath, written, existing, spellingConflicts, backupLeftPath };
}

// 整批导入（v3.2.25 余额管理【导入余额】）：整份文件无损读取一次、写一次，要么全部写入、要么一条不写。
//   entries：[{ merchantId, currency, billDate, endBalance, templateName, expected }]
//     expected 为 null：预检时文件里没有这个 账号 + 币种 + 日期（新增）；
//     expected 为 { endBalance, generationMethod, templateName, updatedAt }：预检时看到的已有记录（替换）。
//   写入前逐条核对：新增的键现在已有记录、替换的记录已不是预检时的那一条（或同键有多条）即冲突。有任何一条冲突时整批
//   不写，返回 conflicts（用户确认的是预检时的内容，不在变化后的文件上部分写入）。
//   返回 { filePath, added, replaced: [{ previous, record }], conflicts: [{ entry, record }], backupLeftPath }。
//   落盘见 commitBalanceSeedRecords：先备份再原地改写，读取之后文件被改动时不写（按被改动报错）。
function importBalanceSeedRecords(storageRoot, bankName, entries, { generationMethod, now = new Date() } = {}) {
  const { records, content } = readBalanceSeedFileStrict(storageRoot, bankName);
  const filePath = getBalanceSeedFilePath(storageRoot, bankName);
  const keyOf = (record) => JSON.stringify([record.merchantId, record.currency, record.billDate]);
  const indexesByKey = new Map();
  records.forEach((record, index) => {
    const key = keyOf(record);
    if (!indexesByKey.has(key)) indexesByKey.set(key, []);
    indexesByKey.get(key).push(index);
  });
  const updatedAt = now.toISOString();
  const method = normalizeCell(generationMethod) || BALANCE_SEED_GENERATION_METHODS.manual;
  const nextRecords = records.slice();
  const added = [];
  const replaced = [];
  const conflicts = [];
  const seen = new Set();

  (Array.isArray(entries) ? entries : []).forEach((entry) => {
    const record = {
      merchantId: normalizeCell(entry && entry.merchantId),
      currency: normalizeCell(entry && entry.currency),
      billDate: normalizeCell(entry && entry.billDate),
      endBalance: parseNumericValue(entry && entry.endBalance),
      templateName: normalizeCell(entry && entry.templateName),
      generationMethod: method,
      updatedAt
    };
    if (record.merchantId === '' || record.billDate === '' || !Number.isFinite(record.endBalance)) {
      throw new TypeError('导入的余额记录缺账户号、日期，或余额不是有限数值');
    }
    const key = keyOf(record);
    if (seen.has(key)) throw new TypeError('导入的余额记录里同一账户号、币种、日期出现多次');
    seen.add(key);
    const indexes = indexesByKey.get(key) || [];
    const expected = entry.expected && typeof entry.expected === 'object' ? entry.expected : null;
    if (!expected) {
      if (indexes.length) {
        conflicts.push({ entry, record: records[indexes[0]] });
        return;
      }
      nextRecords.push(record);
      added.push(record);
      return;
    }
    const current = indexes.length === 1 ? records[indexes[0]] : null;
    const unchanged = current
      && current.endBalance === parseNumericValue(expected.endBalance)
      && current.generationMethod === normalizeCell(expected.generationMethod)
      && current.templateName === normalizeCell(expected.templateName)
      && current.updatedAt === normalizeCell(expected.updatedAt);
    if (!unchanged) {
      conflicts.push({ entry, record: indexes.length ? records[indexes[0]] : null });
      return;
    }
    nextRecords[indexes[0]] = record;
    replaced.push({ previous: current, record });
  });

  if (conflicts.length || (!added.length && !replaced.length)) {
    return { filePath, added: [], replaced: [], conflicts, backupLeftPath: '' };
  }
  const committed = commitBalanceSeedRecords(storageRoot, bankName, nextRecords, { expectedContent: content });
  return { filePath: committed.filePath, added, replaced, conflicts, backupLeftPath: committed.backupLeftPath };
}

module.exports = {
  BALANCE_SEED_CARRY_FORWARD_LABEL,
  BALANCE_SEED_GENERATION_METHODS,
  ORIGINAL_VALUE_SEED_GENERATION_METHODS,
  appendMissingBalanceSeedRecords,
  canonicalDecimalText,
  decimalTextOfNumber,
  describeOriginalValueSeedSource,
  findPreviousBalanceSeed,
  formatBalanceSeedGenerationMethod,
  importBalanceSeedRecords,
  isLosslessDecimalText,
  formatBalanceSeedRecordMethod,
  isCarryForwardSeedRecord,
  isOriginalValueSeedMethod,
  getBalanceSeedBackupPath,
  getBalanceSeedPendingBackupPath,
  getBalanceSeedFileIdentity,
  getBalanceSeedFilePath,
  getBalanceSeedsDir,
  listBalanceSeedBankNames,
  normalizeBalanceSeedRecords,
  readBalanceSeedRecords,
  readBalanceSeedRecordsStrict,
  serializeBalanceSeedRecords,
  splitTemplateName,
  upsertBalanceSeedRecord,
  writeBalanceSeedRecords
};
