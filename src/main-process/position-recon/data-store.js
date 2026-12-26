'use strict';

// 平盘对账·一个功能的数据目录（run-data/<目录名>/，每个功能一个）：
//   inputs/ runs/ batches/ <uuid>.sqlite   数据文件，目录表里登记的是相对路径
//   originals/ <sha256>.xlsx               原始导入文件，按内容命名
//   staging/                               每次任务一个子目录，写好后改名到位，用完即删
// 这里只管改名到位、删除，以及启动时与目录表核对；什么时候换、换成什么由各功能的服务决定。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { targetIdentity, isInsideDirectory } = require('../biz-op-check/target-identity');
const { isPresent } = require('../../backend/position-recon/files');
const { ORIGINAL_NAME, STAGED_DIR, originalName, saveFailure } = require('./originals');

const SUBDIRS = Object.freeze(['inputs', 'runs', 'batches']);
const REL_PATH = /^(inputs|runs|batches)\/[0-9a-f-]{36}\.sqlite$/;
const MODULE_FILE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.sqlite$/;

// onPeerStale：共用的输入表丢失时，另一个功能一并作废的运行结果文件（见 position-recon-repository.js 的 peer）。
// keepLostBatches：批次的数据文件丢了，仍留在列表里等用户自己删：运行时还要用以前的批次核对，悄悄移除就少核对了一个，谁也不知道。
function createDataStore({ root, catalog, label, log, onPeerStale = () => {}, keepLostBatches = false }) {
  const dirs = Object.fromEntries([...SUBDIRS, 'originals', 'staging'].map((name) => [name, path.join(root, name)]));
  let initialized = false;

  const resolveRel = (rel) => {
    if (!REL_PATH.test(rel)) throw Object.assign(new Error('数据文件路径无效'), { code: 'POSITION_RECON_DATA_FILE_INVALID' });
    return path.join(root, ...rel.split('/'));
  };
  const removeQuietly = (filePath) => {
    for (const suffix of ['', '-journal']) { try { fs.rmSync(`${filePath}${suffix}`, { force: true }); } catch (_error) { /* 下次启动清理 */ } }
  };
  const removeRels = (rels) => { for (const rel of rels) if (rel && REL_PATH.test(rel)) removeQuietly(resolveRel(rel)); };

  const originalPath = (sha256) => path.join(dirs.originals, originalName(sha256));
  // 后台线程存进 staging 的原始文件改名到位。内容相同的已经在了也照样换成这一份（摘要刚核对过）。moveFailure：没能到位时给用户的说明。
  function placeOriginals(stagingDir, originals, moveFailure = saveFailure) {
    for (const sha256 of new Set((originals || []).map((item) => item.sha256))) {
      try {
        fs.mkdirSync(dirs.originals, { recursive: true });
        fs.renameSync(path.join(stagingDir, STAGED_DIR, originalName(sha256)), originalPath(sha256));
      } catch (error) { throw moveFailure(error); }
    }
  }
  // 删掉没有归属的原始文件。每次写操作之后（不论成败）与启动时各做一次；读不出登记时不删。
  function sweepOriginals() {
    try {
      const used = new Set(catalog.listOriginalRefs().map((item) => originalName(item.sha256)));
      for (const name of fs.readdirSync(dirs.originals)) if (ORIGINAL_NAME.test(name) && !used.has(name)) removeQuietly(path.join(dirs.originals, name));
    } catch (_error) { /* 下次再清理 */ }
  }
  // staging 里写好的数据文件改名到位，返回登记用的相对路径。应用开着的时候子目录可能被删掉（例如清理空文件夹的工具），先补建，不然要重启才恢复。
  function placeFile(stagingDir, fileName, subdir) {
    const rel = `${subdir}/${fileName}`;
    fs.mkdirSync(dirs[subdir], { recursive: true });
    fs.renameSync(path.join(stagingDir, fileName), resolveRel(rel));
    return rel;
  }
  // 改名到位后登记（register 写主库）；没登记上就删掉它，原来的不变。返回 register 的返回值。
  function commitFile(stagingDir, fileName, subdir, register) {
    const rel = placeFile(stagingDir, fileName, subdir);
    try { return register(rel); } catch (error) { removeQuietly(resolveRel(rel)); throw error; }
  }

  // 启动清理：清空 staging；删除目录表没有登记的本模块文件；目录表登记了但文件确实已丢失的行删除并记日志。
  function initialize() {
    if (initialized) return;
    try { fs.rmSync(dirs.staging, { recursive: true, force: true }); } catch (_error) {
      log({ level: 'warning', message: `${label}：上次的临时文件暂时无法删除，下次启动时再清理` });
    }
    for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
    const entries = catalog.listFiles();
    const known = new Set(entries.map((entry) => entry.fileRelPath));
    let foreign = 0;
    for (const sub of SUBDIRS) {
      for (const name of fs.readdirSync(dirs[sub])) {
        if (known.has(`${sub}/${name}`) || (name.endsWith('-journal') && known.has(`${sub}/${name.slice(0, -8)}`))) continue;
        if (MODULE_FILE_NAME.test(name) || MODULE_FILE_NAME.test(name.replace(/-journal$/, ''))) removeQuietly(path.join(dirs[sub], name));
        else foreign += 1;
      }
    }
    foreign += fs.readdirSync(dirs.originals).filter((name) => !ORIGINAL_NAME.test(name)).length;
    if (foreign) log({ level: 'warning', message: `${label}：数据目录里有 ${foreign} 个不是本模块生成的文件，已保留未删除` });
    const lost = [];
    let lostBatches = 0;
    let unreadable = 0;
    for (const entry of entries) {
      if (!REL_PATH.test(entry.fileRelPath)) { lost.push(entry); continue; }
      try {
        if (isPresent(resolveRel(entry.fileRelPath))) continue;
        if (keepLostBatches && entry.kind === 'batch') lostBatches += 1; else lost.push(entry);
      } catch (_error) { unreadable += 1; }
    }
    if (lostBatches) log({ level: 'warning', message: `${label}：${lostBatches} 个批次的数据文件已丢失，仍留在列表里` });
    if (unreadable) log({ level: 'warning', message: `${label}：${unreadable} 个数据文件暂时无法读取，已保留` });
    if (lost.length) {
      const { staleFiles, peerStaleFiles = [] } = catalog.removeEntries(lost);
      removeRels([...lost.map((entry) => entry.fileRelPath), ...staleFiles]);
      onPeerStale(peerStaleFiles);
      log({ level: 'warning', message: `${label}：${lost.length} 个数据文件已丢失，已从列表移除`, details: {
        inputs: lost.filter((entry) => entry.kind === 'input').length, runs: lost.filter((entry) => entry.kind === 'run').length,
        batches: lost.filter((entry) => entry.kind === 'batch').length } });
    }
    catalog.pruneOriginalRefs();
    const missing = [...new Set(catalog.listOriginalRefs().map((item) => item.sha256))].filter((sha256) => {
      try { fs.statSync(originalPath(sha256)); return false; } catch (error) { return Boolean(error) && error.code === 'ENOENT'; }
    });
    if (missing.length) {
      catalog.pruneOriginalRefs(missing);
      log({ level: 'warning', message: `${label}：${missing.length} 个存储的原始文件已丢失，已从列表移除` });
    }
    sweepOriginals();
    initialized = true;
  }

  async function withStaging(work) {
    const dir = path.join(dirs.staging, randomUUID());
    fs.mkdirSync(dir, { recursive: true });
    try { return await work(dir); } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_error) {
        log({ level: 'warning', message: `${label}：临时目录清理失败，下次启动时清理` });
      }
    }
  }

  return Object.freeze({ root, dirs, get initialized() { return initialized; }, initialize, withStaging, resolveRel, removeQuietly, removeRels,
    placeFile, commitFile, originalPath, placeOriginals, sweepOriginals });
}

// 保存位置的检查：返回 { expectedTarget }；不能存到那里（含各功能的数据目录 roots）时返回 { problem }。
function checkTarget(targetPath, roots) {
  let expectedTarget;
  let insideData;
  try {
    expectedTarget = targetIdentity(targetPath);
    insideData = roots.some((root) => isInsideDirectory(targetPath, root));
  } catch (error) {
    if (error && error.code === 'BIZOP_TARGET_NOT_FILE') throw error;
    return { problem: { status: 'error', message: `无法确认保存位置，请另选：${error && error.message ? error.message : String(error)}` } };
  }
  return insideData ? { problem: { status: 'error', message: '不能保存到平盘对账的数据目录，请另选保存位置' } } : { expectedTarget };
}

module.exports = { createDataStore, checkTarget };
