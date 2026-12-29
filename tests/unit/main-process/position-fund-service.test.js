'use strict';

// 平盘资金性质校验·服务（与销账服务一起建，真实 xlsx、真实后台线程、内存主库）。渠道、单号、金额均为虚构。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const D = require('../../../src/backend/position-recon/fund-nature/definitions');
const { STAGES } = require('../../../src/main-process/position-recon/service');
const { UBS, fxTransfer, bankRow, transferRow, repairRow, mappingRow, inboundRow } = require('../../helpers/position-fund-nature');
const { writeTable, writeAdjustments, readSheets, valuesOf } = require('../../helpers/position-fund-files');
const { ASSIGNMENT_ROWS, account, mappingRows, setupFeatures, prepareFund, prepareWriteoff } = require('../../helpers/position-fund-service');

const T1 = fxTransfer();
const sha = (filePath) => createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
const inputOf = (service, kind) => service.getState().inputs.find((item) => item.kind === kind);
const OUT = bankRow({ biz: 'OUT', type: 'FundTransfer-out', debit: 1000, recon: 'RO' });
const IN = bankRow({ biz: 'IN', type: 'FundTransfer-in', credit: 7800, currency: 'HKD', recon: 'RI', ...UBS });

test('从头到尾：缺表 → 缺订单表 → 缺买入方流水 → 补导两次 → 运行 → 调整 → 确认时提醒未处理的 → 仍然确认 → 导出 → 重启', async (t) => {
  const context = setupFeatures(t);
  const { make, file, load, ok, list } = context;
  const { fund, writeoff } = make();
  const first = fund.getState();
  assert.deepEqual([first.stage, first.inputs.map((item) => [item.kind, item.required, item.shared])], [STAGES.MISSING, [['assignment', true, true], ['repair', true, true], ['mapping', true, false],
    ['bank', true, false], ['transfer', true, false], ['inbound', false, false], ['outbound', false, false], ['payout', false, false], ['buyer', false, false]]]);
  assert.deepEqual((await fund.run()).missing, ['平盘渠道分工表', '账单修复表', '换汇渠道映射配置', '银行对账单', '网关原始调拨订单']);
  assert.match(fund.resolveImport({ kind: 'buyer' }).message, /请先导入「银行对账单」/);
  assert.match((await load(fund, 'buyer', [IN])).message, /请先导入「银行对账单」/);

  await prepareFund(context, fund, { bank: [OUT, bankRow({ biz: 'INB', type: 'Inbound', credit: 5, recon: 'I1' }), bankRow({ biz: 'INB2', type: 'Inbound', credit: 5, recon: 'I2', channel: 'SCB', region: 'GB' }),
    bankRow({ biz: 'ACC', type: 'Others', credit: 5 }), bankRow({ biz: 'THEIRS', type: 'outbound', debit: 5, ...UBS }), bankRow({ biz: 'LOST', type: 'FundTransfer-in', credit: 3, recon: 'R9' }),
    bankRow({ biz: 'NOFX', type: 'Fundtransfer-in&FX', credit: 9, recon: 'R8' })], transfer: T1.transfer, repair: T1.repair });
  // 共用的两张登记在销账那边，两边都看得到。
  assert.deepEqual([inputOf(writeoff, 'repair').imported, inputOf(fund, 'repair').imported, list('fund', 'inputs').length, list('writeoff', 'inputs').length], [true, true, 2, 1]);
  assert.deepEqual([fund.getState().stage, inputOf(fund, 'inbound').neededRows, inputOf(fund, 'outbound').neededRows, inputOf(fund, 'payout').neededRows, fund.getState().accounts.neededRows], [STAGES.READY, 2, 0, 0, 1]);

  const lacking = await fund.run();
  assert.deepEqual([lacking.status, lacking.missing], ['missing-orders', [{ kind: 'inbound', label: '网关原始入账订单', rows: 2, types: [{ name: 'Inbound', rows: 2 }] },
    { kind: 'account', label: '清结算银行账户表（设置 → 账户管理）', rows: 1, types: [{ name: 'Others', rows: 1 }] }]]);
  ok(await load(fund, 'inbound', [inboundRow({ recon: 'I1', origin: 'EUR' }), inboundRow({ recon: 'I2' }), inboundRow({ recon: '', no: 'X' })]));
  assert.match(inputOf(fund, 'inbound').warning, /有 1 行的「reconId」是空的，不参与核对/);
  // 手上没有账户表：把这类设为不校验就不再要求。
  ok(await fund.saveConfig({ config: { skipCheck: { enabled: true, types: ['Others'] }, customRules: [] } }));
  assert.equal(fund.getState().accounts.neededRows, 0);

  const missing = await fund.run();
  assert.deepEqual([missing.status, missing.missing], ['missing-buyers', { count: 1, groups: [{ channel: 'UBS-LU', situation: '有这个渠道，但没有这一笔', currency: 'HKD', count: 1, amount: '7800', mismatch: false, skipped: false }] }]);
  assert.deepEqual([fund.getState().stage, list('fund', 'runs'), list('fund', 'staging')], [STAGES.READY, [], []]);
  ok(await load(fund, 'buyer', [bankRow({ biz: 'U1', type: 'FundTransfer-in', credit: 1, currency: 'HKD', recon: 'ZZ', ...UBS })], { name: '买入方1.xlsx' }));
  assert.equal((await fund.run()).status, 'missing-buyers');
  const buyer = ok(await load(fund, 'buyer', [bankRow({ biz: 'U1', type: 'FundTransfer-in', credit: 1, currency: 'HKD', recon: 'ZZ', ...UBS }), IN], { name: '买入方2.xlsx' }));
  assert.match(buyer.message, /这次新增 1 行，跳过之前导入过的 1 行/);
  assert.deepEqual([inputOf(fund, 'buyer').fileName, inputOf(fund, 'buyer').rowCount], ['买入方1.xlsx 等 2 个文件', 2]);

  const ran = ok(await fund.run());
  assert.deepEqual(ran.run.stats.counts, { verified: 1, changed: 2, initiator: 0, pending: 1, missed: 1, none: 1, kept: 0 });
  assert.deepEqual([ran.run.stats.outside.changed, ran.run.stats.reasons, ran.run.stats.missing.count], [1, [{ label: '没找到调拨单，不知道发起方', count: 1 }], 0]);
  assert.match(ran.message, /我的渠道共 6 行：已改 2，待确认 1，由发起方回填 0，未命中 1，已核对 1，不判定 1；按设置没有校验 1 行（Others 1）；另有其他渠道或补导进来的、由我作为发起方回填的流水 1 行已改、0 行待确认/);
  assert.equal(fund.getState().stage, STAGES.PENDING);

  const target = fund.resolveExport();
  assert.deepEqual([target.mode, /^平盘资金性质待确认表_2026-12_\d{8}_\d{6}\.xlsx$/.test(target.defaultFileName)], ['pending', true]);
  ok(await fund.exportFile({ targetPath: file('待确认表.xlsx'), mode: 'pending' }));
  const pending = await readSheets(file('待确认表.xlsx'));
  const mark = pending.调整资金性质[0].at(-1).value.replace('运行标识：', '');
  const adjusted = ok(await fund.importAdjustments({ filePath: await writeAdjustments(file('调整.xlsx'), [{ biz: 'LOST', type: 'Fundtransfer-in&FX', fx: 'FX-UBS' }], { runId: mark }) }));
  assert.match(adjusted.message, /^已读取 1 行调整：改值 1 行，保持原值 0 行，由发起方回填 0 行；还有 1 行待确认$/);

  const { revision } = fund.getState().run;
  assert.match((await fund.confirm({ revision: ran.run.revision })).message, /已变化/, '调整后换了一份结果，拿旧标识不能确认');
  const unresolved = await fund.confirm({ revision });
  assert.deepEqual([unresolved.status, unresolved.count, unresolved.reasons], ['unresolved', 1, [{ label: '没找到调拨单，不知道发起方', count: 1 }]]);
  assert.equal(fund.getState().stage, STAGES.PENDING);
  const confirmed = ok(await fund.confirm({ revision, force: true }));
  assert.equal(confirmed.message, '已确认，批次 2026-12v1：改动 4 行；1 行待确认没有处理，保持原样，列在「未处理清单」里');
  assert.deepEqual([fund.getState().stage, list('fund', 'runs'), list('fund', 'batches').length], [STAGES.CONFIRMED, [], 1]);

  const result = fund.resolveExport();
  assert.deepEqual([result.mode, result.defaultFileName], ['result', '平盘资金性质校验结果_2026-12v1.xlsx']);
  ok(await fund.exportFile({ targetPath: file('结果.xlsx'), mode: 'result', source: 'batch', batchId: result.batchId }));
  const rows = valuesOf((await readSheets(file('结果.xlsx'))).渠道对账单);
  assert.deepEqual(rows.slice(1).map((row) => [row[2 + D.B.bizId], row[2 + D.B.fundType], row[2 + D.B.fxChannel]]), [['OUT', 'Fundtransfer-out&FX', 'FX-HSBC'], ['INB', 'Inbound&FX', 'FX-HSBC'],
    ['LOST', 'Fundtransfer-in&FX', 'FX-UBS'], ['IN', 'Fundtransfer-in&FX', 'FX-HSBC']]);

  // 重启：批次、阶段与原始文件都在；数据管理三栏可以翻看。
  const { fund: again } = make();
  assert.deepEqual([again.getState().stage, again.getState().latestBatch.batchNo], [STAGES.CONFIRMED, '2026-12v1']);
  const page = (section) => again.listRows({ source: 'batch', batchId: result.batchId, section });
  assert.deepEqual([page('result').total, page('result').headers.length, page('result').rows[0].slice(0, 1)], [4, 48, ['FundType：FundTransfer-out → Fundtransfer-out&FX；fxChannel：空 → FX-HSBC']]);
  assert.deepEqual([page('unresolved').total, page('unresolved').rows[0][0], page('unresolved').rows[0][4 + D.B.bizId]], [1, '没找到调拨单，不知道发起方', 'NOFX']);
  assert.deepEqual([page('transfers').total, page('transfers').headers.length, page('transfers').rows[0].slice(21, 25)], [1, 26, ['RO', 'RI', 'HSBC-SG', 'UBS-LU']]);
  assert.equal(page('nothing').status, 'error');
  assert.deepEqual(again.listOriginals().files.filter((item) => item.kind === 'buyer').map((item) => [item.fileName, item.rowCount, item.current, item.batches]),
    [['买入方2.xlsx', 2, true, ['2026-12v1']], ['买入方1.xlsx', 1, true, ['2026-12v1']]]);
});

test('共用的表与设置：换掉以后两个功能没确认的结果一起作废并说清楚；各自的配置只影响自己', async (t) => {
  const context = setupFeatures(t);
  const { load, ok, list, make } = context;
  const { fund, writeoff } = make();
  await prepareFund(context, fund, { bank: [OUT, IN], ...T1 });
  await prepareWriteoff(context, writeoff);
  const runBoth = async () => { ok(await fund.run()); ok(await writeoff.run()); assert.deepEqual([fund.getState().stage, writeoff.getState().stage, fund.getState().peerRuns, writeoff.getState().peerRuns], [STAGES.PENDING, STAGES.PENDING,
    [{ label: '平盘订单销账处理', inputs: ['assignment', 'repair'] }], [{ label: '平盘资金性质校验', inputs: ['assignment', 'repair'] }]]); };
  const gone = () => { assert.deepEqual([fund.getState().run, writeoff.getState().run, list('fund', 'runs'), list('writeoff', 'runs')], [null, null, [], []]); };
  await runBoth();
  const repaired = ok(await load(fund, 'repair', T1.repair));
  assert.match(repaired.message, /；原运行结果、「平盘订单销账处理」未确认的运行结果已作废，请重新运行$/);
  gone();
  await runBoth();
  assert.match(ok(await load(writeoff, 'repair', T1.repair)).message, /；原运行结果、「平盘资金性质校验」未确认的运行结果已作废，请重新运行$/);
  gone();
  await runBoth();
  ok(await fund.savePeriod({ period: '2026-11' }));
  gone();
  assert.equal(writeoff.getState().period, '2026-11');
  await runBoth();
  ok(await writeoff.saveAssignment({ column: '现有分工', value: 'Alex' }));
  gone();
  // 各自的配置、各自的表只作废自己的。
  await runBoth();
  ok(await fund.saveConfig({ config: { skipCheck: { enabled: false, types: [] }, customRules: [] } }));
  assert.deepEqual([fund.getState().run, writeoff.getState().stage], [null, STAGES.PENDING]);
  ok(await fund.run());
  ok(await load(fund, 'bank', [OUT, IN]));
  assert.deepEqual([fund.getState().run, writeoff.getState().stage], [null, STAGES.PENDING]);
  // 删除共用的表：交给销账那边删，一样两边作废。
  ok(await fund.run());
  const item = inputOf(fund, 'repair');
  const removed = ok(await fund.deleteData({ target: 'input', kind: 'repair', importedAt: item.importedAt }));
  assert.match(removed.message, /^已删除「账单修复表」；原运行结果、「平盘订单销账处理」未确认的运行结果已作废$/);
  gone();
  assert.deepEqual([fund.getState().stage, writeoff.getState().stage], [STAGES.MISSING, STAGES.MISSING]);
});

test('换过账户表：未确认的结果不能再调整、确认、导出，重新运行后可以；不需要账户的也一样按输入变了处理', async (t) => {
  const context = setupFeatures(t);
  const { file, ok, make, useAccounts } = context;
  const { fund } = make();
  useAccounts([account('100200300', 'USD'), account('555666777', 'HKD', '客资')]);
  const bank = [bankRow({ biz: 'ACC', type: 'Others', credit: 5, 'Payee CardNo': '100200300', 'Drawee CardNo': '555666777' })];
  await prepareFund(context, fund, { bank });
  const ran = ok(await fund.run());
  assert.deepEqual([ran.run.stats.counts.changed, fund.listRows({ source: 'run', section: 'result' }).rows[0][0]], [1, 'FundType：Others → Others&FX；fxChannel：空 → FX-HSBC']);
  useAccounts([account('100200300', 'USD'), account('555666777', 'USD', '客资')]);
  const state = fund.getState();
  assert.deepEqual([state.stage, state.run, state.staleRun], [STAGES.READY, null, true]);
  assert.match((await fund.confirm({ revision: ran.run.revision })).message, /运行之后输入或设置变过（例如账户管理里换了账户表，/);
  assert.match((await fund.importAdjustments({ filePath: await writeAdjustments(file('a.xlsx'), []) })).message, /请重新运行/);
  assert.equal((await fund.exportFile({ targetPath: file('p.xlsx'), mode: 'pending' })).status, 'error');
  assert.match(fund.resolveExport().message, /运行之后输入或设置变过（例如账户管理里换了账户表，/, '点导出时说的是结果不能用了，不是“还没有结果”');
  assert.deepEqual(ok(await fund.run()).run.stats.counts, { verified: 1, changed: 0, initiator: 0, pending: 0, missed: 0, none: 0, kept: 0 });
  assert.deepEqual([fund.getState().staleRun, ok(await fund.confirm({ revision: fund.getState().run.revision })).message], [false, '已确认，批次 2026-12v1：改动 0 行']);
  // 确认之后又换了：点导出时说批次在哪里导、要按现在的输入核对怎么办。
  assert.equal(fund.resolveExport().mode, 'result');
  useAccounts([account('100200300', 'USD')]);
  assert.match(fund.resolveExport().message, /^批次 2026-12v1 确认之后输入或设置变过。要导出这个批次，请到【配置\/数据管理】的「校验结果」；要按现在的输入核对，请重新点击【开始运行】$/);
});

test('软件升级改了核对口径：升级以前跑出来、还没有确认的结果不能再用，重新运行后可以；已确认的批次不受影响', async (t) => {
  const context = setupFeatures(t);
  const { db, file, ok, make } = context;
  const { fund } = make();
  await prepareFund(context, fund, { bank: [OUT, IN], transfer: T1.transfer, repair: T1.repair });
  // 以前版本的统计里没有口径的版本（v3.2.36），或是另一版。
  const age = (table, ruleset) => db.prepare(`UPDATE ${table} SET stats_json = json_${ruleset ? 'set' : 'remove'}(stats_json, '$.ruleset'${ruleset ? `, ${ruleset}` : ''})`).run();
  for (const ruleset of [0, 99]) {
    const ran = ok(await fund.run());
    age('position_fund_runs', ruleset);
    const state = fund.getState();
    assert.deepEqual([state.stage, state.run, state.staleRun, fund.listData().pending], [STAGES.READY, null, true, null]);
    for (const result of [await fund.confirm({ revision: ran.run.revision, force: true }), await fund.importAdjustments({ filePath: '不用读到' }), fund.resolveExport()]) {
      assert.deepEqual([result.status, /或软件升级改了核对口径，之前的结果不能再用，请重新运行$/.test(result.message)], ['error', true], result.message);
    }
  }
  // 重新运行以后照常；回导过的仍是这一版的结果。
  ok(await fund.run());
  ok(await fund.importAdjustments({ filePath: await writeAdjustments(file('a.xlsx'), []) }));
  ok(await fund.confirm({ revision: fund.getState().run.revision }));
  age('position_fund_batches', 0);
  assert.deepEqual([fund.getState().stage, fund.resolveExport().mode], [STAGES.CONFIRMED, 'result']);
  ok(await fund.exportFile({ targetPath: file('r.xlsx'), mode: 'result', source: 'batch', batchId: fund.getState().latestBatch.id }));
});

test('确认期间换了账户表：不生成批次，也不留文件；重新运行后可以确认', async (t) => {
  const context = setupFeatures(t);
  const { ok, make, useAccounts, list } = context;
  const { fund } = make();
  useAccounts([account('100200300', 'USD')]);
  await prepareFund(context, fund, { bank: [OUT, IN], ...T1 });
  const { revision } = ok(await fund.run()).run;
  const confirming = fund.confirm({ revision });
  assert.equal(fund.getState().busy, 'confirm');
  useAccounts([account('100200300', 'EUR')]);
  const outcome = await confirming;
  assert.deepEqual([outcome.status, /请重新运行$/.test(outcome.message), list('fund', 'batches'), list('fund', 'staging'), fund.listData().batches], ['error', true, [], [], []]);
  ok(await fund.run());
  assert.equal(ok(await fund.confirm({ revision: fund.getState().run.revision })).batch.batchNo, '2026-12v1');
});

test('共用两张表存下的原始文件已经丢失：照常确认，写明哪个文件没有存进批次', async (t) => {
  const context = setupFeatures(t);
  const { ok, make, root, logs } = context;
  const { fund } = make();
  await prepareFund(context, fund, { bank: [OUT, IN], ...T1 });
  ok(await fund.run());
  const repair = fund.listOriginals().files.find((item) => item.kind === 'repair');
  fs.rmSync(path.join(root('writeoff'), 'originals', `${repair.sha256}.xlsx`));
  const confirmed = ok(await fund.confirm({ revision: fund.getState().run.revision }));
  assert.equal(confirmed.warning, `「账单修复表」的原始文件「${repair.fileName}」已丢失、读不出来或被改动过，没有存进这个批次，以后不能从这个批次导出`);
  assert.deepEqual(logs.filter((entry) => /结果已确认/.test(entry.message)).map((entry) => [entry.level, entry.details.includes('missingOriginals=1')]), [['warning', true]]);
  const ofBatch = fund.listOriginals().files.filter((item) => item.batches.length).map((item) => [item.kind, item.stored]);
  assert.deepEqual([ofBatch.find(([kind]) => kind === 'repair'), ofBatch.find(([kind]) => kind === 'assignment')], [['repair', false], ['assignment', true]]);
});

test('原始文件在软件关着时丢失，或导入时没有勾选存储：确认时一样提示；现在没有勾选存储的不提示', async (t) => {
  const context = setupFeatures(t);
  const { ok, make, load, root, logs } = context;
  const { fund } = make();
  await prepareFund(context, fund, { bank: [OUT, IN], ...T1 });
  const fileOf = (service, kind) => service.listOriginals().files.find((item) => item.kind === kind && item.current);
  const repair = fileOf(fund, 'repair');
  fs.rmSync(path.join(root('writeoff'), 'originals', `${repair.sha256}.xlsx`));
  // 重启时已从登记里去掉，确认的时候不再知道它存过。
  const { fund: again, writeoff } = make();
  assert.equal(fileOf(again, 'repair').stored, false);
  ok(await writeoff.saveImportOptions({ keepOriginals: false }));
  ok(await load(again, 'mapping', [mappingRow({ bank: 'HSBC', region: 'SG', fx: 'FX-HSBC' }), mappingRow({ bank: 'UBS', region: 'LU', fx: 'FX-UBS' })], { name: '没有存的映射.xlsx' }));
  ok(await again.run());
  const confirm = async (service) => { const { warning } = ok(await service.confirm({ revision: service.getState().run.revision })); return warning; };
  assert.equal(await confirm(again), '');
  ok(await writeoff.saveImportOptions({ keepOriginals: true }));
  ok(await again.run());
  assert.equal(await confirm(again), `「换汇渠道映射配置」的原始文件「没有存的映射.xlsx」、「账单修复表」的原始文件「${repair.fileName}」没有存着（导入时没有勾选「存储原始导入文件」，或已丢失），以后不能从这个批次导出`);
  assert.deepEqual(logs.filter((entry) => /结果已确认/.test(entry.message)).map((entry) => [entry.level, /missingOriginals=2/.test(entry.details)]), [['info', false], ['warning', true]]);
  // 自己存的、应用开着的时候丢失：登记还在，文件已经没有了。两种原因都有时分开写。
  fs.rmSync(path.join(root('fund'), 'originals', `${fileOf(again, 'bank').sha256}.xlsx`));
  const assignment = fileOf(again, 'assignment');
  fs.rmSync(path.join(root('writeoff'), 'originals', `${assignment.sha256}.xlsx`));
  ok(await again.run());
  const both = await confirm(again);
  assert.match(both, /^「平盘渠道分工表」的原始文件「.+」已丢失、读不出来或被改动过，没有存进这个批次；「/);
  assert.match(both, /「银行对账单」的原始文件「.+」.*没有存着（导入时没有勾选「存储原始导入文件」，或已丢失），以后不能从这个批次导出$/);
  // 几张表都换成存着的：只有以前的批次用过的那几个不见了，不关这个批次的事。
  for (const [kind, rows] of [['assignment', ASSIGNMENT_ROWS], ['repair', T1.repair], ['mapping', mappingRows], ['bank', [OUT, IN, bankRow({ biz: 'MORE', type: 'HX-in', credit: 5 })]]]) ok(await load(again, kind, rows));
  ok(await again.run());
  assert.equal(await confirm(again), '');
  assert.equal(again.listOriginals().files.some((item) => item.kind === 'bank' && !item.current), true);
});

test('共用表的原始文件还在、却读不出来：照常确认并提示，不因为一份备份拦着', async (t) => {
  const context = setupFeatures(t);
  const { ok, make, root, list } = context;
  const { fund } = make();
  await prepareFund(context, fund, { bank: [OUT, IN], ...T1 });
  ok(await fund.run());
  // 换成同名的文件夹：打得开名字、读不出内容，几个系统上都一样。
  const repair = fund.listOriginals().files.find((item) => item.kind === 'repair');
  const kept = path.join(root('writeoff'), 'originals', `${repair.sha256}.xlsx`);
  fs.rmSync(kept);
  fs.mkdirSync(kept);
  const confirmed = ok(await fund.confirm({ revision: fund.getState().run.revision }));
  assert.equal(confirmed.warning, `「账单修复表」的原始文件「${repair.fileName}」已丢失、读不出来或被改动过，没有存进这个批次，以后不能从这个批次导出`);
  assert.deepEqual([list('fund', 'batches').length, list('fund', 'staging'), list('fund', 'originals').includes(`${repair.sha256}.xlsx`)], [1, [], false]);
});

test('几个文件合成的表，存下的原件丢了其中一个：重启之后仍说得出是哪一个，确认时提示；没有勾选存储的也逐个列出', async (t) => {
  const context = setupFeatures(t);
  const { ok, make, root, file } = context;
  const { fund, writeoff } = make();
  await prepareFund(context, fund, { bank: [OUT], ...T1 });
  const filePaths = [await writeTable(file('流水_1.xlsx'), 'bank', [OUT]), await writeTable(file('流水_2.xlsx'), 'bank', [IN])];
  const banks = (service) => service.listOriginals().files.filter((item) => item.kind === 'bank').map((item) => [item.fileName, item.rowCount, item.stored, item.current, item.batches]);
  ok(await fund.importFile({ kind: 'bank', filePaths }));
  assert.deepEqual(banks(fund), [['流水_1.xlsx', 1, true, true, []], ['流水_2.xlsx', 1, true, true, []]]);
  fs.rmSync(path.join(root('fund'), 'originals', `${sha(filePaths[1])}.xlsx`));
  const { fund: again, writeoff: settings } = make();
  assert.deepEqual(banks(again), [['流水_1.xlsx', 1, true, true, []], ['流水_2.xlsx', 1, false, true, []]]);
  ok(await again.run());
  const confirmed = ok(await again.confirm({ revision: again.getState().run.revision }));
  assert.equal(confirmed.warning, '「银行对账单」的原始文件「流水_2.xlsx」没有存着（导入时没有勾选「存储原始导入文件」，或已丢失），以后不能从这个批次导出');
  assert.deepEqual(banks(again), [['流水_1.xlsx', 1, true, true, ['2026-12v1']], ['流水_2.xlsx', 1, false, true, ['2026-12v1']]]);
  // 没有存的：一个文件一行。换掉之后，批次里的照旧各列一行。
  ok(await settings.saveImportOptions({ keepOriginals: false }));
  ok(await again.importFile({ kind: 'bank', filePaths: [await writeTable(file('流水_3.xlsx'), 'bank', [OUT]), await writeTable(file('流水_4.xlsx'), 'bank', [IN])] }));
  assert.deepEqual(banks(again).sort(), [['流水_1.xlsx', 1, true, false, ['2026-12v1']], ['流水_2.xlsx', 1, false, false, ['2026-12v1']], ['流水_3.xlsx', 1, false, true, []], ['流水_4.xlsx', 1, false, true, []]]);
  assert.equal(writeoff.getState().status, 'success');
});

test('数据文件在应用开着时丢了：说明是哪一份、怎么办，不在原处留下空文件；照着做以后可以接着用', async (t) => {
  const context = setupFeatures(t);
  const { ok, load, list, root, make, db, file } = context;
  const { fund, writeoff } = make();
  const fileOf = (feature, kind) => path.join(root(feature), db.prepare(`SELECT file_rel_path AS rel FROM ${feature === 'fund' ? 'position_fund' : 'position_recon'}_inputs WHERE kind = ?`).get(kind).rel);
  await prepareFund(context, fund, { bank: [OUT, IN], ...T1 });
  ok(await fund.run());
  const batch = ok(await fund.confirm({ revision: fund.getState().run.revision })).batch;
  fs.rmSync(path.join(root('fund'), 'batches', list('fund', 'batches')[0]));
  assert.equal((await fund.run()).message, '批次 2026-12v1 的数据文件已丢失，不能核对流水在里面归了哪张调拨单。请到【配置/数据管理】的「校验结果」里删除，再重新运行');
  const lostBatch = '批次 2026-12v1 的数据文件已丢失，不能再查看、导出，请到【配置/数据管理】里删除这个批次';
  assert.equal(fund.listRows({ source: 'batch', batchId: batch.id, section: 'result' }).message, lostBatch);
  assert.equal((await fund.exportFile({ targetPath: file('批次.xlsx'), mode: 'result', source: 'batch', batchId: batch.id })).message, lostBatch);
  assert.deepEqual([list('fund', 'batches'), list('fund', 'runs')], [[], []], '不留下空文件');
  ok(await fund.deleteData({ target: 'batch', batchId: batch.id }));
  ok(await fund.run());
  // 输入表丢了：说明是哪一张。两个功能都一样。
  fs.rmSync(fileOf('fund', 'transfer'));
  assert.equal((await fund.run()).message, '「网关原始调拨订单」的数据文件已丢失，请重新导入');
  await prepareWriteoff(context, writeoff);
  fs.rmSync(fileOf('writeoff', 'statement'));
  assert.equal((await writeoff.run()).message, '「平盘交易对账单」的数据文件已丢失，请重新导入');
  assert.deepEqual([fs.existsSync(fileOf('fund', 'transfer')), fs.existsSync(fileOf('writeoff', 'statement'))], [false, false]);
  ok(await load(fund, 'transfer', T1.transfer));
  ok(await load(fund, 'buyer', [bankRow({ biz: 'U-1', type: 'FundTransfer-in', credit: 1, currency: 'HKD', recon: 'ZZ', ...UBS })]));
  ok(await fund.run());
  // 运行结果丢了：看、确认、导出、回导都说重新运行。两个功能都一样。
  for (const [feature, service] of [['fund', fund], ['writeoff', writeoff]]) {
    if (feature === 'writeoff') { await prepareWriteoff(context, writeoff); ok(await writeoff.run()); }
    fs.rmSync(path.join(root(feature), 'runs', list(feature, 'runs')[0]));
    const { revision } = service.getState().run;
    const messages = [service.listRows({ source: 'run', section: 'result', table: 'writeoff' }).message, (await service.confirm({ revision, force: true })).message,
      (await service.exportFile({ targetPath: file(`${feature}-导出.xlsx`), mode: 'pending' })).message];
    if (feature === 'fund') messages.push((await fund.importAdjustments({ filePath: await writeAdjustments(file('调整.xlsx'), []) })).message);
    assert.deepEqual([...new Set(messages)], ['运行结果的数据文件已丢失，请重新点击【开始运行】'], feature);
    assert.deepEqual(list(feature, 'runs'), []);
  }
  ok(await fund.run());
  // 买入方对账单是合并进去的，要先删掉才能重新补导：看结果、确认、再补导时都这样说明。
  fs.rmSync(fileOf('fund', 'buyer'));
  const lostBuyer = '「买入方银行对账单」的数据文件已丢失，请先到【配置/数据管理】的「导入文件」里删除它，再重新补导';
  const buyerRows = [bankRow({ biz: 'U-2', type: 'FundTransfer-in', credit: 1, currency: 'HKD', recon: 'ZZ', ...UBS })];
  assert.deepEqual([fund.listRows({ source: 'run', section: 'result' }).message, (await fund.confirm({ revision: fund.getState().run.revision, force: true })).message, (await load(fund, 'buyer', buyerRows)).message], [lostBuyer, lostBuyer, lostBuyer]);
  assert.equal(fs.existsSync(fileOf('fund', 'buyer')), false);
  assert.equal((await fund.run()).message, lostBuyer);
  ok(await fund.deleteData({ target: 'input', kind: 'buyer', importedAt: inputOf(fund, 'buyer').importedAt }));
  ok(await load(fund, 'buyer', buyerRows));
  ok(await fund.run());
  // 只剩一个空文件的，重启时同样算丢失，空文件一并删掉。
  const bank = fileOf('fund', 'bank');
  fs.writeFileSync(bank, '');
  const { fund: again } = make();
  assert.deepEqual([inputOf(again, 'bank').imported, fs.existsSync(bank), again.getState().stage], [false, false, STAGES.MISSING]);
});

test('批次的数据文件在软件关着时丢失：重启后仍留在列表里，运行时一次列全、不当作没有这几个批次；删除之后可以运行。销账的批次也一样留着', async (t) => {
  const context = setupFeatures(t);
  const { ok, list, root, make, logs } = context;
  const { fund, writeoff } = make();
  await prepareFund(context, fund, { bank: [OUT, IN], ...T1 });
  for (let count = 0; count < 3; count += 1) { ok(await fund.run()); ok(await fund.confirm({ revision: fund.getState().run.revision })); }
  await prepareWriteoff(context, writeoff);
  ok(await writeoff.run());
  ok(await writeoff.confirm({ revision: writeoff.getState().run.revision, force: true }));
  assert.deepEqual([fund.listData().batches.length, writeoff.listData().batches.length], [3, 1]);
  const relOf = (batchNo) => context.db.prepare('SELECT file_rel_path AS rel FROM position_fund_batches WHERE batch_no = ?').get(batchNo).rel;
  for (const batchNo of ['2026-12v1', '2026-12v3']) fs.rmSync(path.join(root('fund'), relOf(batchNo)));
  for (const name of list('writeoff', 'batches')) fs.rmSync(path.join(root('writeoff'), 'batches', name));
  const { fund: again, writeoff: other } = make();
  const { batches } = again.listData();
  assert.deepEqual([batches.map((item) => item.batchNo).sort(), other.listData().batches.map((item) => item.batchNo)], [['2026-12v1', '2026-12v2', '2026-12v3'], ['2026-12v1']], '第③步要能点名是哪个批次丢了');
  assert.ok(logs.some((entry) => /2 个批次的数据文件已丢失，仍留在列表里/.test(entry.message)));
  const refused = await again.run();
  assert.equal(refused.status, 'error');
  assert.match(refused.message, /^批次 2026-12v3、2026-12v1 的数据文件已丢失，不能核对流水在里面归了哪张调拨单。请到【配置\/数据管理】的「校验结果」里删除，再重新运行$/);
  for (const batchNo of ['2026-12v1', '2026-12v3']) ok(await again.deleteData({ target: 'batch', batchId: batches.find((item) => item.batchNo === batchNo).id }));
  ok(await again.run());
  // 删掉的批次号不再使用。
  assert.equal(ok(await again.confirm({ revision: again.getState().run.revision })).batch.batchNo, '2026-12v4');
});

test('数据目录里的子目录在应用开着时被删掉：导入、运行、确认都照常写得进去，不用重启', async (t) => {
  const context = setupFeatures(t);
  const { ok, load, list, root, make } = context;
  const { fund, writeoff } = make();
  await prepareFund(context, fund, { bank: [OUT, IN], ...T1 });
  const drop = (feature, ...names) => { for (const name of names) fs.rmSync(path.join(root(feature), name), { recursive: true, force: true }); };
  drop('fund', 'runs', 'staging');
  ok(await fund.run());
  drop('fund', 'batches', 'originals', 'staging');
  ok(await fund.confirm({ revision: fund.getState().run.revision }));
  assert.deepEqual([list('fund', 'batches').length, list('fund', 'originals').length], [1, 2], '共用的两张表各留一份');
  drop('fund', 'inputs', 'originals');
  for (const [kind, label, rows] of [['bank', '银行对账单', [OUT, IN]], ['transfer', '网关原始调拨订单', T1.transfer]]) {
    assert.equal((await fund.run()).message, `「${label}」的数据文件已丢失，请重新导入`);
    ok(await load(fund, kind, rows));
  }
  ok(await fund.run());
  drop('writeoff', 'inputs', 'originals', 'staging');
  ok(await load(writeoff, 'repair', T1.repair));
  await prepareWriteoff(context, writeoff);
  ok(await writeoff.run());
  ok(await fund.run());
});

test('补导过的买入方原始文件丢了：仍列出来并标明没有存；再补导之后每个文件各是一行', async (t) => {
  const context = setupFeatures(t);
  const { ok, load, root, file, make } = context;
  const { fund } = make();
  const other = (biz) => bankRow({ biz, type: 'FundTransfer-in', credit: 1, currency: 'HKD', recon: 'ZZ', ...UBS });
  await prepareFund(context, fund, { bank: [OUT], ...T1 });
  for (const name of ['A', 'B']) ok(await load(fund, 'buyer', [other(`U-${name}`)], { name: `${name}.xlsx` }));
  fs.rmSync(path.join(root('fund'), 'originals', `${sha(file('A.xlsx'))}.xlsx`));
  const { fund: again } = make();
  const buyers = () => again.listOriginals().files.filter((item) => item.kind === 'buyer').map((item) => [item.fileName, item.stored, item.current, item.batches]).sort();
  assert.deepEqual(buyers(), [['A.xlsx', false, true, []], ['B.xlsx', true, true, []]]);
  ok(await again.run({ skipMissingBuyers: true }));
  ok(await again.confirm({ revision: again.getState().run.revision, force: true }));
  ok(await load(again, 'buyer', [other('U-C')], { name: 'C.xlsx' }));
  assert.deepEqual(buyers(), [['A.xlsx', false, true, ['2026-12v1']], ['B.xlsx', true, true, ['2026-12v1']], ['C.xlsx', true, true, []]]);
});

test('导入做完时窗口已经关掉：结果只在发起它的那个功能的界面里补上；共用的表按从哪边导入的算', async (t) => {
  const context = setupFeatures(t);
  const { ok, file, make } = context;
  const { fund, writeoff } = make();
  await prepareFund(context, fund, { bank: [OUT, IN], ...T1 });
  const closed = () => false;
  const missed = () => [fund, writeoff].map((service) => { const item = service.getState().missedImport; if (!item) return null; const { id, ...rest } = item; return [typeof id, rest]; });
  const bank = await writeTable(file('窗口.xlsx'), 'bank', [OUT, IN]);
  ok(await fund.run());
  const own = ok(await fund.importFile({ kind: 'bank', filePath: bank, isDelivered: closed }));
  assert.match(own.message, /；原运行结果已作废/);
  assert.deepEqual(missed(), [['string', own], null]);
  const repair = await writeTable(file('窗口修复.xlsx'), 'repair', T1.repair);
  const viaFund = ok(await fund.importFile({ kind: 'repair', filePath: repair, isDelivered: closed }));
  assert.deepEqual(missed(), [['string', viaFund], null]);
  const viaWriteoff = ok(await writeoff.importFile({ kind: 'repair', filePath: repair, isDelivered: closed }));
  assert.deepEqual(missed(), [null, ['string', viaWriteoff]]);
});

test('批次各留一份共用表的原始文件：换表、删批次都互不影响；换掉银行对账单时补导的买入方一并清空', async (t) => {
  const context = setupFeatures(t);
  const { file, load, ok, list, make } = context;
  const { fund, writeoff } = make();
  await prepareFund(context, fund, { bank: [OUT], ...T1, buyer: [IN] });
  ok(await fund.run());
  ok(await fund.confirm({ revision: fund.getState().run.revision }));
  const before = fund.listOriginals().files.find((item) => item.kind === 'repair');
  assert.deepEqual([before.stored, before.current, before.batches], [true, true, ['2026-12v1']]);
  const old = file(before.fileName);
  const next = ok(await load(fund, 'repair', [...T1.repair, repairRow({ no: 'T9', side: 'in', ref: 'X' })]));
  assert.notEqual(sha(old), sha(next.filePath));
  const files = fund.listOriginals().files.filter((item) => item.kind === 'repair');
  assert.deepEqual(files.map((item) => [item.fileName, item.current, item.batches]), [[path.basename(next.filePath), true, []], [before.fileName, false, ['2026-12v1']]]);
  // 销账那边只剩当前这份；批次用的那份在资金性质自己的目录里，逐字节导得出来。
  assert.equal(list('writeoff', 'originals').includes(`${sha(old)}.xlsx`), false);
  assert.equal(list('fund', 'originals').includes(`${sha(old)}.xlsx`), true);
  for (const [item, source] of [[files[1], old], [files[0], next.filePath]]) {
    const targetPath = file(`取回-${item.fileName}`);
    assert.equal(fund.resolveOriginal({ id: item.id }).defaultFileName, item.fileName);
    ok(await fund.exportOriginal({ id: item.id, targetPath }));
    assert.equal(sha(targetPath), sha(source));
  }
  // 在销账里看得到共用的两张，看不到资金性质自己的。
  assert.deepEqual([...new Set(writeoff.listOriginals().files.map((item) => item.kind))].sort(), ['assignment', 'repair']);

  assert.match(ok(await load(fund, 'bank', [OUT, IN])).message, /；补导过的「买入方银行对账单」一并清空/);
  assert.equal(inputOf(fund, 'buyer').imported, false);
  // 原来那批仍看得到补导的那个文件；删掉批次后，没人用的原始文件一起删。
  assert.equal(fund.listOriginals().files.some((item) => item.kind === 'buyer' && !item.current && item.batches.length === 1), true);
  ok(await fund.deleteData({ target: 'batch', batchId: fund.getState().latestBatch.id }));
  assert.equal(list('fund', 'originals').includes(`${sha(old)}.xlsx`), false);
  assert.equal(fund.listOriginals().files.some((item) => item.kind === 'buyer'), false);
  ok(await load(fund, 'buyer', [bankRow({ biz: 'U9', type: 'FundTransfer-in', credit: 1, ...UBS })]));
  assert.match(ok(await fund.deleteData({ target: 'input', kind: 'bank', importedAt: inputOf(fund, 'bank').importedAt })).message, /^已删除「银行对账单」；补导过的「买入方银行对账单」一并清空$/);
  assert.deepEqual([inputOf(fund, 'buyer').imported, fund.getState().stage], [false, STAGES.MISSING]);
});

test('一条流水在以前的批次里归了另一张调拨单：这张单两边都待确认；没改动的流水也登记归属；删掉那个批次后不再拦', async (t) => {
  const context = setupFeatures(t);
  const { load, ok, make } = context;
  const { fund } = make();
  // 已经填好的两行：第一次运行时是“已核对”，没有改动。
  const done = [bankRow({ biz: 'OUT', type: 'Fundtransfer-out&FX', debit: 1000, recon: 'RO', fx: 'FX-HSBC' }), bankRow({ biz: 'IN', type: 'Fundtransfer-in&FX', credit: 7800, currency: 'HKD', recon: 'RI', fx: 'FX-HSBC', ...UBS })];
  await prepareFund(context, fund, { bank: done, ...T1 });
  assert.equal(ok(await fund.run()).run.stats.counts.verified, 1);
  ok(await fund.confirm({ revision: fund.getState().run.revision }));
  // 同样的两条流水，这次修复表把它们归给了另一张单。
  const T2 = fxTransfer('T2');
  ok(await load(fund, 'transfer', T2.transfer));
  ok(await load(fund, 'repair', T2.repair));
  const again = ok(await fund.run());
  assert.deepEqual([again.run.stats.counts.pending, again.run.stats.outside.pending, again.run.stats.reasons], [1, 1, [{ label: '在以前的批次里归了另一张调拨单', count: 2 }]]);
  assert.match(fund.listRows({ source: 'run', section: 'unresolved' }).rows[0][1], /2026-12v1/);
  // 删掉核对过归属的批次：现有的待确认结果还是按它判的，不能再用，重新运行后可以。
  ok(await fund.deleteData({ target: 'batch', batchId: fund.getState().latestBatch.id }));
  const state = fund.getState();
  assert.deepEqual([state.stage, state.run, state.staleRun], [STAGES.READY, null, true]);
  assert.match((await fund.confirm({ revision: again.run.revision, force: true })).message, /或删除了核对过归属的批次），或软件升级改了核对口径，之前的结果不能再用，请重新运行$/);
  assert.equal(ok(await fund.run()).run.stats.counts.verified, 1);
  ok(await fund.confirm({ revision: fund.getState().run.revision }));
  // 与这次的流水无关的批次，删了不影响。
  ok(await load(fund, 'bank', [bankRow({ biz: 'Z', type: 'FX-buy', credit: 1 })]));
  ok(await fund.run());
  ok(await fund.deleteData({ target: 'batch', batchId: fund.getState().latestBatch.id }));
  assert.deepEqual([fund.getState().stage, fund.getState().staleRun], [STAGES.PENDING, false]);
});

test('买入方对账单有更正：一次说全哪几行、要怎么换；照着删除后重新补导就能对上；原来导入的几个文件一直各列一行', async (t) => {
  const context = setupFeatures(t);
  const { load, ok, make } = context;
  const { fund } = make();
  const wrong = bankRow({ biz: 'IN', type: 'FundTransfer-in', credit: 780, currency: 'HKD', recon: 'RI', ...UBS });
  const other = (biz) => bankRow({ biz, type: 'FundTransfer-in', credit: 1, currency: 'HKD', recon: 'ZZ', ...UBS });
  await prepareFund(context, fund, { bank: [OUT], ...T1 });
  ok(await load(fund, 'buyer', [wrong, other('U1')], { name: 'A.xlsx' }));
  ok(await load(fund, 'buyer', [other('U2')], { name: 'B.xlsx' }));
  const near = await fund.run();
  assert.deepEqual([near.status, near.missing.groups.map((group) => [group.situation, group.mismatch])], ['missing-buyers', [['有单号相同的，但金额、币种或方向不符', true]]]);
  const clash = await load(fund, 'buyer', [IN, other('U1')], { name: '更正.xlsx' });
  assert.deepEqual([clash.status, clash.errorCount, clash.errors[0].message], ['rejected', 1, 'BizId「IN」与之前导入的同一笔流水内容不同（Credit Amount）']);
  assert.equal(clash.message, '「买入方银行对账单」有 1 处不合格，未导入；补导只能增加流水，不能改之前导入过的。要换成更正过的对账单，请先在【配置/数据管理】的「导入文件」里删除「买入方银行对账单」，再重新补导');
  assert.doesNotMatch((await load(fund, 'buyer', [bankRow({ biz: '' })])).message, /补导只能增加/);
  // 先按现在的确认一批，再补导一个文件：A、B 仍各是一行，当前与批次都用到。
  ok(await fund.run({ skipMissingBuyers: true }));
  ok(await fund.confirm({ revision: fund.getState().run.revision, force: true }));
  ok(await load(fund, 'buyer', [other('U3')], { name: 'C.xlsx' }));
  const buyers = () => fund.listOriginals().files.filter((item) => item.kind === 'buyer').map((item) => [item.fileName, item.current, item.batches]).sort();
  assert.deepEqual(buyers(), [['A.xlsx', true, ['2026-12v1']], ['B.xlsx', true, ['2026-12v1']], ['C.xlsx', true, []]]);
  ok(await fund.deleteData({ target: 'input', kind: 'buyer', importedAt: inputOf(fund, 'buyer').importedAt }));
  ok(await load(fund, 'buyer', [IN], { name: '更正.xlsx' }));
  assert.equal(ok(await fund.run()).run.stats.outside.changed, 1);
});

test('按需的表分别给出要核对的行数与各 FundType 的行数；设为不校验的单独数，运行后说明列出没有校验的', async (t) => {
  const context = setupFeatures(t);
  const { load, ok, make } = context;
  const { fund } = make();
  const flow = (biz, type, extra = {}) => bankRow({ biz, type, ...(/^(outbound|Ach)/.test(type) ? { debit: 5 } : { credit: 5 }), recon: `R-${biz}`, ...extra });
  await prepareFund(context, fund, { bank: [flow('A1', 'Inbound'), flow('A2', 'Wire Return'), flow('A3', 'Inbound', { channel: 'SCB', region: 'GB' }), flow('B1', 'outbound'), flow('B2', 'outbound'), flow('B3', 'Ach Return'),
    flow('H', 'HX-in'), flow('X', 'Inbound', UBS)], inbound: [] });
  const need = (kind) => { const { neededRows, neededTypes, skippedRows } = inputOf(fund, kind); return [neededRows, neededTypes.map((item) => `${item.name} ${item.rows}`).sort(), skippedRows]; };
  assert.deepEqual([need('inbound'), need('outbound'), need('payout'), need('bank')], [[3, ['Inbound 2', 'Wire Return 1'], 0], [3, ['Ach Return 1', 'outbound 2'], 0], [0, [], 0], [null, [], 0]]);
  ok(await fund.saveConfig({ config: { skipCheck: { enabled: true, types: ['outbound'] }, customRules: [] } }));
  assert.deepEqual([need('outbound'), need('inbound')], [[1, ['Ach Return 1'], 2], [3, ['Inbound 2', 'Wire Return 1'], 0]]);
  assert.deepEqual((await fund.run()).missing, [{ kind: 'outbound', label: '网关原始出账订单', rows: 1, types: [{ name: 'Ach Return', rows: 1 }] }]);
  ok(await fund.saveConfig({ config: { skipCheck: { enabled: true, types: ['outbound', 'Ach Return'] }, customRules: [] } }));
  assert.deepEqual(need('outbound'), [0, [], 3]);
  const ran = ok(await fund.run());
  assert.match(ran.message, /；按设置没有校验 3 行（outbound 2、Ach Return 1）/);
  assert.deepEqual(ran.run.stats.skipped, [{ name: 'outbound', rows: 2 }, { name: 'Ach Return', rows: 1 }]);
  // 单号对得上、但按设置不校验的收款：说的是设置，不是没有导入。
  ok(await load(fund, 'transfer', [transferRow({ no: 'S1', recv: 'SCB-GB' })]));
  ok(await load(fund, 'repair', [repairRow({ no: 'S1', side: 'out', ref: 'RO' }), repairRow({ no: 'S1', side: 'in', ref: 'RI' })]));
  ok(await load(fund, 'bank', [OUT, flow('S', 'outbound', { debit: null, credit: 7800, currency: 'HKD', recon: 'RI', channel: 'SCB', region: 'GB' })]));
  assert.deepEqual((await fund.run()).missing.groups, [{ channel: 'SCB-GB', situation: '有单号相同的，但 FundType 设为不校验', currency: 'HKD', count: 1, amount: '7800', mismatch: false, skipped: true }]);
  ok(await load(fund, 'bank', [flow('B1', 'outbound'), flow('B2', 'outbound'), flow('B3', 'Ach Return')]));
  // 有几种列几种，不省略。
  const many = ['Inbound', 'Wire Return', 'outbound', 'Ach Return', 'Test', 'Others', 'Revenue Clear', 'Reversal&FX'];
  ok(await load(fund, 'bank', many.map((type, index) => flow(`N${index}`, type))));
  ok(await fund.saveConfig({ config: { skipCheck: { enabled: true, types: many }, customRules: [] } }));
  assert.match(ok(await fund.run()).message, new RegExp(`；按设置没有校验 8 行（${many.map((type) => `${type} 1`).join('、')}）`));
  ok(await load(fund, 'bank', [flow('B1', 'outbound'), flow('B2', 'outbound'), flow('B3', 'Ach Return')]));
  // 勾选取消后又都要核对；所选的保留着。
  ok(await fund.saveConfig({ config: { skipCheck: { enabled: false, types: ['outbound', 'Ach Return'] }, customRules: [] } }));
  assert.deepEqual(need('outbound'), [3, ['Ach Return 1', 'outbound 2'], 0]);
});

test('跳过缺的买入方流水：没有待确认的行时，未处理清单与确认说明都写明缺的几笔到哪里看；人工填好的不再提', async (t) => {
  const context = setupFeatures(t);
  const { file, ok, make } = context;
  const { fund } = make();
  const near = bankRow({ biz: 'NEAR', type: 'FundTransfer-in', credit: 780, currency: 'HKD', recon: 'RI2', ...UBS });
  await prepareFund(context, fund, { bank: [OUT, bankRow({ biz: 'OUT2', type: 'FundTransfer-out', debit: 1000, recon: 'RO2' }), near], transfer: [...T1.transfer, ...fxTransfer('T2').transfer],
    repair: [...T1.repair, ...fxTransfer('T2', ['RO2', 'RI2']).repair] });
  ok(await fund.run({ skipMissingBuyers: true }));
  const page = (source) => fund.listRows({ ...source, section: 'unresolved' });
  assert.deepEqual([page({ source: 'run' }).total, page({ source: 'run' }).note], [1, '另有 2 笔调拨缺买入方流水，列在「未处理清单」导出文件的「缺买入方流水」页']);
  assert.equal(fund.listRows({ source: 'run', section: 'result' }).note, '');
  assert.equal(ok(await fund.exportFile({ targetPath: file('待确认.xlsx'), mode: 'pending' })).message, `已导出 3 行、缺买入方流水 2 笔：${file('待确认.xlsx')}`);
  ok(await fund.importAdjustments({ filePath: await writeAdjustments(file('调整.xlsx'), [{ biz: 'NEAR', type: 'Fundtransfer-in&FX', fx: 'FX-HSBC' }]) }));
  const confirmed = ok(await fund.confirm({ revision: fund.getState().run.revision }));
  assert.equal(confirmed.message, '已确认，批次 2026-12v1：改动 3 行；1 笔调拨缺买入方流水，列在「未处理清单」导出文件的「缺买入方流水」页');
  const batch = { source: 'batch', batchId: confirmed.batch.id };
  assert.deepEqual([page(batch).total, page(batch).note], [0, '另有 1 笔调拨缺买入方流水，列在「未处理清单」导出文件的「缺买入方流水」页']);
  const { mode } = fund.resolveExport({ ...batch, section: 'unresolved' });
  assert.equal(ok(await fund.exportFile({ targetPath: file('未处理.xlsx'), mode, ...batch })).message, `已导出 0 行、缺买入方流水 1 笔：${file('未处理.xlsx')}`);
  const sheets = await readSheets(file('未处理.xlsx'));
  assert.deepEqual([sheets.未处理清单.length, valuesOf(sheets.缺买入方流水).slice(1).map((row) => row[2])], [1, ['T1']]);
});

test('回导过的待确认表：没有存原始文件时批次下也列得出来；换掉共用的表、改共用的设置后，存下的原件一并删掉', async (t) => {
  const context = setupFeatures(t);
  const { file, load, ok, list, make } = context;
  const { fund, writeoff } = make();
  await prepareFund(context, fund, { bank: [OUT, IN], ...T1 });
  const adjust = async () => {
    ok(await fund.run());
    const filePath = await writeAdjustments(file('调整.xlsx'), [{ action: '保持原值', biz: 'OUT' }]);
    ok(await fund.importAdjustments({ filePath }));
    return `${sha(filePath)}.xlsx`;
  };
  for (const change of [() => load(fund, 'repair', T1.repair), () => load(writeoff, 'assignment', ASSIGNMENT_ROWS), () => writeoff.savePeriod({ period: '2026-11' }), () => fund.savePeriod({ period: '2026-12' })]) {
    const name = await adjust();
    assert.equal(list('fund', 'originals').includes(name), true);
    ok(await change());
    assert.deepEqual([fund.getState().run, list('fund', 'originals').includes(name)], [null, false], String(change));
  }
  ok(await fund.saveImportOptions({ keepOriginals: false }));
  await adjust();
  ok(await fund.confirm({ revision: fund.getState().run.revision }));
  assert.deepEqual(fund.listOriginals().files.filter((item) => item.kind === 'adjustment').map((item) => [item.stored, item.rowCount, item.batches]), [[false, 1, ['2026-12v1']]]);
});

test('配置：枚举模板没有的资金性质也能选；勾了却没选、规则不完整时不保存；存过的值不在枚举里仍列出来', async (t) => {
  const { make, world, ok, settings } = setupFeatures(t);
  const { fund } = make();
  const { config, options } = await fund.getConfig();
  assert.deepEqual(config, { skipCheck: { enabled: false, types: [] }, customRules: [] });
  for (const type of ['Inbound', 'Inbound&FX', 'Others', 'Test', 'FX-buy', 'HX-in']) assert.equal(options.fundTypes.includes(type), true, type);
  assert.equal(options.fundTypes.some((type) => /^fundtransfer/i.test(type)), false, '调拨类始终校验，不在选项里');
  assert.deepEqual([options.fields.length, options.conclusions], [46, [{ value: 'fx', label: '换汇' }, { value: 'no-fx', label: '不换汇' }]]);
  assert.equal((await fund.saveConfig({ config: { skipCheck: { enabled: true, types: [] }, customRules: [] } })).status, 'error');
  assert.equal((await fund.saveConfig({ config: { skipCheck: { enabled: false, types: [] }, customRules: [{ conditions: [], conclusion: 'fx' }] } })).status, 'error');
  ok(await fund.saveConfig({ config: { skipCheck: { enabled: true, types: ['HX-in'] }, customRules: [{ conditions: [{ field: 'Payment Detail', operator: '包含', value: 'SWAP' }], conclusion: 'fx' }] } }));
  world.fundTypes = ['Inbound'];
  const later = await fund.getConfig();
  assert.deepEqual([later.config.skipCheck.types, later.options.fundTypes.includes('HX-in')], [['HX-in'], true]);
  // 存过但读不出来：不改用默认值运行。
  settings.set('position_fund_config_v1', '{broken');
  assert.ok(fund.getState().configError);
});

test('同一时间只做一件事：销账在做时资金性质返回忙碌；导入可以取消，原有的表不变', async (t) => {
  const context = setupFeatures(t);
  const { load, ok, make } = context;
  const { fund, writeoff } = make();
  await prepareFund(context, fund, { bank: [OUT, IN], ...T1 });
  const importing = load(writeoff, 'statement', []);
  while (!fund.getState().busy) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([fund.getState().busy, (await fund.run()).status, (await load(fund, 'bank', [OUT])).status, (await fund.saveConfig({ config: {} })).status], ['import', 'busy', 'busy', 'busy']);
  await importing;
  const rows = inputOf(fund, 'bank').rowCount;
  const cancelled = load(fund, 'bank', Array.from({ length: 3000 }, (_, index) => bankRow({ biz: `N${index}`, type: 'Inbound', credit: 1 })));
  while (fund.getState().busy !== 'import') await new Promise((resolve) => setImmediate(resolve));
  writeoff.cancel();
  assert.equal((await cancelled).status, 'cancelled');
  assert.equal(inputOf(fund, 'bank').rowCount, rows);
  ok(await fund.run());
});

test('出错时原样保留：登记失败不留下新文件，结果仍可确认；不能导出到两个功能的数据目录里', async (t) => {
  const context = setupFeatures(t);
  const { file, ok, root, list, db, make } = context;
  const { fund } = make();
  await prepareFund(context, fund, { bank: [OUT, IN], ...T1 });
  ok(await fund.run());
  const files = list('fund', 'runs');
  db.exec("CREATE TRIGGER block_run BEFORE UPDATE ON position_fund_runs BEGIN SELECT RAISE(ABORT, '写不进去'); END; CREATE TRIGGER block_batch BEFORE INSERT ON position_fund_batches BEGIN SELECT RAISE(ABORT, '写不进去'); END;");
  assert.equal((await fund.importAdjustments({ filePath: await writeAdjustments(file('a.xlsx'), [{ action: '保持原值', biz: 'OUT' }]) })).status, 'error');
  assert.equal((await fund.confirm({ revision: fund.getState().run.revision })).status, 'error');
  assert.deepEqual([list('fund', 'runs'), list('fund', 'batches'), list('fund', 'staging'), fund.getState().run.adjustments, fund.listData().batches], [files, [], [], null, []]);
  db.exec('DROP TRIGGER block_run; DROP TRIGGER block_batch;');
  for (const feature of ['fund', 'writeoff']) assert.match((await fund.exportFile({ targetPath: path.join(root(feature), 'x.xlsx'), mode: 'pending' })).message, /不能保存到平盘对账的数据目录/);
  ok(await fund.confirm({ revision: fund.getState().run.revision }));
});

test('运行的提醒：没有映射、没有流水、映射冲突的渠道，以及规则与订单相反的行', async (t) => {
  const context = setupFeatures(t);
  const { ok, load, make } = context;
  const { fund } = make();
  await prepareFund(context, fund, { bank: [bankRow({ biz: 'INB', type: 'Inbound', credit: 5, recon: 'I2', 'Payment Detail': 'SWAP' })], inbound: [inboundRow({ recon: 'I2' })],
    mapping: [mappingRow({ bank: 'HSBC', region: 'SG', fx: 'FX-HSBC' }), mappingRow({ bank: 'JPM', region: 'US', fx: 'FX-HSBC' }), mappingRow({ bank: 'JPM', region: 'US', fx: 'FX-UBS' }), mappingRow({ bank: '', region: 'SG', fx: 'FX-UBS' })] });
  assert.match(inputOf(fund, 'mapping').warning, /有 1 行清结算渠道映射缺清结算渠道名或换汇渠道，已跳过；有 1 个清结算渠道映射到不止一个换汇渠道/);
  ok(await fund.saveConfig({ config: { skipCheck: { enabled: false, types: [] }, customRules: [{ conditions: [{ field: 'Payment Detail', operator: '等于', value: 'SWAP' }], conclusion: 'fx' }] } }));
  const { message } = ok(await fund.run());
  for (const part of [/换汇渠道 FX-SCB 没有清结算渠道映射/, /JPM-US 映射到不止一个换汇渠道/, /有 1 行已核对的流水，自定义规则的结论与订单相反（以订单为准），如 BizId INB/]) assert.match(message, part);
  // 分工表里没有这个渠道时，按“分工表里没有”算，流水不在我的范围内。
  ok(await load(fund, 'assignment', ASSIGNMENT_ROWS.slice(1)));
  ok(await fund.saveAssignment({ column: '现有分工', value: 'Alex' }));
  assert.equal(ok(await fund.run()).run.stats.total, 0);
});

test('银行对账单按模板文件的当前版本导入：列序不同、多出列都认；缺要用的列时说明', async (t) => {
  const context = setupFeatures(t);
  const { load, make, world, ok } = context;
  const { fund } = make();
  const headers = [...D.BANK_HEADERS].reverse();
  world.bankHeaders = [...headers, '新列'];
  assert.equal((await load(fund, 'bank', [[...OUT].reverse()], { headers })).status, 'rejected', '两种表头都对不上');
  ok(await load(fund, 'bank', [[...[...OUT].reverse(), 'x']], { headers: world.bankHeaders }));
  ok(await load(fund, 'mapping', mappingRows));
  assert.equal(inputOf(fund, 'bank').rowCount, 1);
  world.bankHeaders = D.BANK_HEADERS.filter((header) => header !== 'fxChannel');
  assert.match((await load(fund, 'bank', [OUT.filter((_, index) => index !== D.B.fxChannel)], { headers: world.bankHeaders })).errors[0].message, /没有「fxChannel」列/);
});
