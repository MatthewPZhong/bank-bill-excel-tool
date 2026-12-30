'use strict';

// 一次运行的输出文件夹：先建「….处理中」，文件全部写完并核对一致后改成正式名称，失败或取消时整个删除。
//   用一个线程时由那个线程自己做（engine.js）；用几个线程时由主进程做（parallel-run.js）：协调线程随时可能崩溃，
//   正式名称只在主进程收到完整结果之后才出现，改用一个线程重做时就不会多出一份。

const fs = require('node:fs');
const path = require('node:path');
const { PENDING_DIR_SUFFIX } = require('../../backend/table-file-processing/flow-config');

const exists = (target) => fs.promises.access(target).then(() => true, () => false);

// Windows 上刚写完的文件常被杀毒软件或同步盘短暂占用，改名多等一会儿（最长约 20 秒）。
async function renameWithRetry(from, to) {
  let lastError = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await fs.promises.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(error && error.code)) break;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw lastError;
}

/**
 * 建好本次运行自己的临时文件夹，返回 { finalDir, pendingDir }。非递归创建，已存在（别的任务刚建的也算）就换下一个名字：
 * 这样失败清理时整个删除的一定是本次运行自己建的文件夹。
 */
async function createRunDirectory(outputDir, flowName, runStamp) {
  for (let suffix = 1; suffix <= 1000; suffix += 1) {
    const name = suffix === 1 ? `${flowName}_${runStamp}` : `${flowName}_${runStamp}_${suffix}`;
    const finalDir = path.join(outputDir, name);
    const pendingDir = `${finalDir}${PENDING_DIR_SUFFIX}`;
    // eslint-disable-next-line no-await-in-loop
    if (await exists(finalDir)) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      await fs.promises.mkdir(pendingDir);
      return { finalDir, pendingDir };
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error;
    }
  }
  throw Object.assign(new Error('输出目录下同名的子文件夹太多，请换一个目录'), { code: 'TABLE_FILE_RUN_FAILED', detailLines: [] });
}

/**
 * 把文件夹改成正式名称，返回补上了位置的运行结果。这时全部文件已写完并核对一致，改名失败（被其他程序占用等）也不删输出：
 * 留在临时名称下，由结果提示说明。renameDirectory 供测试替换。
 */
async function publishRun(result, { finalDir, pendingDir }, renameDirectory = renameWithRetry) {
  let outputDir = finalDir;
  try { await renameDirectory(pendingDir, finalDir); } catch (_error) { outputDir = pendingDir; }
  return { ...result, outputDir, detail: { ...result.detail, pendingNameKept: outputDir !== finalDir } };
}

/**
 * 整个删除，返回没删掉的原因，删掉了返回空串。以文件夹最终是否还在为准：只有明确查到它已不存在（ENOENT）才算删掉，
 * 查不了（没权限、网络盘断开）时照样报出来。
 */
async function removeRunDirectory(pendingDir) {
  try {
    await fs.promises.rm(pendingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    return '';
  } catch (error) {
    const gone = await fs.promises.stat(pendingDir).then(() => false, (statError) => Boolean(statError) && statError.code === 'ENOENT');
    return gone ? '' : `未能删除「${path.basename(pendingDir)}」：${error.message || error}`;
  }
}

module.exports = { createRunDirectory, publishRun, removeRunDirectory };
