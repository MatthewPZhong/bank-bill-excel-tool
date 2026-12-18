'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');
const { createReviewFixture, CURRENCIES } = require('../../helpers/vcc-review-export');
const { prepareReviewManifest, readReviewManifest } = require('../../../src/backend/vcc-financial-op/review-export-plan');
const { assertReviewCurrent } = require('../../../src/backend/vcc-financial-op/review-export-contract');
const { writeReviewWorkbook } = require('../../../src/main-process/vcc-financial-op-review-writer');
const { validateReviewWorkbook } = require('../../../src/main-process/vcc-financial-op-review-validator');
const { encodeAdjustmentLineageName } = require('../../../src/backend/vcc-financial-op/adjustment-lineage');
const { getEffectiveRunResult, listAdjustmentOptions, addRunAdjustment } = require('../../../src/backend/vcc-financial-op/result-adjustments');

const optionsFor = (f, name, overrides = {}) => ({ ...f, appVersion: '3.2.30',
  manifestPath: path.join(f.dir, `${name}.json`), filePath: path.join(f.dir, `${name}.xlsx`), ...overrides });
async function exportReview(options) {
  const prepared = await prepareReviewManifest(options);
  const written = await writeReviewWorkbook(options);
  const checked = await validateReviewWorkbook(options);
  const book = new ExcelJS.Workbook(); await book.xlsx.readFile(options.filePath);
  return { prepared, written, checked, book };
}

test('有差异的月份只导出「待确认表」一张 Sheet，包含全部主体；业务库只读', async (t) => {
  const f = await createReviewFixture(t);
  const review = getEffectiveRunResult(f.db, f.run.id).review;
  assert.ok(review.subjects.every((subject) => subject.summaries.effectiveDifference.USD !== '0'), '夹具每个主体都有差异');
  const before = f.db.prepare('SELECT total_changes() n').get().n;
  const options = optionsFor(f, 'review');
  const { prepared, written, checked, book } = await exportReview(options);
  assert.equal(prepared.subjectCount, 2); assert.deepEqual(prepared.knownInputPaths, [f.filePath]);
  assert.deepEqual([written.sheetCount, checked.sheetCount], [1, 1]);
  assert.equal(checked.resultRevision, readReviewManifest(options.manifestPath).provenance.resultRevision);
  assert.equal(f.db.prepare('SELECT total_changes() n').get().n, before);
  assert.deepEqual(book.worksheets.map((sheet) => sheet.name), ['待确认表']);
  const [sheet] = book.worksheets;
  assert.deepEqual(sheet.getRow(2).values.slice(1), ['主体','大类','分类','AUD','CAD','CNY','EUR','GBP','HKD','JPY','SGD','USD','调整值','调整原因']);
  assert.deepEqual(['B7', 'B10', 'A12'].map((address) => sheet.getCell(address).value), ['期初财务OP', '差异', '乙']);
});

test('不读取存档原件：原件损坏、缺失或来源绑定丢失都不影响导出', async (t) => {
  for (const mode of ['corrupted', 'missing', 'unbound']) await t.test(mode, async (t) => {
    const f = await createReviewFixture(t, { subjects: ['甲'] });
    const blob = path.join(f.archiveRoot, 'blobs', f.files[0].sha256);
    if (mode === 'corrupted') fs.appendFileSync(blob, 'changed');
    else if (mode === 'missing') fs.unlinkSync(blob);
    else f.db.prepare("UPDATE vcc_fin_op_import_sources SET archive_artifact_id=NULL,bound_at=NULL,archive_state='pending'").run();
    const { book } = await exportReview(optionsFor(f, mode));
    assert.equal(book.worksheets.length, 1);
  });
});

test('结果版本、数据集版本或明细行数变化都拒绝导出；行数只有后台全量检查能发现', async (t) => {
  const f = await createReviewFixture(t);
  f.db.exec('BEGIN');
  f.db.prepare('UPDATE vcc_fin_op_runs SET result_revision=result_revision+1 WHERE id=?').run(f.run.id);
  assert.throws(() => assertReviewCurrent(f.db, f.request), { code: 'result-revision-changed' });
  f.db.exec('ROLLBACK; BEGIN');
  f.db.prepare("UPDATE vcc_fin_op_datasets SET revision=revision+1 WHERE target_month='2026-06'").run();
  assert.throws(() => assertReviewCurrent(f.db, f.request), { code: 'state-changed' });
  f.db.exec('ROLLBACK');
  // 两个主体各有一条费用，只删一条：数据集不为空，只有重新计算的输入指纹能发现。
  assert.equal(f.db.prepare("DELETE FROM vcc_fin_op_effective_rows WHERE id=(SELECT MIN(id) FROM vcc_fin_op_effective_rows WHERE source_type='fee_fx')").run().changes, 1);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM vcc_fin_op_effective_rows WHERE source_type='fee_fx'").get().n, 1);
  assert.equal(assertReviewCurrent(f.db, f.request).target_month, '2026-06');
  const options = optionsFor(f, 'stale');
  await assert.rejects(prepareReviewManifest(options), { code: 'state-changed' });
  assert.equal(fs.existsSync(options.manifestPath), false);
});

test('已保存的调整写入确认页，调整引用名称跨主体偏移正确', async (t) => {
  const f = await createReviewFixture(t);
  let revision = f.request.expectedResultRevision;
  const added = [];
  for (const subject of getEffectiveRunResult(f.db, f.run.id).review.subjects) {
    for (const currency of ['EUR', 'USD']) {
      const option = listAdjustmentOptions(f.db, f.run.id).options.find((o) => o.subject === subject.subject && o.sourceType === 'recharge_refund');
      // 原因写明主体与币种、金额各不相同：引用错行、错主体或错币种都能看出来。
      const entry = { name: encodeAdjustmentLineageName(option.rowKey, currency), amount: `${added.length + 1}.25`, currency, subject: subject.subject, reason: `复核 ${subject.subject} ${currency}` };
      addRunAdjustment({ db: f.db, runId: f.run.id, rowKey: option.rowKey, currency,
        adjustmentAmount: entry.amount, reason: entry.reason, expectedResultRevision: revision++ });
      added.push(entry);
    }
  }
  const { book } = await exportReview(optionsFor(f, 'adjusted', { request: { ...f.request, expectedResultRevision: revision } }));
  assert.equal(book.worksheets.length, 1);
  assert.equal(book.definedNames.model.length, 4);
  assert.match(book.worksheets[0].pageSetup.printArea, /^A1:N/);
  assert.ok(book.definedNames.model.filter((n) => !n.name.startsWith('_xlnm')).every((n) => n.ranges.every((r) => /待确认表.*\$M\$/.test(r))));
  const reasons = book.worksheets[0].getColumn(14).values.filter((value) => /^复核/.test(String(value)));
  assert.deepEqual(reasons.sort(), ['复核 乙 EUR', '复核 乙 USD', '复核 甲 EUR', '复核 甲 USD'].sort());
  const sheet = book.worksheets[0];
  for (const { name, amount, currency, subject, reason } of added) {
    const { ranges } = book.definedNames.model.find((item) => item.name === name);
    assert.equal(ranges.length, 1, name);
    const row = sheet.getRow(Number(/\$M\$(\d+)$/.exec(ranges[0])[1]));
    assert.equal(Number(row.getCell(13).value), Number(amount), `${name} 指向的调整金额`);
    assert.equal(row.getCell(14).value, reason, `${name} 指向的原因`);
    assert.equal(row.getCell(1).value, subject, `${name} 所在的主体`);
    assert.deepEqual(CURRENCIES.map((_item, index) => row.getCell(4 + index).value),
      CURRENCIES.map((item) => (item === currency ? Number(amount) : '-')), `${name} 的币种列`);
  }
});

test('写出后的文件被改动时校验不通过：金额、差异底色、额外 Sheet', async (t) => {
  const f = await createReviewFixture(t, { subjects: ['甲'] });
  const options = optionsFor(f, 'valid'); await exportReview(options);
  const bytes = fs.readFileSync(options.filePath);
  for (const mutation of ['amount', 'fill', 'undeclared', 'extra-sheet']) {
    const filePath = path.join(f.dir, `${mutation}.xlsx`);
    if (mutation === 'extra-sheet') {
      const book = new ExcelJS.Workbook(); await book.xlsx.load(bytes);
      book.addWorksheet('甲-USD-VCC通道明细'); await book.xlsx.writeFile(filePath);
    } else {
      const zip = await JSZip.loadAsync(bytes);
      if (mutation === 'undeclared') zip.file('xl/worksheets/undeclared.xml', '<worksheet/>');
      else {
        const xml = await zip.file('xl/worksheets/sheet1.xml').async('string');
        const altered = mutation === 'amount' ? xml.replace('<v>10.25</v>', '<v>10.26</v>') : xml.replace(/(<c r="D2"[^>]* s=")[0-9]+/, '$10');
        assert.notEqual(altered, xml, mutation); zip.file('xl/worksheets/sheet1.xml', altered);
      }
      fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    }
    await assert.rejects(validateReviewWorkbook({ ...options, filePath }), { code: 'vcc-review-validation-failed' }, mutation);
  }
});

const { DETAIL_HEADERS } = require('../../../src/backend/vcc-financial-op/review-difference-details');
const withDetails = (f, name, overrides = {}) => optionsFor(f, name, { request: { ...f.request, includeDifferenceDetails: true }, ...overrides });
const detailRows = (sheet) => {
  const rows = [];
  sheet.eachRow((row) => rows.push(DETAIL_HEADERS.map((_header, index) => row.getCell(index + 1).value)));
  return rows;
};
const column = (header) => DETAIL_HEADERS.indexOf(header);

test('勾选附带差异明细：确认页后接「差异明细」，列出有差异的主体×币种当月全部计入行，计入金额合计等于当月发生额', async (t) => {
  const f = await createReviewFixture(t);
  const options = withDetails(f, 'details');
  const { prepared, written, checked, book } = await exportReview(options);
  assert.deepEqual(book.worksheets.map((sheet) => sheet.name), ['待确认表', '差异明细']);
  assert.deepEqual([written.sheetCount, checked.sheetCount, written.detailRowCount, checked.detailRowCount, prepared.detailRowCount], [2, 2, 10, 10, 10]);
  const [header, ...rows] = detailRows(book.worksheets[1]);
  assert.deepEqual(header, [...DETAIL_HEADERS]);
  // 夹具每个主体：USD 充值 10.25、费用 -2、Pending 金额 -5；EUR 通道 3、Pending 流水 5。系统财务OP全为 0，USD 和 EUR 有差异。
  // 顺序：确认页主体顺序 → 币种列顺序 → 充值清退、费用及换汇、通道、Pending。
  assert.deepEqual(rows.map((row) => [row[0], row[1], row[2], row[column('计入本币种金额')]]), ['甲', '乙'].flatMap((subject) => [
    [subject, 'EUR', 'VCC通道明细', 3], [subject, 'EUR', 'VCC_移除归档Pending账单', 5],
    [subject, 'USD', 'VCC充值清退明细', 10.25], [subject, 'USD', 'VCC费用及换汇明细', -2], [subject, 'USD', 'VCC_移除归档Pending账单', -5]
  ]));
  const review = getEffectiveRunResult(f.db, f.run.id).review;
  for (const subject of review.subjects) {
    for (const currency of ['EUR', 'USD']) {
      const contributed = rows.filter((row) => row[0] === subject.subject && row[1] === currency)
        .reduce((sum, row) => sum + Number(row[column('计入本币种金额')]), 0);
      const movement = Number(subject.summaries.effectiveCalculatedBalance[currency]) - Number(subject.summaries.openingBalance[currency]);
      assert.equal(contributed, movement, `${subject.subject} ${currency} 明细合计等于当月计算减期初`);
    }
    assert.equal(rows.some((row) => row[0] === subject.subject && !['EUR', 'USD'].includes(row[1])), false, '无差异币种不列明细');
  }
  const recharge = rows.find((row) => row[2] === 'VCC充值清退明细' && row[0] === '甲');
  assert.deepEqual([recharge[column('业务键')], recharge[column('原表文件名')], recharge[column('Sheet')], typeof recharge[column('行号')]],
    ['0001-甲', '全部主体.xlsx', '充值', 'number']);
  const pending = rows.find((row) => row[2] === 'VCC_移除归档Pending账单' && row[0] === '甲' && row[1] === 'USD');
  assert.deepEqual([pending[column('Pending币种')], pending[column('Pending金额')], pending[column('流水币种')], pending[column('流水金额')], pending[column('是否错币')], pending[column('发生额')]],
    ['USD', -5, 'EUR', 5, '是', null]);
});

test('不勾选或没有差异时与 v3.2.31 相同，只有「待确认表」一张 Sheet', async (t) => {
  const f = await createReviewFixture(t, { subjects: ['甲'] });
  const plain = await exportReview(optionsFor(f, 'plain'));
  assert.deepEqual(plain.book.worksheets.map((sheet) => sheet.name), ['待确认表']);
  assert.equal(plain.prepared.detailRowCount, null);
  assert.equal(readReviewManifest(path.join(f.dir, 'plain.json')).detail, null);
});

test('差异明细超过单页行数时续「差异明细-2」；明细被篡改或数据变化时失败关闭', async (t) => {
  const f = await createReviewFixture(t);
  const options = withDetails(f, 'paged');
  await prepareReviewManifest(options);
  const manifest = readReviewManifest(options.manifestPath);
  manifest.detail.maxDataRowsPerSheet = 5;
  fs.writeFileSync(options.manifestPath, JSON.stringify(manifest));
  const written = await writeReviewWorkbook(options);
  const checked = await validateReviewWorkbook(options);
  assert.deepEqual([written.detailSheetCount, checked.sheetCount], [2, 3]);
  const book = new ExcelJS.Workbook(); await book.xlsx.readFile(options.filePath);
  assert.deepEqual(book.worksheets.map((sheet) => sheet.name), ['待确认表', '差异明细', '差异明细-2']);
  assert.deepEqual(book.worksheets.slice(1).map((sheet) => sheet.rowCount), [6, 6]);
  // 筛选覆盖每页表头和全部明细行。
  const pagedZip = await JSZip.loadAsync(fs.readFileSync(options.filePath));
  for (const entry of ['xl/worksheets/sheet2.xml', 'xl/worksheets/sheet3.xml']) {
    assert.match(await pagedZip.file(entry).async('string'), /<autoFilter ref="A1:T6"\/>/, entry);
  }

  const bytes = fs.readFileSync(options.filePath);
  for (const mutation of ['amount', 'drop-row', 'header-only-filter']) {
    const zip = await JSZip.loadAsync(bytes);
    const entry = 'xl/worksheets/sheet3.xml';
    const xml = await zip.file(entry).async('string');
    const altered = mutation === 'amount'
      ? xml.replace(/(<c r="J2"[^>]*><v>)([^<]+)/, (_m, head, value) => `${head}${Number(value) + 1}`)
      : mutation === 'header-only-filter' ? xml.replace('<autoFilter ref="A1:T6"/>', '<autoFilter ref="A1:T1"/>')
        : xml.replace(/<row r="6"[\s\S]*?<\/row>/, '');
    assert.notEqual(altered, xml, mutation);
    zip.file(entry, altered);
    const filePath = path.join(f.dir, `${mutation}.xlsx`);
    fs.writeFileSync(filePath, await zip.generateAsync({ type: 'nodebuffer' }));
    await assert.rejects(validateReviewWorkbook({ ...options, filePath }), { code: 'vcc-review-validation-failed' }, mutation);
  }

  // 准备之后明细行变了：写出时按行数核对拦下。
  f.db.prepare("UPDATE vcc_fin_op_effective_rows SET stat_currency='GBP' WHERE source_type='channel' AND subject='甲'").run();
  await assert.rejects(writeReviewWorkbook({ ...options, filePath: path.join(f.dir, 'changed.xlsx') }), { code: 'state-changed' });
});

test('旧数据存为 CNH 的明细计入 CNY 组，与 CNY 行按入库顺序归并；合计与确认页发生额对不上时拒绝', async (t) => {
  const f = await createReviewFixture(t);
  const { planDifferenceDetails, iterateDifferenceDetailCells } = require('../../../src/backend/vcc-financial-op/review-difference-details');
  // 两条通道明细都归到甲：先入库的存为旧 CNH，后入库的是 CNY。按币种分别取会把后入库的 CNY 排在前面。
  const [low, high] = f.db.prepare("SELECT id, idempotency_key FROM vcc_fin_op_effective_rows WHERE source_type='channel' ORDER BY id").all();
  f.db.prepare("UPDATE vcc_fin_op_effective_rows SET subject='甲', stat_currency='CNH' WHERE id=?").run(low.id);
  f.db.prepare("UPDATE vcc_fin_op_effective_rows SET subject='甲', stat_currency='CNY' WHERE id=?").run(high.id);
  f.db.prepare("UPDATE vcc_fin_op_effective_rows SET flow_currency='CNH' WHERE source_type='pending_archive_removal' AND subject='甲'").run();
  const projection = { currencies: CURRENCIES, blocks: [{ subject: '甲', balanced: CURRENCIES.map((currency) => currency !== 'CNY') }] };
  const effective = (amount) => ({ run: { targetMonth: '2026-06', runId: f.run.id },
    balances: [{ subject: '甲', currency: 'CNY', effectivePeriodAmount: amount }] });
  const detail = planDifferenceDetails(f.db, effective('11'), projection);
  assert.deepEqual(detail.groups, [{ subject: '甲', currency: 'CNY', rowCount: 3, expectedAmount: '11' }]);
  const rows = [...iterateDifferenceDetailCells(f.db, detail)];
  assert.deepEqual(rows.map((cells) => [cells[1].v, cells[2].v, cells[column('计入本币种金额')].v, cells[column('业务键')].v]), [
    ['CNY', 'VCC通道明细', '3', low.idempotency_key], ['CNY', 'VCC通道明细', '3', high.idempotency_key],
    ['CNY', 'VCC_移除归档Pending账单', '5', rows[2][column('业务键')].v]
  ]);
  // 明细合计 11 与确认页发生额 12 对不上：说明有计入的金额没列出来，不导出。
  assert.throws(() => [...iterateDifferenceDetailCells(f.db, planDifferenceDetails(f.db, effective('12'), projection))],
    { code: 'vcc-review-detail-mismatch' });
});

test('人工调整计入差异明细：每条调整一行带调整原因，组合计等于确认页生效发生额；只有调整的币种也列出', async (t) => {
  const f = await createReviewFixture(t, { subjects: ['甲'] });
  const options = listAdjustmentOptions(f.db, f.run.id).options;
  const recharge = options.find((o) => o.subject === '甲' && o.sourceType === 'recharge_refund');
  const channel = options.find((o) => o.subject === '甲' && o.sourceType === 'channel');
  let revision = f.request.expectedResultRevision;
  addRunAdjustment({ db: f.db, runId: f.run.id, rowKey: recharge.rowKey, currency: 'USD', adjustmentAmount: '1', reason: '复核 USD', expectedResultRevision: revision++ });
  // GBP 当月没有发生额，系统财务OP 为 0：调整后出现差异，明细里只有这一条调整。
  addRunAdjustment({ db: f.db, runId: f.run.id, rowKey: channel.rowKey, currency: 'GBP', adjustmentAmount: '1', reason: '复核 GBP', expectedResultRevision: revision++ });
  const { book } = await exportReview(withDetails(f, 'adjusted-details', { request: { ...f.request, expectedResultRevision: revision, includeDifferenceDetails: true } }));
  const [, ...rows] = detailRows(book.worksheets[1]);
  assert.deepEqual(rows.map((row) => [row[1], row[2], row[column('计入本币种金额')], row[column('调整原因')]]), [
    ['EUR', 'VCC通道明细', 3, null], ['EUR', 'VCC_移除归档Pending账单', 5, null],
    ['GBP', '人工调整：VCC通道明细', 1, '复核 GBP'],
    ['USD', 'VCC充值清退明细', 10.25, null], ['USD', 'VCC费用及换汇明细', -2, null], ['USD', 'VCC_移除归档Pending账单', -5, null],
    ['USD', '人工调整：VCC充值清退明细', 1, '复核 USD']
  ]);
  const gbp = rows.find((row) => row[1] === 'GBP');
  assert.deepEqual([gbp[column('MID')], gbp[column('通道名称')], gbp[column('原表文件名')], gbp[column('行号')]],
    [channel.categoryMajor || null, channel.categoryMinor || null, null, null]);
  const usd = rows.find((row) => row[2] === '人工调整：VCC充值清退明细');
  assert.deepEqual([usd[column('业务子类型')], usd[column('对手部门')]], [recharge.categoryMajor || null, recharge.categoryMinor || null]);
  const [subject] = getEffectiveRunResult(f.db, f.run.id).review.subjects;
  for (const currency of ['EUR', 'GBP', 'USD']) {
    const contributed = rows.filter((row) => row[1] === currency).reduce((sum, row) => sum + Number(row[column('计入本币种金额')]), 0);
    const movement = Number(subject.summaries.effectiveCalculatedBalance[currency]) - Number(subject.summaries.openingBalance[currency]);
    assert.equal(contributed, movement, `${currency} 明细合计等于当月计算减期初`);
  }
});

test('有差异组却没有明细行：发生额不为 0 时准备阶段拒绝；为 0 时只导出确认页，写出和校验仍逐组核对', async (t) => {
  const f = await createReviewFixture(t, { subjects: ['甲'] });
  const { planDifferenceDetails } = require('../../../src/backend/vcc-financial-op/review-difference-details');
  const projection = { currencies: CURRENCIES, blocks: [{ subject: '甲', balanced: CURRENCIES.map((currency) => currency !== 'GBP') }] };
  const effective = (amount) => ({ run: { targetMonth: '2026-06', runId: f.run.id },
    balances: [{ subject: '甲', currency: 'GBP', effectivePeriodAmount: amount }] });
  // GBP 当月没有明细：发生额为 8 说明明细不全。
  assert.throws(() => planDifferenceDetails(f.db, effective('8'), projection), { code: 'vcc-review-detail-mismatch' });
  assert.deepEqual(planDifferenceDetails(f.db, effective('0'), projection).groups,
    [{ subject: '甲', currency: 'GBP', rowCount: 0, expectedAmount: '0' }]);

  // 差异只来自期初或系统余额的组：不建明细页，但写出和校验照样核对该组仍没有行。
  const options = withDetails(f, 'empty-groups');
  await prepareReviewManifest(options);
  const manifest = readReviewManifest(options.manifestPath);
  manifest.detail = { ...manifest.detail, groups: [{ subject: '甲', currency: 'GBP', rowCount: 0, expectedAmount: '0' }], totalRows: 0 };
  fs.writeFileSync(options.manifestPath, JSON.stringify(manifest));
  const written = await writeReviewWorkbook(options);
  const checked = await validateReviewWorkbook(options);
  assert.deepEqual([written.sheetCount, written.differenceDetailsIncluded, written.detailRowCount, checked.sheetCount], [1, true, 0, 1]);
  f.db.prepare("UPDATE vcc_fin_op_effective_rows SET stat_currency='GBP' WHERE source_type='channel' AND subject='甲'").run();
  await assert.rejects(validateReviewWorkbook(options), { code: 'vcc-review-validation-failed' });
  await assert.rejects(writeReviewWorkbook({ ...options, filePath: path.join(f.dir, 'empty-groups-changed.xlsx') }), { code: 'state-changed' });
});

test('同币种 Pending 两侧相加超过 Excel 15 位有效数字时拒绝附带明细，不写成无法求和的文本', async (t) => {
  const f = await createReviewFixture(t, { subjects: ['甲'] });
  const { planDifferenceDetails, iterateDifferenceDetailCells } = require('../../../src/backend/vcc-financial-op/review-difference-details');
  f.db.prepare(`UPDATE vcc_fin_op_effective_rows SET flow_currency='USD', flow_amount='20000000000000', pending_amount='-0.01'
    WHERE source_type='pending_archive_removal' AND subject='甲'`).run();
  const projection = { currencies: CURRENCIES, blocks: [{ subject: '甲', balanced: CURRENCIES.map((currency) => currency !== 'USD') }] };
  const detail = planDifferenceDetails(f.db, { run: { targetMonth: '2026-06', runId: f.run.id },
    balances: [{ subject: '甲', currency: 'USD', effectivePeriodAmount: '20000000000008.24' }] }, projection);
  assert.throws(() => [...iterateDifferenceDetailCells(f.db, detail)], (error) => (
    error.code === 'vcc-review-detail-mismatch' && /19999999999999\.99/.test(error.message) && /15 位有效数字/.test(error.message)
  ));
});
