'use strict';

// 平盘对账数据匹配·服务（三个功能的服务一起建，真实 xlsx、真实后台线程、内存主库；前两步的批次直接写出来登记）。渠道、单号、金额均为虚构。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { ADJUST_HEADERS, PENDING_SHEETS } = require('../../../src/backend/position-recon/data-matching/definitions');
const { RUN_MARK_PREFIX } = require('../../../src/backend/position-recon/definitions');
const { defaultConfig } = require('../../../src/backend/position-recon/data-matching/config');
const { CONFIG_KEY } = require('../../../src/main-process/position-recon/data-matching/service');
const { STAGES } = require('../../../src/main-process/position-recon/service');
const { readSheets, valuesOf, writeSheets } = require('../../helpers/position-fund-files');
const { BOTH, P, F, order, flow, gateway } = require('../../helpers/position-match-files');
const { FUND_STATS, setupMatching } = require('../../helpers/position-match-service');

const A = ['FX-A'];
const T1 = gateway('T1', ['USD', 100], ['HKD', 780]);
const T2 = gateway('T2', ['USD', 50], ['HKD', 390]);
// P1 两边都对上；P2 只有卖出；P3 没有；F9 没有对应的平盘单。
const ORDERS = [order({ biz: 'P1' }), order({ biz: 'P2', sell: ['USD', 50], buy: ['HKD', 390] }), order({ biz: 'P3', sell: ['USD', 7], buy: ['HKD', 54] })];
const FLOWS = [flow({ biz: 'F1', sell: ['USD', 100], link: T1 }), flow({ biz: 'F2', buy: ['HKD', 780], link: T1 }), flow({ biz: 'F3', sell: ['USD', 50], link: T2 }), flow({ biz: 'F9', sell: ['EUR', 3] })];
const runIdOf = async (filePath) => valuesOf((await readSheets(filePath))[PENDING_SHEETS.ADJUST])[0].find((text) => String(text).startsWith(RUN_MARK_PREFIX));

async function ready(t, { rows, orders = ORDERS, flows = FLOWS, channels = A } = {}) {
  const context = setupMatching(t);
  const services = context.make();
  await context.choose(services, rows);
  const first = context.addOrders({ orders }, { channels });
  const second = context.addFlows({ flows }, { channels });
  return { ...context, ...services, orderBatch: first, flowBatch: second };
}
// 导出待确认表，把调整写进去再回导。mark 不给的用这份表自己的运行标识。
async function adjust({ match, file }, rows, { mark, name = `调整-${rows.length}.xlsx` } = {}) {
  const exported = file(`待确认-${name}`);
  await match.exportFile({ targetPath: exported, mode: 'pending' });
  const filePath = await writeSheets(file(name), [[PENDING_SHEETS.ADJUST, [...ADJUST_HEADERS, mark === undefined ? await runIdOf(exported) : mark].filter(Boolean), rows]]);
  return match.importAdjustments({ filePath });
}
const confirmNow = (match, extra = {}) => match.confirm({ revision: match.getState().run.revision, ...extra });

test('从头到尾：分工 → 缺批次 → 运行 → 导出待确认表 → 回导调整 → 确认 → 导出四个文件 → 重启，前两步的批次删了也照样能看能导', async (t) => {
  const context = setupMatching(t);
  const { make, choose, addOrders, addFlows, file, ok, list, catalogs } = context;
  const services = make();
  const { match } = services;
  const empty = match.getState();
  assert.deepEqual([empty.stage, empty.basis, empty.inputs.map(({ kind, imported, shared }) => [kind, imported, shared]), empty.run, empty.latestBatch, empty.peerRuns], [STAGES.ASSIGNMENT, null, [['assignment', false, true]], null, null, []]);
  assert.match(empty.blocked, /还没有平盘渠道分工表，请到【配置\/数据管理】的「渠道分工」里导入/);
  assert.equal((await match.run()).status, 'blocked');
  assert.match(match.resolveExport().message, /还没有可导出的结果/);

  await choose(services);
  assert.match((await match.run()).message, /「平盘订单销账处理」没有可用的批次：须是账期 2026-12、换汇渠道与现在的分工完全相同的，请先到那边运行并确认/);
  addOrders({ orders: ORDERS }, { channels: A });
  assert.match(match.getState().blocked, /「平盘资金性质校验」没有可用的批次/);
  addFlows({ flows: FLOWS }, { channels: A, stats: { counts: { ...FUND_STATS.counts, pending: 2, missed: 3 }, outside: { ...FUND_STATS.outside, pending: 1 } } });
  const before = match.getState();
  assert.deepEqual([before.stage, before.blocked, before.basis.order.batchNo, before.basis.flow.batchNo, before.basis.flow.pending, before.basis.flow.missed], [STAGES.READY, '', '2026-12v1', '2026-12v1', 3, 3]);

  const ran = ok(await match.run());
  assert.match(ran.message, /^运行完成。平盘单 3 张：全部对上 1，只对上一边 1，没有对上 1；银行流水 4 行：命中 3，不平 1$/);
  assert.deepEqual([ran.run.stats.matched, ran.run.stats.basis, ran.run.stats.reasons.order], [{ full: 1, half: 1, none: 1 }, { order: '2026-12v1', flow: '2026-12v1' }, [{ label: '没有对应的', count: 3 }]]);
  assert.deepEqual([match.getState().stage, list('match', 'runs').length, list('match', 'staging')], [STAGES.PENDING, 1, []]);

  const pending = match.resolveExport();
  assert.deepEqual([pending.mode, /^平盘对账数据匹配待确认表_2026-12_\d{8}_\d{6}\.xlsx$/.test(pending.defaultFileName)], ['pending', true]);
  const saved = ok(await match.exportFile({ targetPath: file('待确认.xlsx'), mode: 'pending' }));
  assert.match(saved.message, /^已导出 3 行匹配明细、平盘单不平 3 条、银行流水不平 1 行：/);
  const adjusted = ok(await adjust({ match, file }, [P('P3', 'X1'), F('F9', 'X1')]));
  assert.match(adjusted.message, /^已读取 2 行调整：归组 2 行，取消匹配 0 行；1 组合计不等，差额留在不平表$/);
  assert.deepEqual(adjusted.run.stats.matched, { full: 1, half: 2, none: 0 });
  assert.deepEqual([adjusted.run.adjustments.grouped, adjusted.run.adjustFile.source, list('match', 'runs').length], [2, 'same', 1]);

  const done = ok(await confirmNow(match));
  assert.equal(done.message, '已确认，批次 2026-12v1');
  assert.deepEqual([match.getState().stage, match.getState().run, list('match', 'runs'), list('match', 'batches').length], [STAGES.CONFIRMED, null, [], 1]);
  const choice = match.resolveExport();
  assert.deepEqual([choice.status, choice.batchNo, choice.choices.map(({ section, label }) => `${section} ${label}`)], ['choose', '2026-12v1', ['gaps 平盘对账不平表', 'flows 平盘对账银行流水', 'matching 平盘对账单匹配表', 'repair 平盘订单修复表']]);

  // 重启；前两步的批次删掉，本步的批次照样能看能导。
  const again = make();
  assert.equal(again.match.getState().stage, STAGES.CONFIRMED);
  ok(await again.writeoff.deleteData({ target: 'batch', batchId: catalogs.writeoff.latestBatch().id }));
  ok(await again.fund.deleteData({ target: 'batch', batchId: catalogs.fund.latestBatch().id }));
  for (const { section, label } of choice.choices) {
    const request = { source: 'batch', batchId: choice.batchId, section };
    const target = ok(again.match.resolveExport(request));
    assert.equal(target.defaultFileName, `${label}_2026-12v1.xlsx`);
    ok(await again.match.exportFile({ targetPath: file(target.defaultFileName), mode: target.mode, ...request }));
  }
  const gaps = await readSheets(file('平盘对账不平表_2026-12v1.xlsx'));
  assert.deepEqual(Object.keys(gaps), [PENDING_SHEETS.ORDER_GAPS, PENDING_SHEETS.FLOW_GAPS, PENDING_SHEETS.CHANNELS, PENDING_SHEETS.LISTED]);
  const shown = again.match.listRows({ source: 'batch', batchId: choice.batchId, section: 'matching' });
  assert.deepEqual([shown.total, shown.rows.map((row) => row.at(-1)), shown.headers.at(-1)], [3, ['P1', 'P2', 'X1'], '匹配主对账ID']);
  // 依据的批次没有了：不能再说“已确认”，要导出就到数据管理里选。
  assert.equal(again.match.getState().stage, STAGES.READY);
  assert.match(again.match.resolveExport().message, /批次 2026-12v1 确认之后依据的批次、分工、账期或配置变过/);
});

test('依据哪个批次：渠道完全相同的最近一个；同账期另有更新、渠道不同的点名；数据文件丢了就停下，不改用更早的', async (t) => {
  const { match, addOrders, addFlows, catalogs, root, ok } = await ready(t, { rows: [['FX-A', 'Alex', BOTH], ['FX-B', 'Blake', BOTH]] });
  addOrders({ orders: [order({ biz: 'Q1' })] }, { channels: ['FX-A', 'FX-B'] });
  addOrders({ orders: ORDERS }, { channels: A, period: '2026-11' });
  let { basis } = match.getState();
  assert.deepEqual([basis.order.batchNo, basis.order.note, basis.flow.note], ['2026-12v1', '同账期另有更新的批次 2026-12v2，换汇渠道与现在的分工不同，没有用', '']);
  // 后面又确认了一个渠道相同的：用新的，原来的结果过期。
  ok(await match.run());
  addOrders({ orders: ORDERS.slice(0, 1) }, { channels: A });
  const state = match.getState();
  ({ basis } = state);
  assert.deepEqual([basis.order.batchNo, basis.order.note, state.stage, state.run, state.staleRun], ['2026-12v3', '', STAGES.READY, null, true]);
  for (const result of [await confirmNow({ getState: () => ({ run: { revision: 'x' } }), confirm: match.confirm }), await match.importAdjustments({ filePath: '不用读到' }), match.resolveExport()]) assert.match(result.message, /运行之后依据的批次、分工、账期或配置变过，或结果用到的以前批次已删除/);
  assert.equal(ok(await match.run()).run.stats.orderCount, 1);

  // 最新那个的数据文件丢了：点名停下，不悄悄退回 v1；删掉它以后才用 v1。
  const newest = catalogs.writeoff.latestBatch();
  fs.rmSync(path.join(root('writeoff'), newest.fileRelPath));
  const lost = '「平盘订单销账处理」批次 2026-12v3 的数据文件已丢失，请到那个功能重新运行、确认，再重新运行本功能';
  assert.equal(match.getState().blocked, lost);
  assert.deepEqual(await match.run(), { status: 'blocked', message: lost });
  catalogs.writeoff.deleteBatch(newest.id);
  assert.deepEqual([match.getState().blocked, match.getState().basis.order.batchNo], ['', '2026-12v1']);
  // 第②步的批次也一样。
  const flows = catalogs.fund.latestBatch();
  fs.renameSync(path.join(root('fund'), flows.fileRelPath), path.join(root('fund'), `${flows.fileRelPath}.moved`));
  assert.equal(match.getState().blocked, '「平盘资金性质校验」批次 2026-12v1 的数据文件已丢失，请到那个功能重新运行、确认，再重新运行本功能');
  fs.renameSync(path.join(root('fund'), `${flows.fileRelPath}.moved`), path.join(root('fund'), flows.fileRelPath));
  // 只有渠道不同的：说明是哪几个。
  catalogs.fund.deleteBatch(catalogs.fund.latestBatch().id);
  addFlows({ flows: FLOWS }, { channels: ['FX-A', 'FX-B'] });
  assert.match(match.getState().blocked, /「平盘资金性质校验」没有可用的批次：须是账期 2026-12、换汇渠道与现在的分工完全相同的（2026-12v2 的渠道不同）/);
});

test('不能运行的其他原因：分工表没有对账方式、所选渠道都不核对、第②步的批次是旧格式；配置存坏了也不拿默认值顶', async (t) => {
  const context = await ready(t);
  const { match, writeoff, loadAssignment, settings, ok, addFlows, list } = context;
  await loadAssignment(writeoff, [['FX-A', 'Alex']], { method: false });
  assert.match(match.getState().blocked, /平盘渠道分工表里没有「平盘对账方式」（表里缺这一列，或是软件升级前导入的），请到【配置\/数据管理】的「渠道分工」里重新导入/);
  // 在本步的「渠道分工」页里导入，与在前两步导入是一回事。
  await loadAssignment(match, [['FX-A', 'Alex', '汇总轧差核对']]);
  assert.match(match.getState().blocked, /所选渠道的平盘对账方式都不是逐笔核对，没有可以匹配的/);
  await loadAssignment(writeoff, [['FX-A', 'Alex', BOTH]]);
  assert.equal(match.getState().blocked, '');
  assert.equal(match.getState().inputs[0].fileName, writeoff.getState().inputs.find(({ kind }) => kind === 'assignment').fileName);

  settings.set(CONFIG_KEY, '{"general":{}}');
  assert.match(match.getState().configError, /./);
  assert.match((await match.run()).message, /平盘对账数据匹配配置无效，请到「配置\/数据管理」检查：/);
  const shown = match.getConfig();
  assert.deepEqual([shown.configError.length > 0, shown.config], [true, defaultConfig()]);
  ok(await match.saveConfig({ config: defaultConfig() }));
  assert.equal(match.getState().configError, null);

  // 第②步旧格式的批次：说得出是哪一步的、怎么办，不留下半份结果。
  const old = addFlows({ flows: FLOWS }, { channels: A });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(context.root('fund'), old.fileRelPath));
  db.exec("UPDATE meta SET value = 'fund-1' WHERE key = 'format'");
  db.close();
  const failed = await match.run();
  assert.equal(failed.status, 'error');
  assert.match(failed.message, /「平盘资金性质校验」批次 2026-12v2/);
  assert.deepEqual([list('match', 'runs'), list('match', 'staging')], [[], []]);
});

test('配置：保存后原来的结果作废；不合格的不保存；换分工、删掉用到的批次之后，原来的结果不能再用', async (t) => {
  const context = await ready(t, { rows: [['FX-A', 'Alex', BOTH], ['FX-B', 'Blake', BOTH]] });
  const { match, writeoff, ok, list, settings } = context;
  const { config, options, channels } = match.getConfig();
  assert.deepEqual([config, channels, options.fields.length, options.orderFields.length, options.sides.map(({ value }) => value).sort(), options.maxDays], [defaultConfig(), A, 46, 31, ['buy', 'sell'], 3660]);
  // 界面画表单用得到的每一项都要有（少一项配置页就打不开）；取值方式与销账那边一致。
  assert.deepEqual(Object.entries(options).filter(([, value]) => value === undefined || (Array.isArray(value) && !value.length)).map(([name]) => name), []);
  assert.deepEqual([options.separators, options.partialSeparator, options.defaultLimitDays], [writeoff.getConfig().options.separators, writeoff.getConfig().options.partialSeparator, 14]);
  ok(await match.run());
  const bad = await match.saveConfig({ config: { ...config, general: { ...config.general, nearDays: 9999 } } });
  assert.deepEqual([bad.status, settings.has(CONFIG_KEY), match.getState().stage], ['error', false, STAGES.PENDING]);
  const changed = ok(await match.saveConfig({ config: { ...config, general: { ...config.general, nearDays: 3 } } }));
  assert.deepEqual([changed.runDiscarded, list('match', 'runs'), match.getState().stage, match.getConfig().config.general.nearDays], [true, [], STAGES.READY, 3]);

  // 换分工：渠道变了，没有合适的批次；换回来又能用原来的结果。
  ok(await match.run());
  ok(await match.saveAssignment({ column: '现有分工', value: 'Blake' }));
  assert.deepEqual([match.getState().staleRun, match.getState().run, /没有可用的批次/.test(match.getState().blocked)], [true, null, true]);
  ok(await writeoff.saveAssignment({ column: '现有分工', value: 'Alex' }));
  assert.equal(match.getState().stage, STAGES.PENDING);

  // 第二次运行沿用了第一个批次；把它删掉，这次的结果就过期。
  ok(await confirmNow(match));
  ok(await match.run());
  const { run } = match.getState();
  assert.deepEqual([run.stats.priorBatches, run.stats.source.prior + run.stats.source.origin > 0], [['2026-12v1'], true]);
  const [batch] = match.listData().batches;
  assert.match(ok(await match.deleteData({ target: 'batch', batchId: batch.id })).message, /已删除批次 2026-12v1/);
  assert.deepEqual([match.getState().staleRun, match.getState().run], [true, null]);
  assert.match(match.resolveExport().message, /结果用到的以前批次已删除/);
  ok(await match.run());
  // 删过批次，序号也不重复用。
  assert.match(ok(await confirmNow(match)).message, /批次 2026-12v2/);

  // 已经确认的也一样：用到的批次删掉以后不再是「已确认」，主面板不能直接导出；数据管理里照样能导。
  ok(await match.run());
  const newest = ok(await confirmNow(match)).batch;
  assert.deepEqual([newest.batchNo, match.getState().stage, match.resolveExport().status], ['2026-12v3', STAGES.CONFIRMED, 'choose']);
  ok(await match.deleteData({ target: 'batch', batchId: match.listData().batches.find(({ batchNo }) => batchNo === '2026-12v2').id }));
  assert.deepEqual([match.getState().stage, match.listData().batches.map(({ batchNo }) => batchNo)], [STAGES.READY, ['2026-12v3']]);
  assert.match(match.resolveExport().message, /批次 2026-12v3 确认之后依据的批次、分工、账期或配置变过，或结果用到的以前批次已删除。要导出这个批次，请到【配置\/数据管理】/);
  ok(match.resolveExport({ source: 'batch', batchId: newest.id, section: 'gaps' }));
});

test('软件升级改了匹配口径：升级以前跑出来、还没有确认的结果不能再用，重新运行后可以；已确认的批次不受影响，也照样沿用', async (t) => {
  const context = await ready(t);
  const { match, ok, db } = context;
  const age = (table) => db.exec(`UPDATE ${table} SET stats_json = json_remove(stats_json, '$.ruleset')`); // v3.2.36 的统计里没有口径的版本
  ok(await match.run());
  age('position_match_runs');
  const state = match.getState();
  assert.deepEqual([state.stage, state.run, state.staleRun, match.listData().pending], [STAGES.READY, null, true, null]);
  for (const result of [await match.confirm({ revision: 'x' }), await match.importAdjustments({ filePath: '不用读到' }), match.resolveExport()]) {
    assert.deepEqual([result.status, /或软件升级改了匹配口径，之前的结果不能再用，请重新运行$/.test(result.message)], ['error', true], result.message);
  }
  ok(await match.run());
  ok(await adjust(context, []));
  ok(await confirmNow(match));
  age('position_match_batches');
  assert.deepEqual([match.getState().stage, match.resolveExport().status], [STAGES.CONFIRMED, 'choose']);
  const { run } = ok(await match.run());
  assert.deepEqual([run.stats.priorBatches, run.stats.source.prior], [['2026-12v1'], 3]);
});

test('确认：核对的须是界面上那一份；互不相干的几张单写成同一个主对账ID 时再问一次；分工表的原始文件存一份进批次', async (t) => {
  const shared = [order({ biz: 'S1', no: 'N1', 业务部门: '部门甲' }), order({ biz: 'S2', no: 'N2', sell: ['USD', 50], buy: ['HKD', 390], 业务部门: '部门甲' })];
  const flows = [flow({ biz: 'F1', sell: ['USD', 100], link: T1 }), flow({ biz: 'F2', sell: ['USD', 50], link: T2 })];
  const { match, writeoff, ok, list, root, loadAssignment, catalogs, file, settings } = await ready(t, { orders: shared, flows });
  const { config } = match.getConfig();
  ok(await match.saveConfig({ config: { ...config, general: { ...config.general, mainId: { source: 'order', field: '业务部门' } } } }));
  ok(await match.run());
  assert.match((await match.confirm({ revision: '别的一份' })).message, /运行结果在打开确认框之后已变化/);
  const asked = await confirmNow(match);
  assert.deepEqual([asked.status, asked.count, asked.names, list('match', 'batches')], ['shared-ids', 1, ['部门甲'], []]);
  const done = ok(await confirmNow(match, { force: true }));
  assert.equal(done.warning, '');

  // 分工表换掉以后，批次里那一份还能导出。
  const item = () => match.listOriginals().files.filter(({ batches }) => batches.length);
  assert.deepEqual(item().map(({ kind, stored, batches }) => [kind, stored, batches]), [['assignment', true, ['2026-12v1']]]);
  await loadAssignment(writeoff, [['FX-A', 'Alex', BOTH], ['FX-Z', 'Blake', BOTH]]);
  assert.equal(list('match', 'originals').length, 1);
  const [{ id }] = item();
  ok(match.resolveOriginal({ id }));
  ok(await match.exportOriginal({ id, targetPath: file('分工原件.xlsx') }));
  assert.equal(fs.existsSync(file('分工原件.xlsx')), true);

  // 存着的原件不见了：照常确认，写明以后不能从这个批次导出。
  ok(await match.run());
  const ref = catalogs.writeoff.listOriginalRefs().find(({ kind }) => kind === 'assignment');
  fs.rmSync(path.join(root('writeoff'), 'originals', `${ref.sha256}.xlsx`));
  assert.match(ok(await confirmNow(match, { force: true })).warning, /「平盘渠道分工表」的原始文件「.+」已丢失、读不出来或被改动过，没有存进这个批次，以后不能从这个批次导出/);
  assert.ok(settings.has(CONFIG_KEY));
});

test('回导调整：不合格的一条都不采用；重新回导替换上一次；空表恢复为自动结果；选错文件会提醒', async (t) => {
  const context = await ready(t);
  const { match, ok, file, list } = context;
  ok(await match.run());
  const first = match.getState().run.revision;
  const rejected = await adjust(context, [P('没有这张', 'X')]);
  assert.deepEqual([rejected.status, rejected.errorCount, match.getState().run.revision, match.getState().run.adjustments], ['rejected', 1, first, null]);
  assert.match(rejected.message, /调整内容有 1 处不合格，未采用；原先读入的调整保持不变/);

  const cancelled = ok(await adjust(context, [P('P1'), F('F1'), F('F2')], { name: '取消.xlsx' }));
  assert.match(cancelled.message, /^已读取 3 行调整：归组 0 行，取消匹配 3 行$/);
  assert.equal(cancelled.run.stats.matched.full, 0);
  assert.notEqual(match.getState().run.revision, first);
  const replaced = ok(await adjust(context, [P('P3', 'X1'), F('F9', 'X1')], { name: '再来.xlsx' }));
  assert.match(replaced.message, /^已读取 2 行调整（替换了此前读入的 3 行调整）：归组 2 行/);
  assert.deepEqual([replaced.run.adjustFile.replacedRows, replaced.run.stats.matched, list('match', 'runs').length, list('match', 'originals').length], [3, { full: 1, half: 2, none: 0 }, 1, 1]);
  const cleared = ok(await adjust(context, [], { name: '空表.xlsx' }));
  assert.match(cleared.message, /「调整匹配结果」里没有数据，已清空此前读入的 2 行调整，恢复为自动匹配的结果$/);
  assert.deepEqual(cleared.run.stats.matched, { full: 1, half: 1, none: 1 });
  assert.deepEqual([cleared.run.adjustments, cleared.run.adjustFile.fileName], [null, '空表.xlsx']);
  assert.match(ok(await adjust(context, [P('P1')], { mark: `${RUN_MARK_PREFIX}别的运行`, name: '别的.xlsx' })).message, /这份文件是另一次运行导出的，不是当前这份结果的，请核对是否选错了文件/);
  assert.match(ok(await adjust(context, [P('P1')], { mark: null, name: '没有标识.xlsx' })).message, /文件里没有运行标识，看不出是不是当前这份结果导出的/);
  assert.equal(fs.existsSync(file('没有标识.xlsx')), true);
});

test('结果自己核对不通过：不生成，点名是哪张单；日志记一条错误，写明哪一项、依据哪两个批次，不带单号与金额', async (t) => {
  const context = await ready(t);
  const { match, ok, root, catalogs, logs, list } = context;
  ok(await match.run());
  // 结果文件里少了一条不平的原因，相当于前面哪一步算错。回导时从头核对，核对得出来。
  const run = catalogs.match.getRun();
  const db = new DatabaseSync(path.join(root('match'), run.fileRelPath));
  db.exec("DELETE FROM order_gaps WHERE oseq = (SELECT seq FROM orders WHERE biz_id = 'P3') AND side = 'buy'");
  db.close();
  logs.length = 0;
  const failed = await adjust(context, [P('P1'), F('F1'), F('F2')]);
  assert.equal(failed.status, 'error');
  assert.match(failed.message, /^运行结果核对不通过：平盘单 P3 的一边既不算命中也不算不平。没有生成结果，请把这条提示和当天的日志发给开发人员$/);
  assert.deepEqual(logs.filter(({ level }) => level === 'error').map(({ message, details }) => [message, details]), [['平盘对账数据匹配：回导调整的结果核对不通过，没有生成',
    ['check=平盘单的命中与不平', 'period=2026-12', 'channels=1', 'order=2026-12v1', 'flow=2026-12v1']]]);
  assert.deepEqual([catalogs.match.getRun().fileRelPath, list('match', 'staging'), match.getState().run.adjustments], [run.fileRelPath, [], null], '原来的结果不变');
  // 别的错误照旧只给提示。
  logs.length = 0;
  assert.equal((await match.importAdjustments({ filePath: context.file('没有这个文件.xlsx') })).status, 'error');
  assert.deepEqual(logs, []);
});

test('分工表、待确认表的原始文件存不下来：提示到哪个功能里取消勾选（本功能的配置里没有那一页）', async (t) => {
  const context = await ready(t);
  const { match, ok, root, loadAssignment } = context;
  ok(await match.run());
  const blocked = async (feature, work) => {
    const dir = path.join(root(feature), 'originals');
    fs.renameSync(dir, `${dir}-moved`);
    fs.writeFileSync(dir, '');
    try { return await work(); } finally { fs.rmSync(dir); fs.renameSync(`${dir}-moved`, dir); }
  };
  const tip = /原始文件没能存下来（.+），这次导入没有生效，原有数据不变。请处理后重新导入，或先到「平盘订单销账处理」的「配置 → 导入文件」取消勾选「存储原始导入文件」（各功能共用）$/;
  const adjusted = await blocked('match', () => adjust(context, [P('P1')]));
  assert.equal(adjusted.status, 'error');
  assert.match(adjusted.message, tip);
  const imported = await blocked('writeoff', () => loadAssignment(match, [['FX-A', 'Alex', BOTH], ['FX-B', 'Alex', BOTH]]).catch((error) => error));
  assert.match(imported.message, /「平盘订单销账处理」的「配置 → 导入文件」取消勾选/);
});

test('数据管理翻页：每一栏的行数与导出一致，分几页读到的合起来就是全部；重复的平盘单也不多算', async (t) => {
  const twin = order({ biz: 'P1' });
  const { match, ok, file } = await ready(t, { orders: [...ORDERS, twin, ...Array.from({ length: 7 }, (_, index) => order({ biz: `M${index}`, sell: ['USD', 1000 + index], buy: ['HKD', 7800] }))],
    flows: [...FLOWS, ...Array.from({ length: 5 }, (_, index) => flow({ biz: `G${index}`, sell: ['USD', 1000 + index] }))] });
  ok(await match.run());
  const compare = async (source) => {
    for (const section of ['pairs', 'order-gaps', 'flow-gaps', 'flows', 'matching', 'repair']) {
      const all = ok(match.listRows({ ...source, section }));
      assert.equal(all.rows.length, all.total, section);
      const pages = [];
      for (let offset = 0; offset < all.total; offset += 3) pages.push(...ok(match.listRows({ ...source, section, offset, limit: 3 })).rows);
      assert.deepEqual(pages, all.rows, section);
      // 两栏不平导出的是同一份不平表，其余各栏导出的就是看到的那些行。
      const { mode } = ok(match.resolveExport({ ...source, section }));
      const exported = ok(await match.exportFile({ targetPath: file(`${section}.xlsx`), mode, ...source }));
      if (section.endsWith('-gaps')) {
        assert.deepEqual([mode, /【一键导出】导出的是整份平盘对账不平表/.test(all.note)], ['gaps', true]);
        assert.match(exported.message, new RegExp(`平盘单不平、银行流水不平 ${match.listRows({ ...source, section: 'flow-gaps' }).total} 行`));
      } else assert.deepEqual([mode, all.note, exported.rows], [section, '', all.total]);
    }
  };
  await compare({ source: 'run' });
  assert.equal(match.listRows({ source: 'run', section: 'pairs' }).total, 8);
  assert.deepEqual([match.listRows({ source: 'run', section: 'gaps' }).message, match.listRows({ source: 'batch', batchId: 9, section: 'pairs' }).message], ['栏目无效', '数据不存在或已变更，请刷新后重试']);
  const { batch } = ok(await confirmNow(match));
  await compare({ source: 'batch', batchId: batch.id });
  assert.equal(match.listRows({ source: 'run', section: 'pairs' }).status, 'error');
});

test('同一时间只做一件事；登记失败不留下文件；不能导出到数据目录；删除待确认的结果', async (t) => {
  const { match, writeoff, ok, list, root, catalogs, file, db } = await ready(t);
  // 主库写不进去：结果文件随暂存目录一起清掉，下次照常运行。
  db.exec("CREATE TRIGGER refuse BEFORE INSERT ON position_match_runs BEGIN SELECT RAISE(ABORT, '写不进去'); END");
  assert.match((await match.run()).message, /写不进去/);
  assert.deepEqual([match.getState().stage, list('match', 'runs'), list('match', 'staging')], [STAGES.READY, [], []]);
  db.exec('DROP TRIGGER refuse');
  const running = match.run();
  assert.deepEqual([writeoff.getState().busy, (await writeoff.run()).status, match.listRows({ source: 'run', section: 'pairs' }).status, (await match.importFile({})).status], ['run', 'busy', 'busy', 'busy']);
  ok(await running);
  assert.match((await match.importFile({ kind: 'bank', filePaths: ['x'] })).message, /导入类型无效/);
  assert.equal(match.resolveImport({ kind: 'bank' }).status, 'error');
  assert.match(match.resolveImport({ kind: 'adjustment' }).title, /选择填好「调整匹配结果」的待确认表/);
  for (const feature of ['match', 'fund', 'writeoff']) assert.match((await match.exportFile({ targetPath: path.join(root(feature), '导出.xlsx'), mode: 'pending' })).message, /不能保存到平盘对账的数据目录/);
  assert.match((await match.exportFile({ targetPath: file('x.xlsx'), mode: '没有这种', source: 'run' })).message, /导出类型无效/);
  assert.match(match.resolveExport({ section: '没有这种', source: 'run' }).message, /导出类型无效/);

  const [kept] = list('match', 'runs');
  const { revision } = match.getState().run;
  assert.equal((await match.deleteData({ target: 'run', revision: '别的' })).status, 'error');
  assert.deepEqual(list('match', 'runs'), [kept]);
  assert.match(ok(await match.deleteData({ target: 'run', revision })).message, /已删除 2026-12 待确认的运行结果/);
  assert.deepEqual([list('match', 'runs'), match.getState().stage, catalogs.match.getRun()], [[], STAGES.READY, null]);
});

test('确认做到一半时别的功能进不来：依据的批次删不掉，批次照常生成', async (t) => {
  const { match, writeoff, ok, list, orderBatch } = await ready(t);
  ok(await match.run());
  const confirming = confirmNow(match);
  assert.equal((await writeoff.deleteData({ target: 'batch', batchId: orderBatch.id })).status, 'busy');
  ok(await confirming);
  assert.equal(list('match', 'batches').length, 1);
});
