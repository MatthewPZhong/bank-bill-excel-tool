// VCC财务OP校验「导入内存档位的 Windows 验收脚本」集成测试
//   覆盖：
//   1. 用 5 个小工作簿（通道、拒付、充值）从命令行跑完整套验收：原来的方式、各内存档位、取消、正式导入
//   2. 各档位没有未通过的项；单线程预检档与正式导入档取得目标档位，结果与原来的方式一致；各类原表写入、异常、回填的行数与原表相符
//   3. 结果文件只有数量、耗时、内存和摘要，不含文件名、路径、主体和单元格内容
//   4. 跑完没有残留临时文件；结果文件已存在时拒绝覆盖
//   5. 原表打不开时照样写出结果文件，出错说明只显示在窗口里，不写进结果文件
//   6. 指定旧版本源码目录时，用它再跑预检和正式导入并逐项核对。这里以本仓库自己充当旧版本，只验证对照流程能跑通，
//      不能证明业务结果与旧版本一致；与旧版本的实际对照由验收时指定旧版本源码目录完成（见 backlog B275）
//      文件夹里没有拒付明细时，按「本月无拒付明细」导入通道明细
//   7. 拖进窗口的是原表文件、几个文件或不存在的路径时，分别使用所在文件夹、给出中文提示
//
// 脚本要交给用户在 Windows 实机上运行，这里先保证它在 macOS 和 Windows CI 上能跑通。
//   不读取真实可用内存（开发机和 CI 常低于档位要求），所以整体结论按设计不会是“通过”。
// 用法：node scripts/integration/vcc-financial-op-memory-acceptance.js

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const XLSX = require('xlsx');

const ROOT = path.resolve(__dirname, '../..');
const { SOURCE_TYPES, getSourceDefinition } = require(path.join(ROOT, 'src/backend/vcc-financial-op/definitions'));
const { vccInspectThreadLimit } = require(path.join(ROOT, 'src/main-process/execution-descriptors/vcc-memory-profiles'));

const SCRIPT = path.join(ROOT, 'scripts/verify-vcc-import-memory-profiles.js');
const MONTH = '2026-06';
const ROWS = 3000;
const FILE_COUNT = 5;
let passed = 0;
let failed = 0;
const failures = [];

function check(actual, expected, label) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed += 1;
  else {
    failed += 1;
    failures.push({ label, actual, expected });
  }
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
}

function writeWorkbook(filePath, sourceType, build, bookSST) {
  const headers = getSourceDefinition(sourceType).headers;
  const rows = [headers, ...Array.from({ length: ROWS }, (_item, index) => {
    const values = build(index);
    return headers.map((header) => values[header] ?? '');
  })];
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), '机密工作表');
  XLSX.writeFile(book, filePath, { bookSST });
}

const channelRow = (prefix) => (index) => ({
  账单日期: '2026-06-10', 主对账id: index % 3 === 0 ? `机密对账-${prefix}-${index}` : '', 通道名称: 'XPAY', 借贷方向: index % 40 === 3 ? '' : 'in',
  billdate: '2026-06-20', 清算币种: 'USD', 清算金额: String(index + 1), 结算币种: 'USD', 实际到账金额: index % 50 === 7 ? '' : String(index + 1),
  渠道订单号: `机密订单-${prefix}-${index}`
});
const disputeRow = (prefix) => (index) => ({
  主对账ID: `机密对账-${prefix}-${index}`, 公司主体: '机密主体', BillDate: '2026-06-12', 结算币种: 'USD', 结算金额: String(index + 2), 实际到账金额: String(index + 1)
});
const rechargeRow = (prefix) => (index) => ({
  订单号: `机密订单-${prefix}-${index}`, BillDate: '2026-06-09', 业务部门: 'VCC', 对手部门: 'OPS', 业务子类型: '充值',
  出入方向: index % 2 ? 'in' : 'out', 公司主体: '机密主体', 我方币种: 'USD', 我方到账金额: `${index}.25`
});

// 按上面的生成规则逐行数出来的预期：借贷方向为空的行按格式异常过滤；对上拒付的行补结算金额（原表没有填），
//   其余行只有实际到账金额为空时才补。
const indexes = Array.from({ length: ROWS }, (_item, index) => index);
const isValid = (index) => index % 40 !== 3;
const isReceivedEmpty = (index) => index % 50 === 7;
const VALID_PER_CHANNEL_FILE = indexes.filter(isValid).length;
const BACKFILLED_WITHOUT_DISPUTE = indexes.filter((index) => isValid(index) && isReceivedEmpty(index)).length;
// 通道一的编号能对上拒付，通道二的对不上
const BACKFILLED_WITH_DISPUTE = indexes.filter((index) => isValid(index) && (index % 3 === 0 || isReceivedEmpty(index))).length;
const recordLine = (record) => [record.sourceType, record.status, record.rawCount, record.insertedCount, record.anomalyCount, record.backfilledRowCount].join('/');

function runAcceptance(args) {
  const outcome = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  return { status: outcome.status, text: `${outcome.stdout}\n${outcome.stderr}` };
}

function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcc-memory-acceptance-'));
  try {
    const sources = path.join(dir, '原表 文件夹');
    const work = path.join(dir, 'work');
    const output = path.join(dir, 'result.json');
    fs.mkdirSync(sources);
    fs.mkdirSync(work);
    writeWorkbook(path.join(sources, '机密通道一.xlsx'), SOURCE_TYPES.CHANNEL, channelRow('A'), true);
    writeWorkbook(path.join(sources, '机密通道二.xlsx'), SOURCE_TYPES.CHANNEL, channelRow('B'), false);
    writeWorkbook(path.join(sources, '机密充值一.xlsx'), SOURCE_TYPES.RECHARGE, rechargeRow('C'), true);
    writeWorkbook(path.join(sources, '机密充值二.xlsx'), SOURCE_TYPES.RECHARGE, rechargeRow('D'), true);
    writeWorkbook(path.join(sources, '机密拒付.xlsx'), SOURCE_TYPES.DISPUTE, disputeRow('A'), true);
    const args = ['--month', MONTH, '--dir', sources, '--output', output, '--work-dir', work, '--real-memory', 'false', '--baseline', ROOT];

    const { status, text } = runAcceptance(args);
    if (!fs.existsSync(output)) throw new Error(`验收脚本没有写出结果（退出码 ${status}）：${text}`);
    const content = fs.readFileSync(output, 'utf8');
    const result = JSON.parse(content);
    const verdicts = Object.fromEntries(result.verdicts.map((item) => [item.profileId, item]));
    const threads = vccInspectThreadLimit(4, os.availableParallelism());

    check([status, result.passed, result.realMemory], [1, false, false], '没有读取真实可用内存时不给出“通过”的整体结论');
    check(result.verdicts.filter((item) => item.verdict === 'FAIL'), [], '各档位没有未通过的项');
    check(verdicts['vcc-import-x1-v2'], { ...verdicts['vcc-import-x1-v2'], verdict: 'PASS', notes: [] }, '正式导入档取得额度，业务表内容与原来的方式一致');
    for (const [profileId, needed] of [['vcc-inspect-x1-v2', 1], ['vcc-inspect-x2-v2', 2], ['vcc-inspect-x4-v2', 4]]) {
      const reports = result.reports.filter((item) => item.action === 'inspect' && item.profileId === profileId);
      const baseline = result.reports.find((item) => item.action === 'inspect' && item.profileId === null);
      check(reports.map((item) => [item.status, item.rows, item.digest === baseline.digest, item.admissions.map((entry) => entry.threads)]),
        needed <= threads ? [['completed', FILE_COUNT * (ROWS + 1), true, [needed]]] : [],
        needed <= threads ? `${needed} 线程预检取得额度，计划与原来的方式一致` : `核心数不足时不运行 ${needed} 线程档`);
    }
    check(result.comparison.map((item) => [item.action, item.verdict]), [['inspect', 'PASS'], ['import', 'PASS']], '对照流程：用指定的源码目录再跑预检与正式导入，逐项核对后给出结论');
    check([result.comparisonFinished, text.includes('接下来用旧版本核对')], [true, true], '对照之前先写一次结果');
    check(['机密通道一.xlsx', `共 ${FILE_COUNT} 个文件`, '分阶段：', '核对拒付明细'].filter((word) => !text.includes(word)), [], '窗口里列出文件名、文件数和各步骤耗时');
    const imports = result.reports.filter((item) => item.action === 'import');
    check(imports.map((item) => [item.profileId, item.baseline, item.rows]),
      [[null, false, FILE_COUNT * ROWS], ['vcc-import-x1-v2', false, FILE_COUNT * ROWS], [null, true, FILE_COUNT * ROWS]], '正式导入共三份结果，都处理了通道、拒付和充值的全部行');
    check(imports.map((item) => item.records.map(recordLine).sort()), imports.map(() => [
      `${SOURCE_TYPES.CHANNEL}/success_with_skips/${2 * ROWS}/${2 * VALID_PER_CHANNEL_FILE}/${2 * (ROWS - VALID_PER_CHANNEL_FILE)}/${BACKFILLED_WITH_DISPUTE + BACKFILLED_WITHOUT_DISPUTE}`,
      `${SOURCE_TYPES.DISPUTE}/success/${ROWS}/${ROWS}/0/0`, `${SOURCE_TYPES.RECHARGE}/success/${2 * ROWS}/${2 * ROWS}/0/0`
    ]), '三类原表写入、异常、回填的行数与原表相符');
    const cancel = result.reports.find((item) => item.action === 'cancel');
    check(Boolean(cancel) && ['cancelled', 'completed'].includes(cancel.status), true, '取消场景正常结束');
    check(result.reports.map((item) => [item.unreleasedLeases, item.leftoverTemporaryItems]), result.reports.map(() => [0, 0]), '每个场景都归还了内存额度，没有残留临时文件');
    check(fs.readdirSync(work), [], '结束后工作目录已清空');
    check(['机密', path.basename(sources), '.xlsx'].filter((word) => content.includes(word)), [], '结果文件不含文件名、路径、主体和单元格内容');
    check(result.files, Array.from({ length: FILE_COUNT }, (_item, index) => ({ ...result.files[index], sheetCount: 1, rows: ROWS + 1 })), '结果文件给出每个文件的大小、工作表数和行数');

    const channelOnly = path.join(dir, '只有通道');
    const channelOutput = path.join(dir, 'channel-only.json');
    fs.mkdirSync(channelOnly);
    fs.copyFileSync(path.join(sources, '机密通道一.xlsx'), path.join(channelOnly, '机密通道一.xlsx'));
    const declared = runAcceptance(['--month', MONTH, '--dir', channelOnly, '--output', channelOutput, '--work-dir', work, '--real-memory', 'false']);
    const declaredImports = JSON.parse(fs.readFileSync(channelOutput, 'utf8')).reports.filter((item) => item.action === 'import');
    const declaredRecord = `${SOURCE_TYPES.CHANNEL}/success_with_skips/${ROWS}/${VALID_PER_CHANNEL_FILE}/${ROWS - VALID_PER_CHANNEL_FILE}/${BACKFILLED_WITHOUT_DISPUTE}`;
    check(declaredImports.map((item) => [item.status, ...item.records.map(recordLine)]), Array(2).fill(['completed', declaredRecord]),
      `没有拒付明细时按「本月无拒付明细」导入（退出码 ${declared.status}）`);

    const brokenSources = path.join(dir, '损坏的原表');
    const brokenOutput = path.join(dir, 'broken.json');
    fs.mkdirSync(brokenSources);
    fs.writeFileSync(path.join(brokenSources, '机密损坏.xlsx'), '不是工作簿');
    const broken = runAcceptance(['--month', MONTH, '--dir', brokenSources, '--output', brokenOutput, '--work-dir', work, '--real-memory', 'false']);
    const brokenContent = fs.readFileSync(brokenOutput, 'utf8');
    check([broken.status, JSON.parse(brokenContent).reports.map((item) => item.status)], [1, ['failed']], '原来的方式都读不了时停止，不再跑后面的档位');
    check([/原因：.+/.test(broken.text), /机密|损坏|message/.test(brokenContent)], [true, false], '出错说明只显示在窗口里，不写进结果文件');

    // 拖进来的是文件：损坏的原表让它很快结束，只看用的是不是所在文件夹。
    const brokenFile = path.join(brokenSources, '机密损坏.xlsx');
    for (const [index, dropped] of [brokenFile, `${brokenFile}${path.sep}.`, `"${brokenFile}" "${path.join(sources, '机密通道一.xlsx')}"`].entries()) {
      const outcome = runAcceptance(['--month', MONTH, '--dir', dropped, '--output', path.join(dir, `dropped-${index}.json`), '--work-dir', work, '--real-memory', 'false']);
      check(outcome.text.includes(`文件夹：${brokenSources}`), true, `拖进来的是${['一个原表文件', '带末尾分隔符的原表文件', '几个原表文件'][index]}时，使用它所在的文件夹`);
    }
    const missing = runAcceptance(['--month', MONTH, '--dir', path.join(dir, '没有这个文件夹'), '--output', path.join(dir, 'missing.json')]);
    check([missing.status, missing.text.includes('找不到这个文件夹'), /ENOENT|ENOTDIR/.test(missing.text)], [1, true, false], '路径不存在时给出中文提示');

    const again = runAcceptance(args);
    check([again.status, again.text.includes('结果文件已存在'), fs.readFileSync(output, 'utf8') === content], [1, true, true], '结果文件已存在时拒绝覆盖');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  for (const failure of failures) console.error('FAILED', JSON.stringify(failure, null, 2).slice(0, 4000));
  console.log(`==== ${passed}/${passed + failed} PASS ====`);
  process.exitCode = failed === 0 ? 0 : 1;
}

try {
  run();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
