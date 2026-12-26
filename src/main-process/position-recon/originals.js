'use strict';

// 平盘对账·原始导入文件的存放（v3.2.36）。勾选「存储原始导入文件」时，导入四张输入表、回导待确认表所用的 xlsx 原样存一份：
//   run-data/position-recon/originals/<sha256>.xlsx —— 按内容命名，内容相同只存一份。
// 本文件里的函数在后台线程里跑：先写到这次任务的 staging/<uuid>/originals/ 下并核对摘要，由服务改名到位；
// 哪个文件归谁用（当前输入 / 待确认结果 / 批次）登记在主库 position_recon_original_refs，没人用的由服务删除。
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { FEATURE_NAME } = require('../../backend/position-recon/definitions');
const { publish } = require('./publish');

const MIB = 1024 * 1024;
const ORIGINAL_NAME = /^[0-9a-f]{64}\.xlsx$/;
const STAGED_DIR = 'originals';
const originalName = (sha256) => `${sha256}.xlsx`;

async function sha256File(filePath, checkCancel) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: MIB })) { checkCancel(); hash.update(chunk); }
  return hash.digest('hex');
}

const failureWith = (message) => (error) => {
  const reason = { ENOSPC: '磁盘空间不足', EACCES: '没有写入权限', EPERM: '没有写入权限或文件被占用', EBUSY: '文件被占用' }[error && error.code]
    || (error && error.message ? error.message : String(error));
  return Object.assign(new Error(message(reason)), { code: 'POSITION_RECON_ORIGINAL_SAVE_FAILED' });
};
// 写不下时给用户的说明：导入时的，与结果确认时（把共用表的原始文件复制进批次）的。勾选框各功能共用，但不是每个功能的配置里都有，写明到哪个功能里找。
const saveFailure = failureWith((reason) => `原始文件没能存下来（${reason}），这次导入没有生效，原有数据不变。请处理后重新导入，或先到「${FEATURE_NAME}」的「配置 → 导入文件」取消勾选「存储原始导入文件」（各功能共用）`);
const batchFailure = failureWith((reason) => `共用表的原始文件没能复制进批次（${reason}），结果没有确认，请处理后再确认`);

// 边读边写边算摘要：返回的摘要与大小就是写下去的内容的。writeFailure 把写入方的错误换成给用户看的说明；读取方的错误照原样抛，是系统给的，带 syscall（isReadFailure）。
const isReadFailure = (error) => Boolean(error && error.syscall);
async function copyWithDigest(sourcePath, targetPath, checkCancel, writeFailure) {
  const writing = (work) => { try { return work(); } catch (error) { throw writeFailure(error); } };
  const hash = createHash('sha256');
  let sizeBytes = 0;
  const fd = writing(() => fs.openSync(targetPath, 'wx'));
  try {
    for await (const chunk of fs.createReadStream(sourcePath, { highWaterMark: MIB })) {
      checkCancel();
      hash.update(chunk);
      sizeBytes += chunk.length;
      writing(() => { for (let offset = 0; offset < chunk.length;) offset += fs.writeSync(fd, chunk, offset); });
    }
    writing(() => fs.fsyncSync(fd));
  } finally {
    writing(() => fs.closeSync(fd));
  }
  return { sha256: hash.digest('hex'), sizeBytes };
}

// 把 filePath 存进这次任务的 staging。expected：校验前读到的摘要；复制到的内容与它不符（导入期间文件被改动）时返回 null。
async function stageOriginal(filePath, { stagingDir, expected, checkCancel, writeFailure = saveFailure }) {
  const dir = path.join(stagingDir, STAGED_DIR);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (error) { throw writeFailure(error); }
  const target = path.join(dir, originalName(expected));
  const { sha256, sizeBytes } = await copyWithDigest(filePath, target, checkCancel, writeFailure);
  if (sha256 !== expected) { fs.rmSync(target, { force: true }); return null; }
  return { sha256, sizeBytes };
}

// 把存下来的原始文件原样另存一份。先写目标目录下的临时文件并核对摘要：存放的文件被改动过时不导出。
async function runExportOriginal({ sourcePath, sha256, targetPath, expectedTarget }, { checkCancel }) {
  return publish(targetPath, async (tempPath) => {
    const copied = await copyWithDigest(sourcePath, tempPath, checkCancel, (error) => error);
    if (copied.sha256 !== sha256) {
      throw Object.assign(new Error('存储的原始文件已被改动，与导入时的内容不一致，未导出'), { code: 'POSITION_RECON_ORIGINAL_CHANGED' });
    }
    return { sizeBytes: copied.sizeBytes, files: [targetPath] };
  }, expectedTarget);
}

// 登记在销账那边的共用表：原始文件复制一份进这个批次，以后换了表仍能导出。存放的文件读不出来（丢失、没有权限等）或被改动过的复制不了，记下来由服务提示，
// 不拦着确认；写不下去的、取消的照常报错。sharedOriginals：[{ sourcePath, sha256 }]。返回 { originals, lost }，都是 [{ sha256 }]，originals 已复制到 staging。
async function stageShared(sharedOriginals, { stagingDir, checkCancel }) {
  const originals = [];
  const lost = [];
  for (const [sha256, { sourcePath }] of new Map(sharedOriginals.map((item) => [item.sha256, item]))) {
    let staged = null;
    try { staged = await stageOriginal(sourcePath, { stagingDir, expected: sha256, checkCancel, writeFailure: batchFailure }); } catch (error) { if (!isReadFailure(error)) throw error; }
    (staged ? originals : lost).push({ sha256 });
  }
  return { originals, lost };
}

module.exports = { ORIGINAL_NAME, STAGED_DIR, originalName, sha256File, saveFailure, batchFailure, stageOriginal, stageShared, runExportOriginal };
