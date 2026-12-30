'use strict';

// 输入文件此刻是哪一个版本。几个线程处理到一半、改用一个线程从头做时，据此认出中途被改动过的文件。
//   主进程也要加载本文件，不要引入别的模块。

const fs = require('node:fs');

// 大小、修改时间都相同的也可能是另一份文件，所以连同文件编号、系统记的变更时间一起比。读不到时为空串，读取时会报出具体原因。
async function inputVersion(filePath) {
  try {
    const { dev, ino, size, mtimeNs, ctimeNs } = await fs.promises.stat(filePath, { bigint: true });
    return [dev, ino, size, mtimeNs, ctimeNs].join(':');
  } catch (_error) { return ''; }
}

/** 各文件的版本：Map(文件 → 版本)。 */
async function inputVersionsOf(filePaths) {
  return new Map(await Promise.all(filePaths.map(async (filePath) => [filePath, await inputVersion(filePath)])));
}

module.exports = { inputVersion, inputVersionsOf };
