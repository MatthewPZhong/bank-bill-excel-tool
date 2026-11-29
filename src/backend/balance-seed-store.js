const fs = require('node:fs');
const path = require('node:path');
const { FileValidationError, normalizeCell, parseNumericValue } = require('./file-service');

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

// 界面、提示与活动日志里显示的生成方式；未知值原样显示。
const BALANCE_SEED_GENERATION_METHOD_LABELS = Object.freeze({
  [BALANCE_SEED_GENERATION_METHODS.statement]: '明细账单里的余额'
});

function formatBalanceSeedGenerationMethod(generationMethod) {
  const value = String(generationMethod === null || generationMethod === undefined ? '' : generationMethod).trim();
  return BALANCE_SEED_GENERATION_METHOD_LABELS[value] || value;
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

function readBalanceSeedRecords(storageRoot, bankName) {
  const filePath = getBalanceSeedFilePath(storageRoot, bankName);

  if (!fs.existsSync(filePath)) {
    return [];
  }

  try {
    const rawContent = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(rawContent);

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .map((record) => ({
        merchantId: normalizeCell(record.merchantId),
        currency: normalizeCell(record.currency),
        billDate: normalizeCell(record.billDate),
        endBalance: parseNumericValue(record.endBalance),
        templateName: normalizeCell(record.templateName),
        generationMethod: normalizeCell(record['生成方式'] || record.generationMethod) || BALANCE_SEED_GENERATION_METHODS.manual,
        updatedAt: normalizeCell(record.updatedAt)
      }))
      .filter((record) => record.merchantId !== '' && record.billDate !== '' && record.endBalance !== null);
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
      updatedAt: normalizeCell(record.updatedAt)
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
    updatedAt: new Date().toISOString()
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

// 无损读取（v3.2.24 余额校验）：文件不是记录数组，或其中有读不出来的记录（缺账户号、日期，余额不是数字）时报错。
//   readBalanceSeedRecords 会跳过这类记录；据此重写文件会把它们从磁盘上丢掉，批量补入前必须先确认整份文件读得回来。
function readBalanceSeedRecordsStrict(storageRoot, bankName) {
  const filePath = getBalanceSeedFilePath(storageRoot, bankName);
  if (!fs.existsSync(filePath)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_error) {
    parsed = null;
  }
  const records = Array.isArray(parsed) && parsed.every((record) => record && typeof record === 'object' && !Array.isArray(record))
    ? readBalanceSeedRecords(storageRoot, bankName)
    : null;
  if (!records || records.length !== parsed.length) {
    throw new FileValidationError(
      'BALANCE_SEED_FILE_UNSAFE',
      '本地余额种子文件中有无法识别的内容，为避免丢失已有余额，本次没有改动该文件；请检查或修复后重试',
      {
        context: { balanceSeedFilePath: filePath },
        detailLines: [
          `余额种子文件：${filePath}`,
          records ? `无法识别的记录：${parsed.length - records.length} 条（缺账户号、日期，或余额不是数字）` : '文件内容不是余额记录列表'
        ]
      }
    );
  }
  return records;
}

// 批量补入（v3.2.24 余额校验）：整份文件读一次、写一次。只追加文件里没有的 账号 + 币种 + 日期，已有记录原样保留；
//   写入前按 readBalanceSeedRecordsStrict 确认文件读得回来。返回 { filePath, written, existing }：
//   written 为实际追加的记录；existing 为 [{ incoming, record }]——写入时文件里已有同键记录（读取比对之后被别处写入，
//   或本批内重复）的不覆盖，交回调用方按已有记录处理。没有可追加的记录时不写文件。
function appendMissingBalanceSeedRecords(storageRoot, bankName, incomingRecords, { generationMethod } = {}) {
  const records = readBalanceSeedRecordsStrict(storageRoot, bankName);
  const keyOf = (record) => JSON.stringify([record.merchantId, record.currency, record.billDate]);
  const byKey = new Map(records.map((record) => [keyOf(record), record]));
  const updatedAt = new Date().toISOString();
  const written = [];
  const existing = [];

  (Array.isArray(incomingRecords) ? incomingRecords : []).forEach((incoming) => {
    const normalizedRecord = {
      merchantId: normalizeCell(incoming.merchantId),
      currency: normalizeCell(incoming.currency),
      billDate: normalizeCell(incoming.billDate),
      endBalance: parseNumericValue(incoming.endBalance),
      templateName: normalizeCell(incoming.templateName),
      generationMethod: normalizeCell(generationMethod) || BALANCE_SEED_GENERATION_METHODS.manual,
      updatedAt
    };
    if (normalizedRecord.merchantId === '' || normalizedRecord.billDate === '' || normalizedRecord.endBalance === null) {
      throw new TypeError('补入的余额记录缺账户号、日期或余额');
    }
    const key = keyOf(normalizedRecord);
    if (byKey.has(key)) {
      existing.push({ incoming, record: byKey.get(key) });
      return;
    }
    byKey.set(key, normalizedRecord);
    records.push(normalizedRecord);
    written.push({ incoming, record: normalizedRecord });
  });

  const filePath = written.length
    ? writeBalanceSeedRecords(storageRoot, bankName, records)
    : getBalanceSeedFilePath(storageRoot, bankName);
  return { filePath, written, existing };
}

module.exports = {
  BALANCE_SEED_GENERATION_METHODS,
  ORIGINAL_VALUE_SEED_GENERATION_METHODS,
  appendMissingBalanceSeedRecords,
  findPreviousBalanceSeed,
  formatBalanceSeedGenerationMethod,
  isOriginalValueSeedMethod,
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
