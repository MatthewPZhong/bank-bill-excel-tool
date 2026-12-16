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
