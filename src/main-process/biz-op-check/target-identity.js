'use strict';

// 业务OP校验·导出目标：目标文件的身份与保存位置检查（主进程记快照、后台线程写出前后核对，两边共用）。
const fs = require('node:fs');
const path = require('node:path');
const { directoryPathAliasKey, targetPathAliasKey } = require('../toolbox-target-identity');

const IDENTITY_FIELDS = Object.freeze(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']);

function targetError(code, message) { return Object.assign(new Error(message), { code }); }

// 目标目录项的身份，不存在为 null。用 lstat 不跟随符号链接；按 bigint 取值（64 位文件标识转成 Number 会丢精度），
//   转成字符串以便跨线程传递。已有的同名项不是普通文件（文件夹、快捷方式、符号链接）时不导出。
function targetIdentity(targetPath) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath, { bigint: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
  if (!stat.isFile()) throw targetError('BIZOP_TARGET_NOT_FILE', '保存位置已有同名的文件夹或链接，请另选文件名');
  const identity = { mode: Number(stat.mode & 0o777n) };
  for (const field of IDENTITY_FIELDS) identity[field] = String(stat[field]);
  return identity;
}

// 两次身份是否为同一状态：都不存在，或设备、文件标识、大小、修改时间、变更时间都相同（任何写入都会更新变更时间）。
function sameTarget(left, right) {
  if (!left || !right) return !left && !right;
  return IDENTITY_FIELDS.every((field) => left[field] === right[field]);
}

// 目标是否在 root 之内：按目标所在目录的真实路径与平台的大小写规则比较，符号链接、目录别名、大小写不同的写法都算同一位置。
//   只看所在目录：文件还不存在时不必推断文件名本身的大小写写法（Windows 上含 ß 等大写会变成多个字符的新文件名不会因此被拒）；
//   已有的同名项不是普通文件时 targetIdentity 已拒绝。所在目录不存在或读不到时抛错，由调用方按「无法确认保存位置」处理。
//   options.platform 只供测试模拟其他平台的大小写规则。
function isInsideDirectory(targetPath, root, options = {}) {
  const directory = directoryPathAliasKey(fs, path.dirname(path.resolve(String(targetPath))), options);
  const rootKey = targetPathAliasKey(fs, path.resolve(root), { ...options, allowMissingParentLexicalFallback: true });
  return directory === rootKey || directory.startsWith(`${rootKey}${path.sep}`);
}

module.exports = { targetIdentity, sameTarget, isInsideDirectory };
