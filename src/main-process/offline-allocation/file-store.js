'use strict';

// 线下调拨单制作：原始账单文件的存放与写出。
//   正文在 {userData}/offline-allocation/source-files/<sha256>.<扩展名>；导入中的文件先放同级 staging/，确认后核对摘要再存进来。
//   只删本目录内本模块命名的文件；调用方负责把写、删排成队（见 service 的 serialize）。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { writeFileAtomicDurable } = require('../background-execution/durable-file');

const ROOT_NAME = 'offline-allocation';
const SUPPORTED_EXTENSIONS = Object.freeze(['xlsx', 'xls', 'csv']);
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const FILE_TOO_LARGE_CODE = 'OFFLINE_ALLOCATION_FILE_TOO_LARGE';
const FILE_CHANGED_CODE = 'OFFLINE_ALLOCATION_FILE_CHANGED';
const STORED_FILE_PATTERN = /^[0-9a-f]{64}\.(?:xlsx|xls|csv)$/;
const STAGED_FILE_PATTERN = /^[0-9a-f-]{36}\.(?:xlsx|xls|csv)(?:\.tmp-\d+-\d+)?$/;
const PRIVATE_FILE_MODE = 0o600;
const DEFAULT_FILE_MODE = 0o666;

const sha256Of = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const extensionOf = (fileName) => path.extname(fileName).slice(1).toLowerCase();

// 有上限地读文件：读到的字节超过上限即停止，文件在检查大小之后变大也不会整份读入。
async function readFileWithCap(filePath, maxBytes) {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const parts = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(256 * 1024);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw Object.assign(new Error(`文件超过 ${Math.round(maxBytes / 1024 / 1024)} MB`), { code: FILE_TOO_LARGE_CODE });
      }
      parts.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(parts, total);
  } finally {
    await handle.close();
  }
}

// 先写同目录临时文件再替换：用户确认覆盖已有文件时，写出失败不会截断原文件。
//   覆盖时沿用原文件的权限，新文件用系统默认权限；临时文件从创建起只有本人可读写。
async function writeTarget(targetPath, bytes) {
  const temporaryPath = path.join(path.dirname(targetPath), `offline-allocation-${crypto.randomUUID()}.tmp`);
  try {
    let mode = DEFAULT_FILE_MODE & ~process.umask();
    try {
      mode = (await fs.promises.stat(targetPath)).mode & 0o777;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    await fs.promises.writeFile(temporaryPath, bytes, { mode: PRIVATE_FILE_MODE, flag: 'wx' });
    await fs.promises.chmod(temporaryPath, mode);
    await fs.promises.rename(temporaryPath, targetPath);
  } catch (error) {
    await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

function createFileStore({ userDataRoot, maxFileBytes = MAX_FILE_BYTES, writeStoredFile = writeFileAtomicDurable }) {
  const root = path.join(userDataRoot, ROOT_NAME);
  const stagingRoot = path.join(root, 'staging');
  const sourceRoot = path.join(root, 'source-files');
  const storedPathOf = (file) => path.join(sourceRoot, `${file.sha256}.${file.extension}`);

  // 把选中的账单复制进暂存目录；之后的识别、取值、入库都用这一份。
  async function stage(filePath) {
    const bytes = await readFileWithCap(filePath, maxFileBytes);
    const fileName = path.basename(filePath);
    const extension = extensionOf(fileName);
    const stagedPath = path.join(stagingRoot, `${crypto.randomUUID()}.${extension}`);
    if (bytes.length) writeStoredFile(stagedPath, bytes);
    return { fileName, extension, sizeBytes: bytes.length, sha256: sha256Of(bytes), stagedPath };
  }

  async function discard(stagedFiles) {
    await Promise.all(stagedFiles.map((file) => fs.promises.rm(file.stagedPath, { force: true }).catch(() => {})));
  }

  // 存进去的是刚核对过摘要的那份内容，不是再去改名暂存文件：核对之后暂存文件被改，也不会顶着原来的摘要覆盖之前导入的原件。
  async function adopt(stagedFiles) {
    for (const file of stagedFiles) writeStoredFile(storedPathOf(file), await readExactly(file.stagedPath, file));
  }

  async function removeUnlisted(directory, pattern, keep) {
    let names;
    try {
      names = await fs.promises.readdir(directory);
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      throw error;
    }
    // 一个文件删不掉（被占用等）不影响清理其余的，最后一并报出。
    let failure = null;
    for (const name of names) {
      if (!pattern.test(name) || keep.has(name)) continue;
      await fs.promises.rm(path.join(directory, name), { force: true }).catch((error) => { failure ||= error; });
    }
    if (failure) throw failure;
  }

  // 删掉主库里已经没有记录的账单文件。
  const sweepStored = (storedNames) => removeUnlisted(sourceRoot, STORED_FILE_PATTERN, new Set(storedNames));
  // 上次退出时没有走完的导入留下的暂存文件。
  const sweepStaging = () => removeUnlisted(stagingRoot, STAGED_FILE_PATTERN, new Set());

  async function readExactly(filePath, file) {
    const bytes = await readFileWithCap(filePath, maxFileBytes);
    if (bytes.length !== file.sizeBytes || sha256Of(bytes) !== file.sha256) {
      throw Object.assign(new Error('文件与导入时不一致'), { code: FILE_CHANGED_CODE });
    }
    return bytes;
  }

  // 取回原文件；与导入时不一致（被改过或缺失）时报错，不把改过的文件当原件给出。
  const readStored = (file) => readExactly(storedPathOf(file), file);

  const hasStored = (file) => fs.existsSync(storedPathOf(file));

  const ownsPath = (targetPath) => !path.relative(root, path.resolve(targetPath)).startsWith('..')
    && !path.isAbsolute(path.relative(root, path.resolve(targetPath)));

  return Object.freeze({ adopt, discard, hasStored, ownsPath, readStored, stage, storedPathOf, sweepStaging, sweepStored });
}

module.exports = {
  FILE_CHANGED_CODE,
  FILE_TOO_LARGE_CODE,
  MAX_FILE_BYTES,
  SUPPORTED_EXTENSIONS,
  createFileStore,
  extensionOf,
  readFileWithCap,
  writeTarget
};
