'use strict';

// 把 ExcelJS 工作簿写到一个新文件，并等到文件句柄关闭再返回。
//   ExcelJS 自带的 writeFile 在输出流 finish 时就返回，关闭阶段才报的错误（磁盘满、网络盘断开）会漏掉；
//   这里自己管输出流：写入或关闭出错都抛出，由调用方按失败处理。目标文件已存在时不覆盖（EEXIST）。

const fs = require('node:fs');

async function writeWorkbookFile(workbook, savePath, { overwrite = false } = {}) {
  const stream = fs.createWriteStream(savePath, { flags: overwrite ? 'w' : 'wx' });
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
  return (await fs.promises.stat(savePath)).size;
}

module.exports = { writeWorkbookFile };
