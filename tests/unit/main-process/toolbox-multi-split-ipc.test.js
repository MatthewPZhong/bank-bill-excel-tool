'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const mainSource = fs
  .readFileSync(path.join(__dirname, '../../../src/main.js'), 'utf8')
  .replace(/\r\n?/g, '\n');
const mergeStart = mainSource.indexOf("trackedIpcHandle('toolbox:merge'");
const start = mainSource.indexOf("trackedIpcHandle('toolbox:split:export'");
const end = mainSource.indexOf('\n}\n\n// v2.0.0-beta.4', start);
const mergeSource = mainSource.slice(mergeStart, start);
const handlerSource = mainSource.slice(start, end);
const executeStart = handlerSource.indexOf('async execute(_event, prepared, taskContext)');
const prepareSource = handlerSource.slice(0, executeStart);
const executeSource = handlerSource.slice(executeStart);
const preserveHelperStart = mainSource.indexOf('function shouldPreserveToolboxTemporaryFiles(error)');
const preserveHelperEnd = mainSource.indexOf(
  '\n}\n\nconst EMPTY_TOOLBOX_WARNING_SUMMARY',
  preserveHelperStart
) + 2;
const preserveHelperSource = mainSource.slice(preserveHelperStart, preserveHelperEnd);
const shouldPreserveToolboxTemporaryFiles = Function(
  `${preserveHelperSource}\nreturn shouldPreserveToolboxTemporaryFiles;`
)();
const cleanupHelperStart = mainSource.indexOf('function cleanupToolboxTemporaryDirectory(directoryPath)');
const cleanupHelperEnd = mainSource.indexOf(
  '\n}\n\nconst EMPTY_TOOLBOX_WARNING_SUMMARY',
  cleanupHelperStart
) + 2;
const cleanupHelperSource = mainSource.slice(cleanupHelperStart, cleanupHelperEnd);
const buildCleanupToolboxTemporaryDirectory = (fsImpl, appendLog) => Function(
  'fs',
  'appendActivityLogEntry',
  `${cleanupHelperSource}\nreturn cleanupToolboxTemporaryDirectory;`
)(fsImpl, appendLog);

test.describe('toolbox:split:export 多文件 IPC 接线', () => {
  test('四类正式发布与启动恢复均 await FIFO worker，不在 Electron 主线程直调同步核心', () => {
    assert.equal(
      mainSource.match(/await publishToolboxArtifacts\(/g).length,
      4,
      '合并、多拆、大文件单拆、普通单拆都必须等待发布 worker 完成'
    );
    assert.ok(mainSource.includes('publishToolboxPublicationAsync'));
    assert.ok(mainSource.includes("publicationRecoveryCoordinator.forOwner('archive-publication').recover(options)"));
    assert.ok(mainSource.includes('recoverToolboxVccPublications: recoverToolboxPublicationsAtStartup'));
    const recoveryHelper = mainSource.slice(
      mainSource.indexOf('async function recoverToolboxPublicationsAtStartup()'),
      mainSource.indexOf('function registerToolboxHandlers()')
    );
    assert.match(
      recoveryHelper,
      /catch \(error\) \{[\s\S]*?appendActivityLogEntry\([\s\S]*?throw error;[\s\S]*?\}/
    );
    assert.ok(!mainSource.includes('prepareToolboxPublication,'));
    assert.ok(!mainSource.includes('publishPreparedToolboxPublication,'));
  });

  test('成功日志记录有界日期样例、样式预计/实际和发布前校验结果', () => {
    const helperStart = mainSource.indexOf('function buildToolboxAuditDetailLines(');
    const helperEnd = mainSource.indexOf('\n}\n\nfunction publishToolboxArtifacts', helperStart);
    const helperSource = mainSource.slice(helperStart, helperEnd);
    assert.ok(helperStart >= 0);
    assert.ok(helperSource.includes('warningSamples.slice(0, 20)'));
    assert.ok(helperSource.includes('styleStats.projectedFinalCounts'));
    assert.ok(helperSource.includes('styleStats.actualCounts'));
    assert.ok(helperSource.includes('临时产物校验：通过'));
    assert.equal(
      mainSource.match(/\.\.\.buildToolboxAuditDetailLines\(/g).length,
      5,
      '按行拆分、合并、普通单拆、大文件单拆、多文件拆分都应记录统一审计详情'
    );
    assert.equal(
      handlerSource.match(/输入有效行数：/g).length,
      4,
      '按行拆分、普通单拆、大文件单拆和多文件拆分都应记录输入有效行数'
    );
  });

  test('发布进入人工恢复时，失败返回会把 recoveryPaths 追加为用户可见路径', () => {
    const failureStart = mainSource.indexOf('function toolboxFailureResult(error)');
    const failureEnd = mainSource.indexOf('\n}\n\nconst EMPTY_TOOLBOX_WARNING_SUMMARY', failureStart);
    const failureSource = mainSource.slice(failureStart, failureEnd);
    assert.ok(failureSource.includes('Array.isArray(error.recoveryPaths)'));
    assert.ok(failureSource.includes('`恢复路径：${recoveryPath}`'));
    assert.ok(failureSource.includes('detailLines.push(line)'));
  });

  test('临时目录保留策略只接受显式 preserveTemporaryFiles=true', () => {
    assert.equal(shouldPreserveToolboxTemporaryFiles(null), false);
    assert.equal(shouldPreserveToolboxTemporaryFiles(new Error('ordinary failure')), false);
    assert.equal(shouldPreserveToolboxTemporaryFiles({ preserveTemporaryFiles: false }), false);
    assert.equal(shouldPreserveToolboxTemporaryFiles({ preserveTemporaryFiles: 'true' }), false);
    assert.equal(shouldPreserveToolboxTemporaryFiles({ preserveTemporaryFiles: true }), true);
  });

  test('正式发布后的临时目录清理失败只记录告警，不抛错覆盖成功结果', () => {
    const logs = [];
    const cleanup = buildCleanupToolboxTemporaryDirectory(
      {
        rmSync() {
          const error = new Error('busy');
          error.code = 'EBUSY';
          throw error;
        }
      },
      (entry) => logs.push(entry)
    );

    assert.doesNotThrow(() => {
      assert.equal(cleanup('/tmp/toolbox-committed'), false);
    });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].level, 'warning');
    assert.equal(logs[0].message, '工具箱临时目录清理失败');
    assert.ok(logs[0].details.some((line) => line.includes('EBUSY') || line.includes('busy')));
  });

  test('合并、多拆、大文件单拆和普通单拆统一保留人工恢复所需 generation 目录', () => {
    const multiStart = executeSource.indexOf("if (payload.mode === 'multiple')");
    const multiLargeStart = executeSource.indexOf(
      'if (await shouldUseLargeChannel(sourceFilePath))',
      multiStart
    );
    const largeStart = executeSource.indexOf(
      'if (await shouldUseLargeChannel(sourceFilePath))',
      multiLargeStart + 1
    );
    const normalStart = executeSource.indexOf(
      "const generationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbox-'))",
      largeStart
    );
    const multiSource = executeSource.slice(multiStart, largeStart);
    const largeSource = executeSource.slice(largeStart, normalStart);
    const normalSource = executeSource.slice(normalStart);

    for (const [label, source] of [
      ['合并', mergeSource],
      ['多文件拆分', multiSource],
      ['大文件单拆', largeSource],
      ['普通单拆', normalSource]
    ]) {
      assert.ok(source.includes('let preserveTempDir = false;'), `${label}应初始化保留状态`);
      assert.ok(
        source.includes(
          'preserveTempDir = shouldPreserveToolboxTemporaryFiles(error);'
        ),
        `${label}应消费跨 worker 的 preserveTemporaryFiles`
      );
      assert.ok(source.includes('if (!preserveTempDir)'), `${label}普通结束仍应清理临时目录`);
      assert.ok(
        source.includes('cleanupToolboxTemporaryDirectory('),
        `${label}临时清理失败不得覆盖正式发布结果`
      );
    }
  });

  test('单文件字段和值校验只约束单文件模式，且全部发生在 reserve 前 prepare', () => {
    assert.match(prepareSource, /payload\.mode !== 'multiple' && payload\.mode !== 'rows' && !field/);
    assert.match(prepareSource, /payload\.mode !== 'multiple' && payload\.mode !== 'rows' && \(!Array\.isArray\(values\)/);
    assert.ok(prepareSource.includes("showImportOpenDialog('toolbox-split-export-directory'"));
    assert.ok(!executeSource.includes('showSaveDialog'));
    assert.ok(!executeSource.includes("showImportOpenDialog('toolbox-split-export-directory'"));
  });

  test('只选择一次目录，冲突统一确认后才创建临时目录', () => {
    const multipleSource = handlerSource.slice(handlerSource.indexOf("} else if (payload.mode === 'multiple')"));
    const directoryIndex = multipleSource.indexOf("showImportOpenDialog('toolbox-split-export-directory'");
    const invalidTargetIndex = multipleSource.indexOf('const invalidTargets = targetPlans.filter');
    const conflictIndex = multipleSource.indexOf("buttons: ['返回', '覆盖全部']");
    const tempIndex = multipleSource.indexOf("fs.mkdtempSync(path.join(outputDirectory, '.toolbox-split-'))");
    assert.ok(directoryIndex >= 0);
    assert.ok(invalidTargetIndex > directoryIndex);
    assert.ok(conflictIndex > directoryIndex);
    assert.ok(tempIndex > conflictIndex && tempIndex > invalidTargetIndex);
    assert.equal(multipleSource.match(/showImportOpenDialog\('toolbox-split-export-directory'/g).length, 1);
  });

  // v3.2.22 B57：覆盖确认前冻结全部目标（含尚不存在的），按冻结快照列出冲突，确认后核对冻结计划；【返回】仍在临时目录前整批取消
  test('同名冲突确认前冻结 FilePlan，确认使用“返回 / 覆盖全部”，返回在临时目录前整批取消，确认后核对冻结计划', () => {
    const multipleSource = prepareSource.slice(prepareSource.indexOf("} else if (payload.mode === 'multiple')"));
    const freezeIndex = multipleSource.indexOf('frozenFilePlan = freezeSplitFilePlan(outputPaths)');
    const conflictListIndex = multipleSource.indexOf('frozenFilePlan.outputs[index].targetSnapshot.exists');
    const conflictIndex = multipleSource.indexOf("buttons: ['返回', '覆盖全部']");
    const responseGuardIndex = multipleSource.indexOf('overwriteChoice.response !== 1', conflictIndex);
    const cancelledIndex = multipleSource.indexOf("status: 'cancelled'", responseGuardIndex);
    const freshIndex = multipleSource.indexOf('assertFilePlanFresh(frozenFilePlan)', cancelledIndex);
    assert.ok(freezeIndex >= 0);
    assert.ok(conflictListIndex > freezeIndex);
    assert.ok(conflictIndex > conflictListIndex);
    assert.ok(responseGuardIndex > conflictIndex);
    assert.ok(cancelledIndex > responseGuardIndex);
    assert.ok(freshIndex > cancelledIndex);
    assert.ok(prepareSource.includes('prepared.filePlan = frozenFilePlan;'));
    assert.ok(!prepareSource.includes('fs.existsSync(plan.targetPath));'), '冲突不再按确认时的现场 existsSync 列出');
    assert.ok(!prepareSource.includes("buttons: ['取消', '覆盖全部']"));
  });

  test('大文件、普通文件和production-false Route DB能力均保持格式保真与单次可恢复发布', () => {
    // 大文件与普通文件两个分支都把生成交给隔离 worker，managed 分支夹在两者之间。
    const workerIndex = handlerSource.indexOf("op: 'exportMultiFilters'");
    const ordinaryIndex = handlerSource.indexOf("op: 'exportMultiFilters'", workerIndex + 1);
    const managedIndex = handlerSource.indexOf('generateValidateAndPublishMultiOutput({');
    const legacyPublishGuardIndex = handlerSource.indexOf('if (!publishResult)', ordinaryIndex);
    const publishIndex = handlerSource.indexOf('publishToolboxArtifacts(', legacyPublishGuardIndex);
    assert.ok(workerIndex >= 0);
    assert.ok(ordinaryIndex > workerIndex);
    assert.ok(managedIndex > workerIndex && managedIndex < ordinaryIndex);
    assert.ok(legacyPublishGuardIndex > ordinaryIndex);
    assert.ok(publishIndex > legacyPublishGuardIndex);
  });

  test('按字段值拆分与多文件拆分的生成不在 Electron 主线程执行：handler 只经 dispatchLargeSplit 派给 worker 并携带批次上下文', () => {
    // 反向锁：主线程直接调用生成函数会让大 csv 的读取与写出循环占住主线程、内存不受 worker 堆上限约束。
    assert.ok(!/exportToolbox(?:Multi)?Filters?\(\{/.test(handlerSource), 'handler 内不得直接调用导出函数');
    assert.ok(!/^\s*exportToolbox(?:Multi)?Filters?,$/m.test(mainSource), 'main.js 不再导入导出函数');
    const dispatches = [...handlerSource.matchAll(/dispatchLargeSplit\(\{([\s\S]*?)\}\)\.promise/g)].map((match) => match[1]);
    assert.deepEqual(
      dispatches.map((body) => body.match(/op: '([A-Za-z]+)'/)[1]),
      ['exportMultiFilters', 'exportMultiFilters', 'exportFilter', 'exportFilter'],
      '多文件拆分与按字段值拆分各有大文件、普通文件两处派发'
    );
    for (const body of dispatches) {
      // worker 入口对导出类作业要求批次上下文（freezeWorkerBatchContext required），漏传会在 worker 内失败。
      assert.ok(body.includes('batchContext: taskContext.batchContext'));
    }
  });

  test('按 outputId 关联产物并返回 warning 契约，finally 清理本批临时目录', () => {
    assert.ok(handlerSource.includes('const generationById = new Map()'));
    assert.ok(handlerSource.includes("status: 'success',\n            files,\n            warningSummary,"));
    assert.ok(handlerSource.includes(
      'preserveTempDir = shouldPreserveToolboxTemporaryFiles(error)'
    ));
    assert.ok(handlerSource.includes('if (!preserveTempDir)'));
    assert.match(
      handlerSource,
      /finally\s*\{[\s\S]*?cleanupToolboxTemporaryDirectory\(tempDir\)/
    );
  });
});
