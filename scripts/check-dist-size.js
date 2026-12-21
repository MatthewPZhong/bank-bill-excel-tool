// 打包产物体积/内容守卫脚本（size-startup-optimization Part A，A-F3）
//   背景：v3.0.0 app.asar 膨胀到 101MB（开发文档/测试脚本/开发依赖误入包）。
//   本脚本对构建产物 app.asar 做五类断言，防止瘦身后再次复发：
//     断言①：asar 文件体积 ≤ 60MB（阈值常量 MAX_ASAR_BYTES，v3.2.33 按实测校准）。
//     断言②：禁止路径不得出现在包内（开发文档/脚本/开发依赖/CHANGELOG/README）。
//     断言③：反向保护——若干运行时必需文件必须存在（防白名单漏列导致打包版缺文件）。
//     断言④：包内 package.json.version 必须存在且与当前源码一致（防检查陈旧产物）。
//     断言⑤：包内 build-info commit 必须与当前构建源码 HEAD 一致。
//   任一断言失败 → 打印逐条明细并 exit 1；全过 → 打印 PASS 摘要（含实测体积）。
//
// 用法：
//   node scripts/check-dist-size.js                       # 默认检查 dist/win-unpacked/resources/app.asar
//   node scripts/check-dist-size.js <path/to/app.asar>    # 指定 asar 路径
//
// 挂载：dist:win / dist:win:setup / dist:win:portable 命令链尾自动执行；
//       亦可经 npm run check:dist 单独运行。
//
// 退出码：0=全部断言通过 / 1=asar 缺失或任一断言失败

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const asar = require('@electron/asar');

// asar 体积上限：60MB（v3.2.33 按实测校准）。
//   原 25MB 阈值（A-D2）为瘦身预期值，但三大 Excel 库 exceljs(22M)/xlsx(7.2M)/xlsx-js-style(9.5M)
//   均运行时在用、无法删除，实测 asar ~57.5MB，导致 v3.0.5 起 main 构建长期 FAIL（PR 不跑 build job 故未暴露）。
//   按实测 ~57.5MB 留约 22% 模板/字体/依赖增长余量定为 70MB。
//   v3.2.33 正常增长到 70.32MB：依赖里的 .map（源码映射，17.8MB，运行时不读）改为不进包（package.json build.files），
//   实测降到约 52MB，上限随之下调到 60MB；.map 重新进包时会超过它。
const MAX_ASAR_BYTES = 60 * 1024 * 1024;

// 默认 asar 路径（可经 argv[2] 覆盖）
const DEFAULT_ASAR_PATH = path.join(
  __dirname,
  '..',
  'dist',
  'win-unpacked',
  'resources',
  'app.asar'
);

// 禁止出现的目录前缀（listPackage 返回 POSIX 风格、带前导斜杠的路径）
//   用前缀匹配：命中该目录本身或其下任意条目即视为违规。
const FORBIDDEN_DIR_PREFIXES = [
  '/docs/previews',
  '/docs/iterations',
  '/docs/analysis',
  '/docs/prs',
  '/scripts/',
  '/node_modules/@napi-rs',
];

// 禁止出现的根级文件（精确匹配，避免误伤子目录下的同名 README 等）
const FORBIDDEN_EXACT_FILES = ['/CHANGELOG.md', '/README.md'];

// 反向保护：运行时必需、必须存在于包内的文件（精确匹配）
const REQUIRED_FILES = [
  '/package.json',
  '/docs/USER_GUIDE.md',
  '/assets/币种映射表.xlsx',
  '/assets/VCC财务OP校验/VCC_移除归档Pending账单.xlsx',
  '/assets/VCC财务OP校验/VCC财务OP校验结果表_模板.xlsx',
  '/COMMON枚举.xlsx',
  '/src/main.js',
  '/src/build-info.js',
  '/src/main-process/background-execution/canary/packaged-runtime-runner.js',
  '/src/main-process/background-execution/canary/packaged-runtime-request.js',
  '/src/main-process/background-execution/canary/durable-worker.js',
  '/src/main-process/background-execution/canary/pure-compute-worker.js',
  '/src/main-process/background-execution/canary/canary-schema.js',
  '/src/main-process/background-execution/canary/pure-compute-policy.json',
  '/src/main-process/background-execution/canary/durable-policy.json',
];

function formatMB(bytes) {
  return (bytes / 1024 / 1024).toFixed(2) + 'MB';
}

function main() {
  const asarPath = process.argv[2]
    ? path.resolve(process.argv[2])
    : DEFAULT_ASAR_PATH;

  // 前置检查：asar 文件存在性
  if (!fs.existsSync(asarPath)) {
    console.error('[check-dist-size] 错误：未找到 asar 文件');
    console.error('  期望路径：' + asarPath);
    console.error('  请先执行构建（npm run dist:win 等），或通过参数指定 asar 路径。');
    process.exit(1);
  }

  const failures = [];

  // 断言①：体积 ≤ MAX_ASAR_BYTES（60MB，见上方常量注释）
  const asarBytes = fs.statSync(asarPath).size;
  if (asarBytes > MAX_ASAR_BYTES) {
    failures.push(
      '断言①体积超标：app.asar = ' +
        formatMB(asarBytes) +
        '，上限 ' +
        formatMB(MAX_ASAR_BYTES)
    );
  }

  // 列出包内全部路径，并归一化分隔符为 POSIX 斜杠。
  //   @electron/asar 的 listFiles 用 path.join 拼路径（filesystem.js），在 Windows
  //   上返回反斜杠形态（如 \docs\USER_GUIDE.md）；CI 构建跑在 windows-latest。
  //   不归一化则断言②禁止路径在 Windows 永远匹配不上（守卫静默失效）、断言③必需
  //   文件全量误报（每次构建必 FAIL）。归一化后下方断言逻辑三平台一致。
  const entries = asar.listPackage(asarPath).map((p) => p.split('\\').join('/'));

  // 断言②：禁止路径
  const forbiddenHits = [];
  for (const prefix of FORBIDDEN_DIR_PREFIXES) {
    if (entries.some((p) => p === prefix || p.startsWith(prefix))) {
      forbiddenHits.push(prefix);
    }
  }
  for (const file of FORBIDDEN_EXACT_FILES) {
    if (entries.includes(file)) {
      forbiddenHits.push(file);
    }
  }
  if (forbiddenHits.length > 0) {
    failures.push('断言②出现禁止路径：' + forbiddenHits.join('、'));
  }

  // 断言③：反向保护——必需文件必须存在
  const missingRequired = REQUIRED_FILES.filter((f) => !entries.includes(f));
  if (missingRequired.length > 0) {
    failures.push('断言③缺失必需文件：' + missingRequired.join('、'));
  }

  // 断言④：包内版本必须与当前源码 package.json 一致，防止旧 win-unpacked
  // 残留时 check:dist 对陈旧 app.asar 误报 PASS。
  const expectedVersion = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')
  ).version;
  let packagedVersion = '';
  try {
    const packagedManifest = JSON.parse(asar.extractFile(asarPath, 'package.json').toString('utf8'));
    packagedVersion = typeof packagedManifest.version === 'string'
      ? packagedManifest.version.trim()
      : '';
    if (!packagedVersion) {
      failures.push('断言④包内 package.json.version 缺失或为空');
    }
  } catch (error) {
    failures.push('断言④无法读取包内 package.json：' + (error && error.message ? error.message : String(error)));
  }
  if (packagedVersion && packagedVersion !== expectedVersion) {
    failures.push(
      `断言④包内版本不匹配：app.asar=${packagedVersion}，当前源码=${expectedVersion}`
    );
  }

  // 断言⑤：包内 build-info 必须来自当前源码 HEAD。打包入口会先执行
  // check-packaged-inputs，再生成 build-info；因此这个提交就是产物的唯一 source identity。
  let expectedCommit = '';
  let packagedCommit = '';
  try {
    expectedCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
    if (!expectedCommit) failures.push('断言⑤当前构建源码提交缺失或为空');
  } catch (error) {
    failures.push('断言⑤无法读取当前构建源码提交：' + (error && error.message ? error.message : String(error)));
  }
  try {
    const buildInfoSource = asar.extractFile(asarPath, 'src/build-info.js').toString('utf8');
    const assignment = /module\.exports\s*=\s*(\{[\s\S]*\})\s*;?\s*$/.exec(buildInfoSource);
    const buildInfo = assignment ? JSON.parse(assignment[1]) : null;
    packagedCommit = buildInfo && typeof buildInfo.commit === 'string'
      ? buildInfo.commit.trim()
      : '';
    if (!packagedCommit) failures.push('断言⑤包内 build-info commit 缺失或为空');
  } catch (error) {
    failures.push('断言⑤无法读取包内 build-info：' + (error && error.message ? error.message : String(error)));
  }
  if (packagedCommit && expectedCommit && packagedCommit !== expectedCommit) {
    failures.push(
      `断言⑤包内构建提交不匹配：app.asar=${packagedCommit}，当前源码=${expectedCommit}`
    );
  }

  // 输出结论
  if (failures.length > 0) {
    console.error('==== check-dist-size FAIL ====');
    console.error('  asar 路径：' + asarPath);
    console.error('  asar 体积：' + formatMB(asarBytes) + '（上限 ' + formatMB(MAX_ASAR_BYTES) + '）');
    console.error('  包内条目数：' + entries.length);
    console.error('  失败明细：');
    for (const f of failures) {
      console.error('    - ' + f);
    }
    process.exit(1);
  }

  console.log('==== check-dist-size PASS ====');
  console.log('  asar 路径：' + asarPath);
  console.log('  asar 体积：' + formatMB(asarBytes) + '（上限 ' + formatMB(MAX_ASAR_BYTES) + '）');
  console.log('  包内条目数：' + entries.length);
  console.log('  禁止路径：0 命中；必需文件：' + REQUIRED_FILES.length + '/' + REQUIRED_FILES.length + ' 齐全');
  console.log('  包内版本：' + packagedVersion + '（与当前源码一致）');
  console.log('  构建提交：' + packagedCommit + '（与当前源码一致）');
}

main();
