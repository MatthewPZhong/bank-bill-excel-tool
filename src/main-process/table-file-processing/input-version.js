'use strict';

// 输入文件此刻是哪一个版本。点运行时记下来，之后据此认出中途被换掉、改写过的文件。
//   主进程也要加载本文件，不要引入别的模块。

const fs = require('node:fs');

// 一时读不到（如网络盘没有回应）时，隔一会儿再试。
const ATTEMPTS = 3;
const RETRY_MS = 200;

/** 文件编号、大小与修改时间；读不到时为空串。不看变更时间：同步盘、备份软件只改了文件属性时，它也会变。 */
async function inputVersion(filePath) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const { ino, size, mtimeNs } = await fs.promises.stat(filePath, { bigint: true });
      return [ino, size, mtimeNs].join(':');
    } catch (_error) {
      if (attempt === ATTEMPTS) return '';
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, RETRY_MS); });
    }
  }
}

/** 各文件的版本：Map(文件 → 版本)；有一份读不到就返回 null。assertNotCancelled：每看完一份调用一次，已经取消时抛错。 */
async function inputVersionsOf(filePaths, assertNotCancelled) {
  const versions = new Map();
  for (const filePath of filePaths) {
    // eslint-disable-next-line no-await-in-loop
    const version = await inputVersion(filePath);
    assertNotCancelled();
    if (!version) return null;
    versions.set(filePath, version);
  }
  return versions;
}

module.exports = { inputVersion, inputVersionsOf };
