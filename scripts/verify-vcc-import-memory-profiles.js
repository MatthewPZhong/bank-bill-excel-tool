'use strict';
// VCC 财务OP 导入提速的 Windows 实机验收：用指定的真实原表，逐个内存档位跑预检、取消和正式导入，
//   核对结果与原来的单线程方式一致，记录耗时与内存。只写临时数据库，不打开应用自己的数据库，也不修改生产启用清单。
// 用法：node scripts/verify-vcc-import-memory-profiles.js --month 2026-11 --dir <放原表的文件夹> --output <新 JSON 文件>
//   --dir 也可以是文件夹里的某个原表，这时使用它所在的文件夹
//   --skip-import true    只验收预检
//   --baseline <目录>      旧版本的源码目录（含 src 和 assets）：最后用旧版本再跑一遍预检和正式导入，逐项核对结果
//   --work-dir <文件夹>    临时文件放在这里（缺省为系统临时目录）
//   --real-memory false   不读取真实可用内存，只用于试跑脚本，结果不能作为验收依据
// 装有 electron 依赖时用 Electron 自带的 Node 运行，与正式安装包一致。使用说明见
//   changes/v3.2.29/perf/vcc-finop-import-speed/windows-acceptance.md。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { INSPECT_THREADS, compareWithBaseline, describeNotAdmitted, judge, runScenario } = require('./lib/vcc-import-acceptance');
const { PERFORMANCE_OPERATION } = require('../src/backend/vcc-financial-op/import-metrics');
const { sourceIdentity } = require('../src/main-process/execution-descriptors/memory-evidence');
const { VCC_MEMORY_PROFILE_IDS } = require('../src/main-process/execution-descriptors/vcc-memory-profiles');
const { describeVccDiagnostic } = require('../src/main-process/vcc-financial-op-diagnostics');
const { inspectionThreadLimit } = require('../src/main-process/vcc-financial-op-import-pool');

const MIB = 1024 ** 2;
const PROGRESS_INTERVAL_MS = 10000;
const MAX_CANCEL_DELAY_MS = 2000;
const ACTION_LABELS = { inspect: '预检', cancel: '预检中途取消', import: '正式导入' };
const VERDICT_LABELS = { PASS: '通过', FAIL: '未通过', NOT_COVERED: '没有验收到' };
const OPTION_NAMES = ['--month', '--dir', '--output', '--skip-import', '--work-dir', '--real-memory', '--baseline'];
const usage = '参数：--month 2026-11 --dir <放原表的文件夹> --output <新 JSON 文件> [--skip-import true] [--work-dir <文件夹>] [--real-memory false] [--baseline <旧版本源码目录>]';

// 拖进窗口的可能是文件夹，也可能是一个或几个原表文件（几个路径连在一起）：是文件时使用它所在的文件夹。
function sourceDirectory(input) {
  const text = input.replace(/"/g, '').trim();
  const kindOf = (target) => {
    try {
      const stat = fs.statSync(target);
      return stat.isDirectory() ? 'directory' : 'file';
    } catch (_error) {
      return null;
    }
  };
  const whole = path.resolve(text);
  const kind = kindOf(whole);
  if (kind) return kind === 'directory' ? whole : path.dirname(whole);
  for (const { index } of text.matchAll(/\.xlsx/gi)) {
    const first = path.resolve(text.slice(0, index + 5));
    if (kindOf(first) === 'file') return path.dirname(first);
  }
  throw new Error(`找不到这个文件夹，请重新运行，把放原表的文件夹拖进窗口：${whole}`);
}

function parseArguments(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    if (!OPTION_NAMES.includes(args[index]) || args[index + 1] === undefined || Object.hasOwn(options, args[index])) throw new Error(usage);
    options[args[index]] = args[index + 1];
  }
  for (const name of ['--skip-import', '--real-memory']) {
    if (options[name] !== undefined && !['true', 'false'].includes(options[name])) throw new Error(usage);
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(options['--month'] || '')) throw new Error(`账期格式应为 2026-11。${usage}`);
  if (!options['--dir'] || !options['--output']) throw new Error(usage);
  const output = path.resolve(options['--output']);
  if (fs.existsSync(output)) throw new Error(`结果文件已存在，请换一个名字：${output}`);
  const directory = sourceDirectory(options['--dir']);
  const files = fs.readdirSync(directory).filter((name) => /\.xlsx$/i.test(name) && !/^[.~]/.test(name)).sort().map((name) => path.join(directory, name));
  if (!files.length) throw new Error(`文件夹里没有 .xlsx 原表：${directory}`);
  const baselineRoot = options['--baseline'] ? path.resolve(options['--baseline']) : null;
  if (baselineRoot && !fs.existsSync(path.join(baselineRoot, 'src'))) throw new Error(`旧版本源码目录不完整：${baselineRoot}`);
  return { month: options['--month'], files, output, baselineRoot, skipImport: options['--skip-import'] === 'true',
    workDirectory: path.resolve(options['--work-dir'] || os.tmpdir()), realMemory: options['--real-memory'] !== 'false' };
}

// 源码环境用普通 Node 启动时，场景进程改用 electron 依赖里的运行时；没有装 electron 就沿用当前的。
function runtimePath() {
  if (process.versions.electron) return process.execPath;
  try {
    const electron = require('electron');
    return typeof electron === 'string' && fs.existsSync(electron) ? electron : process.execPath;
  } catch (_error) {
    return process.execPath;
  }
}

function describeProfile({ profileId, baselineRoot }) {
  if (baselineRoot) return '旧版本';
  if (!profileId) return '单线程';
  return INSPECT_THREADS[profileId] ? `${INSPECT_THREADS[profileId]} 线程档` : '新档位';
}

function describeProgress(progress) {
  if (progress?.phase === 'waiting') return '正在等待可用内存';
  const rows = Number(progress?.rows ?? progress?.processedRows) || 0;
  return rows > 0 ? `已处理 ${rows.toLocaleString('en-US')} 行` : '进行中';
}

// 删不掉（例如被安全软件占用）时不影响已有结果，只提示位置。
function removeDirectory(directory) {
  try {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (_error) {
    process.stdout.write(`  临时文件没有删干净，请手动删除：${directory}\n`);
  }
}

function runChild(scenario, temporaryDirectory, execPath) {
  const directory = fs.mkdtempSync(path.join(temporaryDirectory, 'scenario-'));
  return new Promise((resolve, reject) => {
    const child = fork(__filename, ['--child'], { execPath, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', TEMP: directory, TMP: directory, TMPDIR: directory } });
    let report = null;
    let errors = '';
    let latest = null;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      process.stdout.write(`  … ${Math.round((Date.now() - startedAt) / 1000)} 秒，${describeProgress(latest)}\n`);
    }, PROGRESS_INTERVAL_MS);
    child.stderr.on('data', (chunk) => { errors = (errors + chunk).slice(-8192); });
    child.on('message', (message) => {
      if (message.type === 'progress') latest = message.progress;
      else report = message.report;
    });
    child.once('error', reject);
    // close 在进程结束、消息通道也读完之后才触发，不会漏掉最后一条结果。
    child.once('close', (code, signal) => {
      clearInterval(timer);
      removeDirectory(directory);
      // 进程崩溃也是一种结论（例如内存耗尽）：记下来继续，不丢掉已经跑完的结果。
      resolve(report || { action: scenario.action, profileId: scenario.profileId, baseline: Boolean(scenario.baselineRoot),
        realMemory: scenario.realMemory, status: 'crashed',
        exitStatus: signal || `code ${code}`, elapsedMs: Date.now() - startedAt, admissions: [], message: errors.trim() });
    });
    child.send(scenario);
  });
}

function writeResult({ output, reports, month, realMemory, comparing }) {
  const verdicts = judge(VCC_MEMORY_PROFILE_IDS, reports);
  const comparison = compareWithBaseline(reports);
  const expectedComparisons = comparing ? new Set(reports.filter((item) => !item.baseline && item.profileId === null).map((item) => item.action)).size : 0;
  const passed = realMemory && [...verdicts, ...comparison].every((item) => item.verdict === 'PASS');
  const cpus = os.cpus();
  const inspected = reports.find((item) => item.files);
  fs.writeFileSync(output, `${JSON.stringify({
    schemaVersion: 2, createdAt: new Date().toISOString(), passed, comparisonFinished: comparison.length === expectedComparisons,
    realMemory, month, sourceIdentity: sourceIdentity(),
    machine: { platform: process.platform, arch: process.arch, release: os.release(), cpu: cpus[0]?.model || null, logicalCores: cpus.length,
      totalMemoryBytes: os.totalmem() },
    files: inspected ? inspected.files : [], verdicts, comparison,
    reports: reports.map(({ files: _files, message: _message, ...report }) => report)
  }, null, 2)}\n`);
  return { passed, verdicts, comparison };
}

async function child() {
  // 主进程被关掉（例如直接关闭窗口）时立即停下，不留在后台继续占用内存。
  const stop = () => process.exit(1);
  process.once('disconnect', stop);
  const scenario = await new Promise((resolve) => { process.once('message', resolve); });
  const report = await runScenario(scenario, (progress) => {
    if (process.connected) process.send({ type: 'progress', progress });
  });
  process.off('disconnect', stop);
  process.send({ type: 'result', report }, () => process.disconnect());
}

function describeRun(report) {
  if (report.status === 'crashed') return `验收进程异常退出（${report.exitStatus}）`;
  const seconds = report.elapsedMs / 1000;
  const speed = report.rows && seconds ? `，${report.rows.toLocaleString('en-US')} 行，每秒 ${Math.round(report.rows / seconds).toLocaleString('en-US')} 行` : '';
  const { memory } = report;
  const outcome = { completed: '完成', cancelled: '已取消', 'not-admitted': `没有取得档位（${describeNotAdmitted(report)}），跳过` }[report.status] || `运行失败（${report.code || '未知错误'}）`;
  return `${outcome}：` +
    `${seconds.toFixed(1)} 秒${speed}；进程内存最高 ${Math.round(memory.peakRssBytes / MIB)} MB，系统可用内存 ${Math.round(memory.availableAtStartBytes / MIB)} → 最低 ${Math.round(memory.minAvailableBytes / MIB)} MB`;
}

// 正式导入各步骤的耗时；预检有多个线程时没有整批的分阶段耗时。
function describeStages(report) {
  if (!report.performance) return null;
  return describeVccDiagnostic({ operation: PERFORMANCE_OPERATION, action: report.action, ...report.performance })
    .details.find((line) => line.startsWith('分阶段')) || null;
}

function describeComparison({ action, verdict, elapsedMs, baselineElapsedMs }) {
  const minutes = (value) => `${(value / 60000).toFixed(1)} 分钟`;
  return `${ACTION_LABELS[action]}：${{ PASS: '结果一致', FAIL: '结果不一致', NOT_COVERED: '没有比到' }[verdict]}`
    + `${verdict === 'NOT_COVERED' ? '' : `（旧版本 ${minutes(baselineElapsedMs)}，现在单线程 ${minutes(elapsedMs)}）`}`;
}

async function main() {
  const { month, files, output, baselineRoot, skipImport, workDirectory, realMemory } = parseArguments(process.argv.slice(2));
  const temporaryDirectory = fs.mkdtempSync(path.join(workDirectory, 'vcc-import-acceptance-'));
  const planPath = path.join(temporaryDirectory, 'plan.bin');
  const execPath = runtimePath();
  const threadLimit = await inspectionThreadLimit(files, os.availableParallelism());
  const inspectProfiles = Object.keys(INSPECT_THREADS).filter((profileId) => INSPECT_THREADS[profileId] <= threadLimit);
  const scenarios = [
    { action: 'inspect', profileId: null, planPath },
    ...inspectProfiles.map((profileId) => ({ action: 'inspect', profileId })),
    { action: 'cancel' },
    ...(skipImport ? [] : [{ action: 'import', profileId: null, planPath }, { action: 'import', profileId: 'vcc-import-x1-v2', planPath }]),
    // 旧版本最慢，放在最后；正式导入用同一份计划，两边的随机标识才相同。
    ...(baselineRoot ? [{ action: 'inspect', profileId: null, baselineRoot }, ...(skipImport ? [] : [{ action: 'import', profileId: null, planPath, baselineRoot }])] : [])
  ];
  process.stdout.write(`文件夹：${path.dirname(files[0])}\n共 ${files.length} 个文件：\n`);
  for (const file of files) process.stdout.write(`  ${path.basename(file)}（${Math.ceil(fs.statSync(file).size / MIB)} MB）\n`);
  process.stdout.write(`账期 ${month}；依次运行 ${scenarios.length} 项，请不要同时在应用里导入 VCC 原表。\n`);
  const reports = [];
  // 与旧版本对照之前先写一次，跑完再更新：对照要几个小时，中途关掉窗口也保留前面的结果。
  const save = () => writeResult({ output, reports, month, realMemory, comparing: Boolean(baselineRoot) });
  try {
    for (const [index, scenario] of scenarios.entries()) {
      if (scenario.baselineRoot && !scenarios[index - 1].baselineRoot) {
        const { passed } = save();
        process.stdout.write(`\n内存档位的结果已写入 ${output}（${passed ? '全部通过' : '没有全部通过'}）。接下来用旧版本核对，耗时很长；不想等可以直接关闭窗口。\n`);
      }
      // 取消用刚才实际跑成的、线程最多的一档；要落在读取途中，按那一档的耗时取三分之一，最多 2 秒。
      if (scenario.action === 'cancel') {
        const reference = reports.findLast((item) => item.profileId && item.status === 'completed');
        if (!reference) continue;
        scenario.profileId = reference.profileId;
        scenario.cancelAfterMs = Math.min(MAX_CANCEL_DELAY_MS, Math.round(reference.elapsedMs / 3));
      }
      process.stdout.write(`\n[${index + 1}/${scenarios.length}] ${ACTION_LABELS[scenario.action]}（${describeProfile(scenario)}）\n`);
      const report = await runChild({ ...scenario, files, month, realMemory }, temporaryDirectory, execPath);
      reports.push(report);
      process.stdout.write(`  ${describeRun(report)}\n`);
      const stages = describeStages(report);
      if (stages) process.stdout.write(`  ${stages}\n`);
      if (report.message) process.stdout.write(`  原因：${report.message}\n`);
      // 没有可对照的基线时，后面的同类场景没有意义。
      if (report.profileId === null && !report.baseline && report.status !== 'completed') break;
    }
  } finally {
    removeDirectory(temporaryDirectory);
  }
  const { passed, verdicts, comparison } = save();
  process.stdout.write('\n验收结果\n');
  for (const item of verdicts) {
    process.stdout.write(`  ${INSPECT_THREADS[item.profileId] ? `预检 ${INSPECT_THREADS[item.profileId]} 线程` : '正式导入'}：${VERDICT_LABELS[item.verdict]}${item.notes.length ? `（${item.notes.join('；')}）` : ''}\n`);
  }
  for (const item of comparison) process.stdout.write(`  与旧版本对照，${describeComparison(item)}\n`);
  if (!realMemory) process.stdout.write('  本次没有读取真实可用内存，不能作为验收依据。\n');
  process.stdout.write(`${passed ? '全部通过' : '没有全部通过'}，结果文件：${output}\n`);
  if (!passed) process.exitCode = 1;
}

(process.argv[2] === '--child' ? child() : main()).catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
