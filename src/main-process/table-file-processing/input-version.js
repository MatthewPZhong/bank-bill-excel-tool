'use strict';

// 输入文件此刻是哪一个版本。点运行时记下来，之后据此认出中途被换掉、改写过的文件。
//   主进程也要加载本文件，不要引入别的模块。

const fs = require('node:fs');

// 一时读不到（如网络盘没有回应）时，隔一会儿再试。
const ATTEMPTS = 3;
const RETRY_MS = 200;
// 点运行时几份同时看，不能一份等一份：前面的一时读不到，后面的可能就在等的途中换掉了。
const CONCURRENT_READS = 4;

/**
 * 文件编号、大小与修改时间；读不到时为 null。不看变更时间：同步盘、备份软件只改了文件属性时，它也会变。
 * beforeRead：每查一次之前调用，已经取消时抛错。
 */
async function inputVersion(filePath, beforeRead = () => {}) {
  for (let attempt = 1; ; attempt += 1) {
    beforeRead();
    try {
      // eslint-disable-next-line no-await-in-loop
      const { ino, size, mtimeNs } = await fs.promises.stat(filePath, { bigint: true });
      return { ino, size, mtimeNs };
    } catch (_error) {
      if (attempt === ATTEMPTS) return null;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, RETRY_MS); });
    }
  }
}

/** 有的文件系统不提供文件编号，给的是 0：这时只比大小与修改时间。 */
function isSameVersion(one, other) {
  return one.size === other.size && one.mtimeNs === other.mtimeNs && (one.ino === other.ino || one.ino === 0n || other.ino === 0n);
}

/** 各文件的版本：Map(文件 → 版本)；有一份读不到就返回 null。assertNotCancelled：已经取消时抛错。 */
async function inputVersionsOf(filePaths, assertNotCancelled) {
  const versions = new Map();
  let next = 0;
  const readRest = async () => {
    while (next < filePaths.length) {
      const filePath = filePaths[next];
      next += 1;
      // eslint-disable-next-line no-await-in-loop
      versions.set(filePath, await inputVersion(filePath, assertNotCancelled));
    }
  };
  await Promise.all(Array.from({ length: CONCURRENT_READS }, readRest));
  assertNotCancelled();
  return [...versions.values()].includes(null) ? null : versions;
}

module.exports = { inputVersion, inputVersionsOf, isSameVersion };
