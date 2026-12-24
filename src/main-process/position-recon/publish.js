'use strict';

// 平盘对账·发布一个导出文件（在后台线程运行）：先写目标目录下的临时文件，写完核对目标身份后改名。
// 选择保存位置之后目标处新出现同名文件、或要替换的文件被改动时不覆盖。导出结果（export-task.js）与原始文件（originals.js）共用。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { targetIdentity, sameTarget } = require('../biz-op-check/target-identity');

function exportError(code, message) { return Object.assign(new Error(message), { code }); }

function assertTargetUnchanged(expectedTarget, current) {
  if (sameTarget(expectedTarget, current)) return;
  throw exportError('POSITION_RECON_TARGET_CHANGED', current && !expectedTarget
    ? '选择保存位置之后，那里出现了同名文件；为免覆盖未写入，请重新导出'
    : '选择保存位置之后，要替换的文件被改动或删除了；为免覆盖未写入，请重新导出');
}
async function publish(targetPath, write, expectedTarget) {
  const tempPath = path.join(path.dirname(targetPath), `.position-recon-${randomUUID()}.tmp`);
  try {
    const result = await write(tempPath);
    const current = targetIdentity(targetPath);
    assertTargetUnchanged(expectedTarget, current);
    fs.chmodSync(tempPath, current ? current.mode : (0o666 & ~process.umask()));
    try { fs.renameSync(tempPath, targetPath); } catch (error) {
      if (['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) {
        throw exportError('POSITION_RECON_TARGET_BUSY', '目标文件正被其他程序打开或没有写入权限，请关闭后重试');
      }
      throw error;
    }
    return result;
  } catch (error) {
    try { fs.rmSync(tempPath, { force: true }); } catch (_cleanupError) { /* 留给系统清理 */ }
    throw error;
  }
}

module.exports = { exportError, assertTargetUnchanged, publish };
