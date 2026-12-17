'use strict';

// v3.2.25 Billflow 自动化：交换目录的读写（spec §4.3）。
//   inbox 只读：不改写、不删除其中任何文件；只写 outbox 中与任务同名的文件夹。
//   路径一律由交换目录 + 已校验的单层文件名拼出，不使用 request.json 里的任何路径。

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const {
  AutomationTaskError,
  DONE_FILE_NAME,
  INBOX_DIR_NAME,
  OUTBOX_DIR_NAME,
  PROCESSED_FILE_NAME,
  READY_FILE_NAME,
  REQUEST_FILE_NAME,
  RESERVED_OUTBOX_NAMES,
  RESULT_FILE_NAME,
  isSafeSingleName
} = require('./exchange-protocol');

// request.json 只是一份任务说明，远小于此；超出即视为无效，不整份读入。
const REQUEST_MAX_BYTES = 1024 * 1024;

function lstatOrNull(fsImpl, filePath) {
  try {
    return fsImpl.lstatSync(filePath);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
}

function isRegularFile(fsImpl, filePath) {
  const stat = lstatOrNull(fsImpl, filePath);
  return Boolean(stat && stat.isFile());
}

function hashFile(filePath, fsImpl = fs) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    let bytes = 0;
    const stream = fsImpl.createReadStream(filePath);
    stream.on('data', (chunk) => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', () => resolve({ sha256: hash.digest('hex'), bytes }));
  });
}

function createExchangeIo({ fsImpl = fs } = {}) {
  function inboxDirectory(root, folderName) {
    return path.join(root, INBOX_DIR_NAME, folderName);
  }

  function outboxDirectory(root, folderName) {
    return path.join(root, OUTBOX_DIR_NAME, folderName);
  }

  // 交换目录是否存在；不存在时自动化空转（spec A3）。
  function rootAvailable(root) {
    const stat = lstatOrNull(fsImpl, path.join(root, INBOX_DIR_NAME));
    return Boolean(stat && stat.isDirectory());
  }

  // 待处理的任务文件夹：inbox 下的真实文件夹（不跟随符号链接），有 READY、没有 PROCESSED，按名称排序。
  function listReadyFolders(root) {
    const inboxRoot = path.join(root, INBOX_DIR_NAME);
    let entries;
    try {
      entries = fsImpl.readdirSync(inboxRoot, { withFileTypes: true });
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return [];
      throw error;
    }
    return entries
      .filter((entry) => entry.isDirectory() && isSafeSingleName(entry.name))
      .map((entry) => entry.name)
      .filter((name) => {
        const directory = path.join(inboxRoot, name);
        return isRegularFile(fsImpl, path.join(directory, READY_FILE_NAME))
          && !lstatOrNull(fsImpl, path.join(directory, PROCESSED_FILE_NAME));
      })
      .sort((left, right) => left.localeCompare(right));
  }

  // READY 的修改时间（毫秒）：用来识别“同一次投递”。READY 已不在（Billflow 已验收或撤回）时返回 null。
  function readReadyMtimeMs(root, folderName) {
    const stat = lstatOrNull(fsImpl, path.join(inboxDirectory(root, folderName), READY_FILE_NAME));
    return stat && stat.isFile() ? Math.trunc(stat.mtimeMs) : null;
  }

  function readRequestText(root, folderName) {
    const filePath = path.join(inboxDirectory(root, folderName), REQUEST_FILE_NAME);
    const stat = lstatOrNull(fsImpl, filePath);
    if (!stat || !stat.isFile()) {
      throw new AutomationTaskError('AUTOMATION_REQUEST_INVALID', 'request.json 无效：任务文件夹里没有 request.json');
    }
    if (stat.size > REQUEST_MAX_BYTES) {
      throw new AutomationTaskError('AUTOMATION_REQUEST_INVALID', 'request.json 无效：文件过大');
    }
    // 严格按 UTF-8 解码（开头的 BOM 去掉）：不合法的字节不替换成占位符后继续——那样内容不同的两份请求会被读成同一份
    const buffer = fsImpl.readFileSync(filePath);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch (_error) {
      throw new AutomationTaskError('AUTOMATION_REQUEST_INVALID', 'request.json 无效：不是 UTF-8 编码的文本');
    }
  }

  // 把 inbox 的账单文件复制到任务暂存目录，并按暂存副本核对 bytes 与 sha256（之后只读暂存副本，
  //   读到的内容就是核对过的内容）。文件名保持不变：部分模板从文件名取固定字段。
  async function stageInputFiles({ root, folderName, files, targetDirectory }) {
    fsImpl.mkdirSync(targetDirectory, { recursive: true });
    const staged = [];
    const list = Array.isArray(files) ? files : [];
    // 回执、账本与日志里只写文件在 request.json 里的序号：文件名可能含完整账号，原名只进本机的报错文件（detailLines）
    for (const [index, file] of list.entries()) {
      const label = `request.json 列出的第 ${index + 1} 个文件`;
      const sourcePath = path.join(inboxDirectory(root, folderName), file.name);
      if (!isRegularFile(fsImpl, sourcePath)) {
        throw new AutomationTaskError('AUTOMATION_INPUT_MISSING', `任务文件夹里没有${label}`, {
          detailLines: [`文件名：${file.name}`]
        });
      }
      const stagedPath = path.join(targetDirectory, file.name);
      await fsImpl.promises.copyFile(sourcePath, stagedPath);
      const actual = await hashFile(stagedPath, fsImpl);
      if (actual.bytes !== file.bytes || actual.sha256 !== file.sha256) {
        throw new AutomationTaskError(
          'AUTOMATION_INPUT_MISMATCH',
          `${label}的大小或 SHA-256 与 request.json 不一致，可能投递不完整`,
          { detailLines: [`文件名：${file.name}`] }
        );
      }
      staged.push({ ...file, filePath: stagedPath });
    }
    return staged;
  }

  // inbox 里 request.json 没有列出的其他文件（忽略，只在日志里提一句）。
  function listUnlistedInputNames(root, folderName, files) {
    const listed = new Set((Array.isArray(files) ? files : []).map((file) => file.name.toLowerCase()));
    const reserved = new Set([REQUEST_FILE_NAME, READY_FILE_NAME, PROCESSED_FILE_NAME].map((name) => name.toLowerCase()));
    try {
      return fsImpl.readdirSync(inboxDirectory(root, folderName), { withFileTypes: true })
        .filter((entry) => !listed.has(entry.name.toLowerCase()) && !reserved.has(entry.name.toLowerCase()))
        .map((entry) => entry.name);
    } catch (_error) {
      return [];
    }
  }

  // 清掉 outbox 任务文件夹里的旧内容（先删 DONE、result.json，再删产物），避免 Billflow 读到上一次的半成品。
  //   只删该文件夹下一层的普通文件；文件夹或符号链接不处理、原样报错，由人工查看。
  function clearOutbox(root, folderName) {
    const directory = outboxDirectory(root, folderName);
    const stat = lstatOrNull(fsImpl, directory);
    if (!stat) return;
    if (!stat.isDirectory()) {
      throw new AutomationTaskError('AUTOMATION_OUTBOX_UNSAFE', 'outbox 中与任务同名的路径不是文件夹，无法写入结果');
    }
    const names = fsImpl.readdirSync(directory);
    const ordered = [
      ...names.filter((name) => name === DONE_FILE_NAME),
      ...names.filter((name) => name === RESULT_FILE_NAME),
      ...names.filter((name) => name !== DONE_FILE_NAME && name !== RESULT_FILE_NAME)
    ];
    for (const name of ordered) {
      const target = path.join(directory, name);
      const targetStat = lstatOrNull(fsImpl, target);
      if (!targetStat) continue;
      if (!targetStat.isFile()) {
        throw new AutomationTaskError('AUTOMATION_OUTBOX_UNSAFE', 'outbox 任务文件夹里有文件夹或快捷方式，无法清理旧结果');
      }
      fsImpl.rmSync(target, { force: true });
    }
  }

  // 发现新的投递时先让上一次的回执失效（删 DONE 与 result.json，产物留着供内容相同的重新投递复用）：输入的复制、
  //   核对要一段时间，这期间 Billflow 不能把上一次的结果当成这一次的验收。
  function invalidateResult(root, folderName) {
    const directory = outboxDirectory(root, folderName);
    const stat = lstatOrNull(fsImpl, directory);
    if (!stat) return;
    if (!stat.isDirectory()) {
      throw new AutomationTaskError('AUTOMATION_OUTBOX_UNSAFE', 'outbox 中与任务同名的路径不是文件夹，无法写入结果');
    }
    for (const name of [DONE_FILE_NAME, RESULT_FILE_NAME]) {
      const target = path.join(directory, name);
      const targetStat = lstatOrNull(fsImpl, target);
      if (!targetStat) continue;
      if (!targetStat.isFile()) {
        throw new AutomationTaskError('AUTOMATION_OUTBOX_UNSAFE', 'outbox 任务文件夹里有文件夹或快捷方式，无法清理旧结果');
      }
      fsImpl.rmSync(target, { force: true });
    }
  }

  // 把产物复制进 outbox 任务文件夹，返回各产物的大小与 SHA-256（记入账本，重新投递时据此确认产物仍在）。
  function writeOutputs(root, folderName, outputs) {
    const directory = outboxDirectory(root, folderName);
    fsImpl.mkdirSync(directory, { recursive: true });
    const seen = new Set();
    return (Array.isArray(outputs) ? outputs : []).map((output) => {
      const name = String(output.name || '');
      if (!isSafeSingleName(name) || RESERVED_OUTBOX_NAMES.includes(name) || seen.has(name.toLowerCase())) {
        throw new AutomationTaskError('AUTOMATION_OUTPUT_NAME_INVALID', '产物文件名无效或重复，无法写入 outbox');
      }
      seen.add(name.toLowerCase());
      const targetPath = path.join(directory, name);
      fsImpl.copyFileSync(output.sourcePath, targetPath);
      const content = fsImpl.readFileSync(targetPath);
      return {
        name,
        billType: output.billType,
        rows: output.rows,
        ...(output.channel ? { channel: output.channel } : {}),
        bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex')
      };
    });
  }

  // 账本里记下的产物是否都还在 outbox 且内容未变。
  function outputsIntact(root, folderName, outputs) {
    const list = Array.isArray(outputs) ? outputs : [];
    if (!list.length) return false;
    const directory = outboxDirectory(root, folderName);
    return list.every((output) => {
      if (!isSafeSingleName(output && output.name)) return false;
      const target = path.join(directory, output.name);
      if (!isRegularFile(fsImpl, target)) return false;
      try {
        const content = fsImpl.readFileSync(target);
        return content.length === output.bytes
          && createHash('sha256').update(content).digest('hex') === output.sha256;
      } catch (_error) {
        return false;
      }
    });
  }

  // 回执：先删旧的 DONE、result.json，result.json 用临时名写好后改名；成功时最后写 DONE（契约：写完最后一个文件再写 DONE）。
  function writeResult(root, folderName, result, { done = false } = {}) {
    const directory = outboxDirectory(root, folderName);
    fsImpl.mkdirSync(directory, { recursive: true });
    const donePath = path.join(directory, DONE_FILE_NAME);
    const resultPath = path.join(directory, RESULT_FILE_NAME);
    fsImpl.rmSync(donePath, { force: true });
    fsImpl.rmSync(resultPath, { force: true });
    const tempPath = path.join(directory, `${RESULT_FILE_NAME}.tmp`);
    fsImpl.writeFileSync(tempPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
    fsImpl.renameSync(tempPath, resultPath);
    if (done) fsImpl.writeFileSync(donePath, '', 'utf8');
  }

  return Object.freeze({
    clearOutbox,
    inboxDirectory,
    invalidateResult,
    listReadyFolders,
    listUnlistedInputNames,
    outboxDirectory,
    outputsIntact,
    readReadyMtimeMs,
    readRequestText,
    rootAvailable,
    stageInputFiles,
    writeOutputs,
    writeResult
  });
}

module.exports = { REQUEST_MAX_BYTES, createExchangeIo, hashFile };
