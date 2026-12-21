'use strict';

// 把 ExcelJS 工作簿写到一个文件，并等到文件句柄关闭再返回。
//   ExcelJS 自带的 writeFile 在输出流 finish 时就返回，关闭阶段才报的错误（磁盘满、网络盘断开）会漏掉；
//   这里自己管输出流：写入或关闭出错都抛出，由调用方按失败处理。
//   默认只写新文件，目标已存在时报错（EEXIST）；overwrite 用于用户在保存框里确认过覆盖的场合。

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PRIVATE_FILE_MODE = 0o600;
const DEFAULT_FILE_MODE = 0o666;

async function writeNewFile(workbook, savePath, mode) {
  const stream = fs.createWriteStream(savePath, { flags: 'wx', mode });
  let failed = null;
  stream.on('error', (error) => { failed = failed || error; });
  const closed = new Promise((resolve) => { stream.once('close', resolve); });
  try {
    await workbook.xlsx.write(stream);
  } catch (error) {
    failed = failed || error;
    stream.destroy();
  }
  await closed;
  if (failed) throw failed;
}

// 先写同目录的临时文件再替换：写到一半失败时，原来的文件不受影响。
//   覆盖时沿用原文件的权限，新文件用系统默认权限；临时文件从创建起只有本人可读写。
async function replaceFile(workbook, savePath) {
  const temporaryPath = path.join(path.dirname(savePath), `table-file-processing-${crypto.randomUUID()}.tmp`);
  try {
    let mode = DEFAULT_FILE_MODE & ~process.umask();
    try {
      mode = (await fs.promises.stat(savePath)).mode & 0o777;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    await writeNewFile(workbook, temporaryPath, PRIVATE_FILE_MODE);
    await fs.promises.chmod(temporaryPath, mode);
    await fs.promises.rename(temporaryPath, savePath);
  } catch (error) {
    await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function writeWorkbookFile(workbook, savePath, { overwrite = false } = {}) {
  if (overwrite) await replaceFile(workbook, savePath);
  else await writeNewFile(workbook, savePath, DEFAULT_FILE_MODE);
  return (await fs.promises.stat(savePath)).size;
}

module.exports = { writeWorkbookFile };
