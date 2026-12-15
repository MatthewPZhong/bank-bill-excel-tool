'use strict';

// v3.2.22 B57 / B58：工具箱合表、按字段拆分（单值 / 多文件）的确认前冻结、父目录身份与发布前输入核对。
//   夹具见 tests/helpers/toolbox-main-handlers.js（执行 Main 原始 prepare / execute 与发布 wrapper，文件读写与发布器为真实实现）。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { assertFilePlanFresh } = require('../../../src/main-process/archive-center/file-plan');
const { prepareIpcTaskInvocation } = require('../../../src/main-process/archive-center/ipc-task-contract');
const { pathsAlias } = require('../../../src/main-process/toolbox-target-identity');
const {
  CASES, MULTI_PAYLOAD, caseOverrides, casePayload, duringFullPlanSampling, firstColumn, loadHandlers, setup: setupFixture,
  generators, simulateUnreliableParentIdentity
} = require('../../helpers/toolbox-main-handlers');

const setup = (t) => setupFixture((fn) => t.after(fn));
const { mergeToolboxFilesToXlsx, exportToolboxFilter, exportToolboxMultiFilters } = generators;

// ---------- B57：多文件拆分在覆盖确认前冻结全部目标 ----------

for (const change of ['created', 'replaced']) {
  test(`多文件拆分：覆盖确认期间目标被${change === 'created' ? '新建' : '替换'}时拒绝，不覆盖任何文件（B57）`, async (t) => {
    const env = setup(t);
    const existing = path.join(env.output, 'A.xlsx');
    const fresh = path.join(env.output, 'B.xlsx');
    fs.writeFileSync(existing, 'old-A');
    const { calls, run } = loadHandlers(env, {
      showMessageBox: () => {
        if (change === 'created') fs.writeFileSync(fresh, 'foreign-B');
        else {
          fs.writeFileSync(`${existing}.tmp`, 'foreign-A');
          fs.renameSync(`${existing}.tmp`, existing);
        }
        return { response: 1 };
      }
    });
    const { prepared, result } = await run('toolbox:split:export', { ...MULTI_PAYLOAD, sourceFilePath: env.source });
    assert.equal(prepared.proceed, false);
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'ARCHIVE_TARGET_CHANGED');
    assert.equal(calls.dialogs.length, 1);
    assert.equal(calls.dialogs[0].detail, 'A.xlsx', '冲突只列冻结时已存在的目标');
    assert.equal(calls.publication, 0);
    assert.equal(fs.readFileSync(existing, 'utf8'), change === 'created' ? 'old-A' : 'foreign-A');
    if (change === 'created') assert.equal(fs.readFileSync(fresh, 'utf8'), 'foreign-B');
    else assert.equal(fs.existsSync(fresh), false);
    assert.deepEqual(calls.clearedReadContexts, [], '目标变化时保留拆分读取会话，可直接重试');
  });
}

// 覆盖确认期间源文件被改写：报源文件已变化并清除拆分读取会话（预取值与字段缓存），不等到下次读取（Codex 第十二轮）
test('多文件拆分：覆盖确认期间源文件被改写时报源文件已变化，并清除拆分读取会话（B58-T3）', async (t) => {
  const env = setup(t);
  fs.writeFileSync(path.join(env.output, 'A.xlsx'), 'old-A');
  const { calls, run } = loadHandlers(env, {
    showMessageBox: () => {
      fs.writeFileSync(`${env.source}.tmp`, 'Name,Amount\nA,999\n');
      fs.renameSync(`${env.source}.tmp`, env.source);
      return { response: 1 };
    }
  });
  const { prepared, result } = await run('toolbox:split:export', { ...MULTI_PAYLOAD, sourceFilePath: env.source });
  assert.equal(prepared.proceed, false);
  assert.equal(result.code, 'TOOLBOX_SPLIT_READ_CONTEXT_STALE', JSON.stringify(result));
  assert.equal(calls.clearedReadContexts.length, 1);
  assert.equal(calls.clearedReadContexts[0].sourceFilePath, env.source);
  assert.equal(calls.publication, 0);
});

// 选择保存位置期间源文件被改写：冻结的计划已是改写后的版本，只有与读取时的快照比对才能发现；错误码须能让界面不再询问续接（v3.2.29）
for (const kind of ['single', 'multiple']) {
  test(`${kind}：选择保存位置期间源文件被改写时返回会话失效码，并清除拆分读取会话`, async (t) => {
    const env = setup(t);
    const rewriteThen = (choice) => async () => { fs.appendFileSync(env.source, 'C,3\n'); return choice; };
    const { calls, run } = loadHandlers(env, {
      showSaveDialog: rewriteThen({ canceled: false, filePath: path.join(env.output, 'result.xlsx') }),
      showImportOpenDialog: rewriteThen({ canceled: false, filePaths: [env.output] })
    });
    const { prepared } = await run(CASES[kind].channel, casePayload(env, kind), { prepareOnly: true });
    assert.equal(prepared.proceed, true);
    assertFilePlanFresh(prepared.filePlan);
    assert.throws(() => prepared.beforeStart({}, { inputFiles: prepared.filePlan.inputs }),
      { code: 'TOOLBOX_SPLIT_READ_CONTEXT_STALE', message: /读取后已变化/ });
    assert.equal(calls.clearedReadContexts.length, 1);
  });
}

test('多文件拆分：确认后沿用确认前冻结的同一 FilePlan，prepare 之后新建目标由生命周期核对拒绝（B57）', async (t) => {
  const env = setup(t);
  fs.writeFileSync(path.join(env.output, 'A.xlsx'), 'old-A');
  const { contracts, calls } = loadHandlers(env);
  const contract = contracts.get('toolbox:split:export');
  const raw = await contract.prepare({}, { ...MULTI_PAYLOAD, sourceFilePath: env.source });
  assert.equal(raw.proceed, true);
  const prepared = await prepareIpcTaskInvocation(contract, {}, [{ ...MULTI_PAYLOAD, sourceFilePath: env.source }]);
  assert.equal(calls.dialogs.length, 2);
  assert.deepEqual(prepared.filePlan.outputs.map((item) => item.targetSnapshot.exists), [true, false]);
  const sameAuthority = await prepareIpcTaskInvocation({ prepare: async () => raw, execute() {} }, {}, []);
  assert.equal(sameAuthority.filePlan, raw.filePlan, '契约层直接沿用已冻结的计划');
  fs.writeFileSync(path.join(env.output, 'B.xlsx'), 'foreign-B');
  assert.throws(() => assertFilePlanFresh(prepared.filePlan), { code: 'ARCHIVE_TARGET_CHANGED' });
});

// 没有覆盖确认时冻结刚核对过全部目标、其后没有等待：prepare 不再重复同步核对整份计划（执行前生命周期仍会核对）；
//   有覆盖确认时确认后核对一次（Codex 第七轮）
test('多文件拆分：只有弹出覆盖确认时才在确认后再核对整份计划（B57）', async (t) => {
  for (const conflict of [false, true]) {
    const env = setup(t);
    if (conflict) fs.writeFileSync(path.join(env.output, 'A.xlsx'), 'old-A');
    let freshnessChecks = 0;
    // 只计整份计划（含输入）的核对；冻结时先只核对目标的那一次不计
    const { contracts, calls } = loadHandlers(env, { assertFilePlanFresh: (plan) => {
      if (plan.inputs.length) freshnessChecks += 1;
      return assertFilePlanFresh(plan);
    } });
    const raw = await contracts.get('toolbox:split:export').prepare({}, { ...MULTI_PAYLOAD, sourceFilePath: env.source });
    assert.equal(raw.proceed, true);
    assert.deepEqual([calls.dialogs.length, freshnessChecks], conflict ? [1, 1] : [0, 0], conflict ? '有覆盖确认' : '无覆盖确认');
  }
});

test('合表与单值拆分：保存框返回即冻结 FilePlan（B57）', async (t) => {
  const env = setup(t);
  const { contracts } = loadHandlers(env, {
    showImportOpenDialog: async () => ({ canceled: false, filePaths: [env.source] })
  });
  const merge = await contracts.get('toolbox:merge').prepare({});
  const split = await contracts.get('toolbox:split:export').prepare({}, { sourceFilePath: env.source, splitReadToken: 't',
    field: 'Name', values: ['A'] });
  for (const prepared of [merge, split]) {
    assert.equal(prepared.proceed, true);
    assert.ok(Object.isFrozen(prepared.filePlan));
    assert.equal(prepared.filePlan.outputs[0].targetSnapshot.exists, false);
    assert.ok(prepared.filePlan.outputs[0].targetParentIdentity);
  }
});

// 先冻结目标、再访问输入：别名检查（pathsAlias）逐个访问输入期间，外部新建 / 替换目标即拒绝，不覆盖对方文件
for (const kind of Object.keys(CASES)) {
  for (const change of ['created', 'replaced']) {
    test(`${kind}：访问输入期间目标被${change === 'created' ? '新建' : '替换'}时拒绝，不覆盖对方文件（B57）`, async (t) => {
      const env = setup(t);
      const target = path.join(env.output, CASES[kind].targets[0]);
      if (change === 'replaced') fs.writeFileSync(target, 'confirmed-old');
      let touched = false;
      const { calls, run } = loadHandlers(env, caseOverrides(env, kind, {
        pathsAlias: (fsImpl, left, right) => {
          if (!touched) {
            touched = true;
            fs.writeFileSync(`${target}.tmp`, 'foreign');
            fs.renameSync(`${target}.tmp`, target);
          }
          return pathsAlias(fsImpl, left, right);
        }
      }));
      const { prepared, result } = await run(CASES[kind].channel, casePayload(env, kind));
      assert.equal(touched, true, '前置：别名检查访问了输入');
      assert.equal(prepared.proceed, false);
      assert.equal(result.code, 'ARCHIVE_TARGET_CHANGED', JSON.stringify(result));
      assert.equal(calls.publication, 0);
      assert.equal(fs.readFileSync(target, 'utf8'), 'foreign');
    });
  }
}

// ---------- B58-T4：父目录身份统一由包装层从冻结 FilePlan 传给发布器 ----------

for (const kind of Object.keys(CASES)) {
  test(`${kind}：发布前目标父目录被同路径替换时发布器拒绝，不写入新目录、不结算（B58-T4）`, async (t) => {
    const env = setup(t);
    const moved = path.join(env.root, 'out-moved');
    const { calls, run } = loadHandlers(env, caseOverrides(env, kind, {
      beforePublish: async () => {
        fs.renameSync(env.output, moved);
        fs.mkdirSync(env.output);
        fs.writeFileSync(path.join(env.output, 'new-owner.txt'), 'keep-new-owner');
      }
    }));
    const { prepared, result } = await run(CASES[kind].channel, casePayload(env, kind));
    // 前提：冻结时拿到可靠的目录身份；拿不到时按 D3 只核对路径（由下方受控用例验证），不在此断言拒绝
    if (!prepared.filePlan.outputs.every((output) => output.targetParentIdentity.identityReliable)) {
      t.skip('临时卷给不出可靠的目录身份，按 D3 退回路径核对');
      return;
    }
    assert.equal(calls.publication, 1);
    calls.publicationOptions.targets.forEach((target, index) => {
      assert.deepEqual(target.expectedTargetParentIdentity, prepared.filePlan.outputs[index].targetParentIdentity);
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.code, 'TOOLBOX_PUBLICATION_TARGET_PARENT_CHANGED', JSON.stringify(result));
    assert.equal(calls.settle, 0);
    assert.deepEqual(fs.readdirSync(env.output), ['new-owner.txt']);
    for (const name of CASES[kind].targets) assert.equal(fs.existsSync(path.join(moved, name)), false);
  });

  test(`${kind}：目标与父目录未变时照常发布并结算`, async (t) => {
    const env = setup(t);
    const { calls, run } = loadHandlers(env, caseOverrides(env, kind));
    const { result } = await run(CASES[kind].channel, casePayload(env, kind));
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.equal(calls.settle, 1);
    const expected = { merge: [['Name', 'A', 'B']], single: [['Name', 'A']], multiple: [['Name', 'A'], ['Name', 'B']] }[kind];
    for (const [index, name] of CASES[kind].targets.entries()) {
      assert.deepEqual(await firstColumn(path.join(env.output, name)), expected[index]);
    }
  });
}

// 父目录身份的可靠性按首次冻结为准（D2、D3）：首次采样不可靠、访问输入后恢复可靠时，目录与目标都未变即照常导出；
//   一直不可靠时同路径替换的目录只核对路径，按 v3.2.3 兼容约定照常发布（不因文件系统能力未知误伤）
for (const kind of Object.keys(CASES)) {
  test(`${kind}：父目录身份首次采样不可靠、之后恢复时照常导出（B57）`, async (t) => {
    const env = setup(t);
    const simulated = simulateUnreliableParentIdentity(env.output, 1);
    t.after(simulated.restore);
    const { calls, run } = loadHandlers(env, caseOverrides(env, kind));
    const { prepared, result } = await run(CASES[kind].channel, casePayload(env, kind));
    assert.equal(simulated.state.count, 1, '前置：首次采样被模拟为不可靠');
    assert.equal(prepared.proceed, true, JSON.stringify(prepared.result));
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.equal(calls.settle, 1);
  });

  // 多文件拆分的暂存目录就在目标目录里，替换目录即移走暂存产物、发布按产物缺失失败，不适用此场景
  if (kind !== 'multiple') test(`${kind}：父目录身份一直不可靠时同路径替换的目录只核对路径、照常发布（D3）`, async (t) => {
    const env = setup(t);
    const simulated = simulateUnreliableParentIdentity(env.output);
    t.after(simulated.restore);
    const moved = path.join(env.root, 'out-moved');
    const { calls, run } = loadHandlers(env, caseOverrides(env, kind, {
      beforePublish: async () => {
        fs.renameSync(env.output, moved);
        fs.mkdirSync(env.output);
      }
    }));
    const { prepared, result } = await run(CASES[kind].channel, casePayload(env, kind));
    assert.ok(prepared.filePlan.outputs.every((output) => output.targetParentIdentity.identityReliable === false), '前置：冻结的身份不可靠');
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.equal(calls.settle, 1);
    // 发布回执（.toolbox-publish-*.journal.json）由结算后确认清理，这里只看正式输出
    assert.deepEqual(fs.readdirSync(env.output).filter((name) => !name.startsWith('.toolbox-publish-')).sort(), [...CASES[kind].targets].sort());
  });

  test(`${kind}：访问输入期间目标被建成文件夹时报目标变化（B57）`, async (t) => {
    const env = setup(t);
    const target = path.join(env.output, CASES[kind].targets[0]);
    let touched = false;
    const { calls, run } = loadHandlers(env, caseOverrides(env, kind, {
      pathsAlias: (fsImpl, left, right) => {
        if (!touched) {
          touched = true;
          fs.mkdirSync(target);
        }
        return pathsAlias(fsImpl, left, right);
      }
    }));
    const { prepared, result } = await run(CASES[kind].channel, casePayload(env, kind));
    assert.equal(touched, true, '前置：别名检查访问了输入');
    assert.equal(prepared.proceed, false);
    assert.equal(result.code, 'ARCHIVE_TARGET_CHANGED', JSON.stringify(result));
    assert.equal(calls.publication, 0);
    assert.equal(fs.statSync(target).isDirectory(), true);
  });
}

// 完整计划沿用先冻结的输出证据、不重新采样：返回的计划携带用户确认时的目标版本（Codex 第三轮 P1、P3，第四轮 P2 ×2、P3，
//   第五轮 P2、P3）。「确认时的证据」取本次首次冻结（只冻结目标的那次规范化）的真实结果，不另行探测
const sameEvidence = (left, right) => JSON.stringify(left.map((output) => [output.targetSnapshot, output.targetParentIdentity]))
  === JSON.stringify(right.map((output) => [output.targetSnapshot, output.targetParentIdentity]));
for (const kind of Object.keys(CASES)) {
  test(`${kind}：完整计划采样时目标目录被临时换成有同名文件的另一处、随后换回：计划仍是确认时的目标版本，之后再换过去时核对拒绝（B57）`, async (t) => {
    const env = setup(t);
    const other = path.join(env.root, 'out-other');
    const parked = path.join(env.root, 'out-parked');
    fs.mkdirSync(other);
    for (const name of CASES[kind].targets) fs.writeFileSync(path.join(other, name), 'unconfirmed');
    const sampling = duringFullPlanSampling(() => {
      fs.renameSync(env.output, parked);
      fs.renameSync(other, env.output);
      return () => {
        fs.renameSync(env.output, other);
        fs.renameSync(parked, env.output);
      };
    });
    const { run } = loadHandlers(env, caseOverrides(env, kind, { normalizeFilePlanV1: sampling.normalizeFilePlanV1 }));
    const { prepared } = await run(CASES[kind].channel, casePayload(env, kind), { prepareOnly: true });
    assert.equal(sampling.state.calls, 1, '前置：完整计划采样期间目录被换过');
    assert.equal(prepared.proceed, true, JSON.stringify(prepared.result));
    const frozen = sampling.state.frozenTargets;
    assert.ok(frozen && frozen.outputs.every((output) => output.targetSnapshot.exists === false), '前置：首次冻结时目标不存在');
    assert.ok(sameEvidence(prepared.filePlan.outputs, frozen.outputs), '计划携带首次冻结的目标证据');
    fs.renameSync(env.output, parked);
    fs.renameSync(other, env.output);
    assert.throws(() => assertFilePlanFresh(prepared.filePlan), { code: /^ARCHIVE_TARGET_(PARENT_)?CHANGED$/ });
    for (const name of CASES[kind].targets) assert.equal(fs.readFileSync(path.join(env.output, name), 'utf8'), 'unconfirmed');
  });

  test(`${kind}：只有完整计划采样时父目录身份暂时不可靠：计划仍带先冻结的可靠身份，照常导出（B57）`, async (t) => {
    const env = setup(t);
    let simulated = null;
    const sampling = duringFullPlanSampling(() => {
      simulated = simulateUnreliableParentIdentity(env.output);
      return () => simulated.restore();
    });
    t.after(() => simulated && simulated.restore());
    const { calls, run } = loadHandlers(env, caseOverrides(env, kind, { normalizeFilePlanV1: sampling.normalizeFilePlanV1 }));
    const { prepared, result } = await run(CASES[kind].channel, casePayload(env, kind));
    const frozen = sampling.state.frozenTargets;
    if (!frozen || !frozen.outputs.every((output) => output.targetParentIdentity.identityReliable)) {
      t.skip('前提不满足：本次首次冻结给不出可靠的目录身份');
      return;
    }
    assert.equal(sampling.state.calls, 1, '前置：完整计划采样期间身份被模拟为不可靠');
    assert.ok(sameEvidence(prepared.filePlan.outputs, frozen.outputs), '沿用首次冻结的可靠身份');
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.equal(calls.settle, 1);
  });

  // 发布器在独立 Worker 里复核父目录，主线程的 stat 替身到不了那里：这里核对交给发布器的期望身份是首次冻结的不可靠身份
  //   （发布器据此只核对路径），发布器按不可靠身份只核对路径的行为由「父目录身份一直不可靠时同路径替换的目录」用例覆盖
  test(`${kind}：父目录身份首次不可靠、完整计划采样时可靠：计划与交给发布器的期望身份都按首次冻结（只核对路径），照常导出（B57）`, async (t) => {
    const env = setup(t);
    let first = null;
    const freezing = duringFullPlanSampling(() => {
      first = simulateUnreliableParentIdentity(env.output);
      return () => first.restore();
    }, { targetsOnly: true });
    t.after(() => first && first.restore());
    const { calls, run } = loadHandlers(env, caseOverrides(env, kind, { normalizeFilePlanV1: freezing.normalizeFilePlanV1 }));
    const { prepared, result } = await run(CASES[kind].channel, casePayload(env, kind));
    const frozen = freezing.state.frozenTargets;
    assert.ok(freezing.state.calls === 1 && first.state.count > 0, '前置：首次冻结时身份被模拟为不可靠');
    assert.ok(frozen.outputs.every((output) => output.targetParentIdentity.identityReliable === false), '前置：首次冻结的身份不可靠');
    assert.ok(sameEvidence(prepared.filePlan.outputs, frozen.outputs), '计划沿用首次冻结的不可靠身份');
    const expected = calls.publicationOptions.targets.map((target) => target.expectedTargetParentIdentity);
    assert.ok(expected.length > 0 && expected.every((identity) => identity && identity.identityReliable === false),
      '交给发布器的期望身份不可靠（发布时只核对路径）');
    assert.equal(result.status, 'success', JSON.stringify(result));
    assert.equal(calls.settle, 1);
  });

  test(`${kind}：输出在子目录、完整计划规范化时上级目录被移走又移回：报目标变化（中文提示），不透传系统错误（B57）`, async (t) => {
    const base = setup(t);
    const env = { ...base, output: path.join(base.output, 'monthly') };
    fs.mkdirSync(env.output);
    const parked = path.join(base.root, 'out-parked');
    const sampling = duringFullPlanSampling(() => {
      fs.renameSync(base.output, parked);
      return () => fs.renameSync(parked, base.output);
    });
    const { calls, run } = loadHandlers(env, caseOverrides(env, kind, { normalizeFilePlanV1: sampling.normalizeFilePlanV1 }));
    const { prepared, result } = await run(CASES[kind].channel, casePayload(env, kind));
    assert.equal(sampling.state.calls, 1);
    assert.equal(prepared.proceed, false);
    assert.equal(result.code, 'ARCHIVE_TARGET_CHANGED', JSON.stringify(result));
    assert.match(result.message, /输出目标在任务确认后已变化/);
    assert.equal(calls.publication, 0);
  });

  test(`${kind}：完整计划规范化时目标目录被移走、之后又移回：报目标变化（中文提示），不透传系统错误（B57）`, async (t) => {
    const env = setup(t);
    const parked = path.join(env.root, 'out-parked');
    const sampling = duringFullPlanSampling(() => {
      fs.renameSync(env.output, parked);
      return () => fs.renameSync(parked, env.output);
    });
    const { calls, run } = loadHandlers(env, caseOverrides(env, kind, { normalizeFilePlanV1: sampling.normalizeFilePlanV1 }));
    const { prepared, result } = await run(CASES[kind].channel, casePayload(env, kind));
    assert.equal(sampling.state.calls, 1);
    assert.equal(prepared.proceed, false);
    assert.equal(result.code, 'ARCHIVE_TARGET_CHANGED', JSON.stringify(result));
    assert.match(result.message, /输出目标在任务确认后已变化/);
    assert.equal(calls.publication, 0);
  });

  test(`${kind}：别名检查访问路径时目标目录被移走：报目标变化（中文提示），不返回原始系统错误（B57）`, async (t) => {
    const env = setup(t);
    let moved = false;
    const { calls, run } = loadHandlers(env, caseOverrides(env, kind, {
      pathsAlias: (fsImpl, left, right) => {
        if (!moved) {
          moved = true;
          fs.renameSync(env.output, path.join(env.root, 'out-moved'));
        }
        return pathsAlias(fsImpl, left, right);
      }
    }));
    const { prepared, result } = await run(CASES[kind].channel, casePayload(env, kind));
    assert.equal(moved, true, '前置：别名检查期间移走了目标目录');
    assert.equal(prepared.proceed, false);
    assert.equal(result.code, 'ARCHIVE_TARGET_CHANGED', JSON.stringify(result));
    assert.match(result.message, /输出目标在任务确认后已变化/);
    assert.equal(calls.publication, 0);
  });
}

// ---------- B58-T3：生成前后源文件被替换时不形成正式输出 ----------

for (const kind of Object.keys(CASES)) {
  for (const stage of ['before-generation', 'after-generation']) {
    test(`${kind}：${stage === 'before-generation' ? '生成前' : '生成后、发布前'}源文件被替换时不发布（B58-T3）`, async (t) => {
      const env = setup(t);
      const replaceSource = () => {
        fs.writeFileSync(`${env.source}.tmp`, 'Name,Amount\nA,999\nB,2\n');
        fs.renameSync(`${env.source}.tmp`, env.source);
      };
      const wrap = (generate) => async (...args) => {
        if (stage === 'before-generation') replaceSource();
        const generated = await generate(...args);
        if (stage === 'after-generation') replaceSource();
        return generated;
      };
      const { calls, contracts, execute } = loadHandlers(env, caseOverrides(env, kind, {
        toolboxMergeFilesToXlsx: wrap(mergeToolboxFilesToXlsx),
        exportToolboxFilter: wrap(exportToolboxFilter),
        exportToolboxMultiFilters: wrap(exportToolboxMultiFilters)
      }));
      const contract = contracts.get(CASES[kind].channel);
      const prepared = await prepareIpcTaskInvocation(contract, {}, casePayload(env, kind) ? [casePayload(env, kind)] : []);
      assert.equal(prepared.proceed, true);
      // 生命周期在 execute 前已核对过冻结计划；之后的替换只能由读取 / 发布边界发现
      assertFilePlanFresh(prepared.filePlan);
      const result = await execute(contract, prepared);
      assert.equal(result.status, 'failed');
      assert.equal(result.code, kind === 'merge' ? 'ARCHIVE_INPUT_CHANGED' : 'TOOLBOX_SPLIT_READ_CONTEXT_STALE', JSON.stringify(result));
      assert.equal(calls.publication, 0);
      assert.equal(calls.settle, 0);
      assert.deepEqual(fs.readdirSync(env.output).filter((name) => !name.startsWith('.')), []);
      // 拆分：源文件已变化时清除本次拆分读取会话（Codex 第十三轮）
      assert.equal(calls.clearedReadContexts.length, kind === 'merge' ? 0 : 1);
    });
  }
}

// 单值拆分零命中：生成器读到的是被替换、不再含所选值的源文件时报源文件已变化，不报「无匹配行」（Codex 第九轮）
for (const channel of ['small', 'large']) {
  test(`single（${channel === 'large' ? '大文件通道' : '普通'}）：生成期间源文件被替换为不含所选值的版本：报源文件已变化，不报无匹配行（B58-T3）`, async (t) => {
    const env = setup(t);
    const replaceSource = () => {
      fs.writeFileSync(`${env.source}.tmp`, 'Name,Amount\nC,1\n');
      fs.renameSync(`${env.source}.tmp`, env.source);
    };
    const { calls, contracts, execute } = loadHandlers(env, caseOverrides(env, 'single', channel === 'large' ? {
      shouldUseLargeChannel: async () => true,
      dispatchLargeSplit: () => {
        replaceSource();
        return { promise: Promise.resolve({ matchedCount: 0, inputDataRowCount: 1 }) };
      }
    } : {
      exportToolboxFilter: async (...args) => {
        replaceSource();
        return exportToolboxFilter(...args);
      }
    }));
    const contract = contracts.get(CASES.single.channel);
    const prepared = await prepareIpcTaskInvocation(contract, {}, [casePayload(env, 'single')]);
    assert.equal(prepared.proceed, true);
    const result = await execute(contract, prepared);
    assert.equal(result.code, 'TOOLBOX_SPLIT_READ_CONTEXT_STALE', JSON.stringify(result));
    assert.doesNotMatch(String(result.message), /无匹配行/);
    assert.equal(calls.publication, 0);
  });
}

// 不区分大小写的卷：输入在 out/ 下、输出目录选成 OUT/（同一目录）；完整计划规范化期间该目录被移走又移回，系统错误记的是
//   out：仍报目标变化（中文提示），不透传英文系统错误（Codex 第六轮）
test('merge：输出目录与输入所在目录大小写不同（同一目录）、规范化期间被移走又移回：报目标变化（B57）', async (t) => {
  const base = setup(t);
  const upper = path.join(base.root, 'OUT');
  if (!fs.existsSync(upper)) {
    t.skip('前提不满足：临时卷区分大小写');
    return;
  }
  const source = path.join(base.output, 'source.csv');
  fs.copyFileSync(base.source, source);
  const env = { ...base, source, output: upper };
  const parked = path.join(base.root, 'out-parked');
  const sampling = duringFullPlanSampling(() => {
    fs.renameSync(base.output, parked);
    return () => fs.renameSync(parked, base.output);
  });
  const { calls, run } = loadHandlers(env, caseOverrides(env, 'merge', { normalizeFilePlanV1: sampling.normalizeFilePlanV1 }));
  const { prepared, result } = await run(CASES.merge.channel, casePayload(env, 'merge'));
  assert.equal(sampling.state.calls, 1);
  assert.equal(prepared.proceed, false);
  assert.equal(result.code, 'ARCHIVE_TARGET_CHANGED', JSON.stringify(result));
  assert.match(result.message, /输出目标在任务确认后已变化/);
  assert.equal(calls.publication, 0);
});

// 输入经指向输出目录的目录链接读取（源文件本身是普通文件）；完整计划规范化期间输出目录被移走又移回，系统错误记的是链接路径：
//   按解析后的真实路径归为目标变化（中文提示），不透传英文系统错误（Codex 第八轮）
test('merge：输入经指向输出目录的目录链接读取、规范化期间输出目录被移走又移回：报目标变化（B57）', async (t) => {
  const base = setup(t);
  const alias = path.join(base.root, 'input-alias');
  try {
    fs.symlinkSync(base.output, alias, 'dir');
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') {
      t.skip('前提不满足：无建链权限');
      return;
    }
    throw error;
  }
  fs.copyFileSync(base.source, path.join(base.output, 'source.csv'));
  const env = { ...base, source: path.join(alias, 'source.csv') };
  const parked = path.join(base.root, 'out-parked');
  const sampling = duringFullPlanSampling(() => {
    fs.renameSync(base.output, parked);
    return () => fs.renameSync(parked, base.output);
  });
  const { calls, run } = loadHandlers(env, caseOverrides(env, 'merge', { normalizeFilePlanV1: sampling.normalizeFilePlanV1 }));
  const { prepared, result } = await run(CASES.merge.channel, casePayload(env, 'merge'));
  assert.equal(sampling.state.calls, 1);
  assert.equal(prepared.proceed, false);
  assert.equal(result.code, 'ARCHIVE_TARGET_CHANGED', JSON.stringify(result));
  assert.match(result.message, /输出目标在任务确认后已变化/);
  assert.equal(calls.publication, 0);
});

// 同上，但 native 真实路径与冻结时的写法不同：Windows 上 fs.realpathSync 保留 8.3 短名（如 RUNNER~1），native 版展开成长名。
//   用桩把 native 结果换成同一目录的另一种写法，模拟该差异；仍须认出输出目录、报目标变化（v3.2.22 Windows CI）
test('merge：经目录链接读取、输出目录被移走又移回，native 真实路径写法与冻结时不同（Windows 短名）：仍报目标变化（B57）', async (t) => {
  const base = setup(t);
  const alias = path.join(base.root, 'input-alias');
  try {
    fs.symlinkSync(base.output, alias, 'dir');
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') {
      t.skip('前提不满足：无建链权限');
      return;
    }
    throw error;
  }
  const nativeRealpath = fs.realpathSync.native;
  const longFormRoot = path.join(path.dirname(base.root), `LONGFORM-${path.basename(base.root)}`);
  fs.realpathSync.native = function longFormRealpath(value, ...rest) {
    const resolved = nativeRealpath.call(fs, value, ...rest);
    return resolved.startsWith(base.root + path.sep) ? longFormRoot + resolved.slice(base.root.length) : resolved;
  };
  t.after(() => { fs.realpathSync.native = nativeRealpath; });
  fs.copyFileSync(base.source, path.join(base.output, 'source.csv'));
  const env = { ...base, source: path.join(alias, 'source.csv') };
  const parked = path.join(base.root, 'out-parked');
  const sampling = duringFullPlanSampling(() => {
    fs.renameSync(base.output, parked);
    return () => fs.renameSync(parked, base.output);
  });
  const { calls, run } = loadHandlers(env, caseOverrides(env, 'merge', { normalizeFilePlanV1: sampling.normalizeFilePlanV1 }));
  const { prepared, result } = await run(CASES.merge.channel, casePayload(env, 'merge'));
  assert.equal(sampling.state.calls, 1);
  assert.equal(prepared.proceed, false);
  assert.equal(result.code, 'ARCHIVE_TARGET_CHANGED', JSON.stringify(result));
  assert.match(result.message, /输出目标在任务确认后已变化/);
  assert.equal(calls.publication, 0);
});

// 合表选两份源文件、只在生成后替换第二份：发布前核对覆盖全部输入（Codex 第六轮）
test('merge：两份源文件只有第二份在生成后、发布前被替换时不发布（B58-T3）', async (t) => {
  const env = setup(t);
  const second = path.join(env.root, 'source-2.csv');
  fs.writeFileSync(second, 'Name,Amount\nC,3\n');
  const { calls, contracts, execute } = loadHandlers(env, caseOverrides(env, 'merge', {
    showImportOpenDialog: async (scopeName) => ({ canceled: false, filePaths: scopeName === 'toolbox' ? [env.source, second] : [env.output] }),
    toolboxMergeFilesToXlsx: async (...args) => {
      const generated = await mergeToolboxFilesToXlsx(...args);
      fs.writeFileSync(`${second}.tmp`, 'Name,Amount\nC,999\n');
      fs.renameSync(`${second}.tmp`, second);
      return generated;
    }
  }));
  const contract = contracts.get(CASES.merge.channel);
  const prepared = await prepareIpcTaskInvocation(contract, {}, []);
  assert.equal(prepared.proceed, true);
  assert.equal(prepared.filePlan.inputs.length, 2, '前置：计划含两份输入');
  const result = await execute(contract, prepared);
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'ARCHIVE_INPUT_CHANGED', JSON.stringify(result));
  assert.equal(calls.publication, 0);
  assert.equal(calls.settle, 0);
  assert.deepEqual(fs.readdirSync(env.output).filter((name) => !name.startsWith('.')), []);
});

test('normalizeFilePlanV1 reuseFrozenOutputsOf：沿用本进程冻结的同一组输出证据，来源不明或输出不一致时拒绝', (t) => {
  const env = setup(t);
  const { normalizeFilePlanV1 } = require('../../../src/main-process/archive-center/file-plan');
  const output = { filePath: path.join(env.output, 'result.xlsx'), role: 'output', sourceOperation: 'toolbox:merge:output' };
  const input = { filePath: env.source, role: 'input', sourceOperation: 'toolbox:merge:input' };
  const frozen = normalizeFilePlanV1({ version: 1, allocation: 'eager', inputs: [], outputs: [output] });
  fs.writeFileSync(output.filePath, 'created-after-freeze');
  const plan = normalizeFilePlanV1({ version: 1, allocation: 'eager', inputs: [input], outputs: [output] }, { reuseFrozenOutputsOf: frozen });
  assert.equal(plan.outputs, frozen.outputs, '不重新采样');
  assert.throws(() => assertFilePlanFresh(plan), { code: 'ARCHIVE_TARGET_CHANGED' });
  for (const [label, outputs, source] of [
    ['来源不是冻结计划', [output], { ...frozen }],
    ['输出数量不同', [output, { ...output, filePath: path.join(env.output, 'other.xlsx') }], frozen],
    ['路径不同', [{ ...output, filePath: path.join(env.output, 'other.xlsx') }], frozen],
    ['来源操作不同', [{ ...output, sourceOperation: 'toolbox:split:output' }], frozen]
  ]) {
    assert.throws(() => normalizeFilePlanV1({ version: 1, allocation: 'eager', inputs: [input], outputs }, { reuseFrozenOutputsOf: source }),
      { code: 'ARCHIVE_FILE_PLAN_INVALID' }, label);
  }
});

test('normalizeFilePlanV1 reuseFrozenOutputsOf：只适用于 eager 计划，deferred / none 拒绝（Codex 第九轮）', (t) => {
  const env = setup(t);
  const { normalizeFilePlanV1 } = require('../../../src/main-process/archive-center/file-plan');
  const frozen = normalizeFilePlanV1({ version: 1, allocation: 'eager', inputs: [],
    outputs: [{ filePath: path.join(env.output, 'a.xlsx'), role: 'output', sourceOperation: 'toolbox:merge' }] });
  for (const allocation of ['deferred', 'none']) {
    for (const reuseFrozenOutputsOf of [{}, frozen]) {
      assert.throws(() => normalizeFilePlanV1({ version: 1, allocation, inputs: [], outputs: [] }, { reuseFrozenOutputsOf }),
        { code: 'ARCHIVE_FILE_PLAN_INVALID' }, allocation);
    }
  }
});

test('normalizeFilePlanV1 reuseFrozenOutputsOf：按冻结输出逐项核对声明，空槽与冲突的显式文件名、artifactKey 拒绝', (t) => {
  const env = setup(t);
  const { normalizeFilePlanV1 } = require('../../../src/main-process/archive-center/file-plan');
  const output = { filePath: path.join(env.output, 'result.xlsx'), role: 'output', sourceOperation: 'toolbox:merge:output' };
  const input = { filePath: env.source, role: 'input', sourceOperation: 'toolbox:merge:input' };
  const frozen = normalizeFilePlanV1({ version: 1, allocation: 'eager', inputs: [], outputs: [output] });
  const reuse = (outputs) => normalizeFilePlanV1({ version: 1, allocation: 'eager', inputs: [input], outputs }, { reuseFrozenOutputsOf: frozen });
  assert.equal(reuse([{ ...output, artifactKey: frozen.outputs[0].artifactKey, originalName: 'result.xlsx' }]).outputs, frozen.outputs,
    '与冻结值一致的显式声明照常沿用');
  for (const [label, outputs] of [
    ['空槽', new Array(1)],
    ['artifactKey 与冻结值冲突', [{ ...output, artifactKey: 'output-other' }]],
    ['文件名与冻结值冲突', [{ ...output, originalName: 'other.xlsx' }]],
    ['数组项', [[output]]]
  ]) {
    assert.throws(() => reuse(outputs), { code: 'ARCHIVE_FILE_PLAN_INVALID' }, label);
  }
});

test('normalizeFilePlanV1 reuseFrozenOutputsOf：省略文件名时沿用冻结值；冻结项带预先生成的产物证据时不沿用（Codex 第六轮）', (t) => {
  const env = setup(t);
  const { normalizeFilePlanV1 } = require('../../../src/main-process/archive-center/file-plan');
  const input = { filePath: env.source, role: 'input', sourceOperation: 'toolbox:merge:input' };
  const named = { filePath: path.join(env.output, 'result.xlsx'), originalName: '月报.xlsx', role: 'output', sourceOperation: 'toolbox:merge:output' };
  const frozenNamed = normalizeFilePlanV1({ version: 1, allocation: 'eager', inputs: [], outputs: [named] });
  const { originalName: _omitted, ...withoutName } = named;
  const reused = normalizeFilePlanV1({ version: 1, allocation: 'eager', inputs: [input], outputs: [withoutName] },
    { reuseFrozenOutputsOf: frozenNamed });
  assert.equal(reused.outputs[0].originalName, '月报.xlsx', '省略文件名时沿用冻结值');

  // v3.2.26 平盘后端清空：产出这类证据的平盘导入暂存与证据构造函数已删除，文件计划仍识别升级前的
  //   平盘异常报告证据（共享分支随重做清理）。这里按同一形状就地构造证据，守护“带证据的冻结项不沿用”。
  const crypto = require('node:crypto');
  const reportPath = path.join(env.userDataDir, 'run-data/position-reconciliation/import-staging/report-job/anomaly-report/平盘来源异常数据_report-job.xlsx');
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, 'synthetic pre-generated report');
  const report = { filePath: reportPath, role: 'output', sourceOperation: 'position-reconciliation:source:prepare-import' };
  const reportSnapshot = normalizeFilePlanV1({ version: 1, allocation: 'eager', inputs: [], outputs: [report] })
    .outputs[0].targetSnapshot.snapshot;
  const frozenReport = normalizeFilePlanV1({ version: 1, allocation: 'eager', inputs: [], outputs: [{ ...report,
    preGeneratedOutput: { version: 1, kind: 'position-anomaly-report', producerArtifactKey: 'source-import-anomaly-report',
      sourceSnapshot: reportSnapshot,
      expectedSha256: crypto.createHash('sha256').update(fs.readFileSync(reportPath)).digest('hex'),
      expectedSizeBytes: fs.statSync(reportPath).size } }] });
  assert.ok(frozenReport.outputs[0].preGeneratedOutput, '前置：冻结项带预先生成的产物证据');
  assert.throws(() => normalizeFilePlanV1({ version: 1, allocation: 'eager', inputs: [input], outputs: [report] },
    { reuseFrozenOutputsOf: frozenReport }), { code: 'ARCHIVE_FILE_PLAN_INVALID' });
});

test('assertFilePlanInputsFreshAsync：异步核对输入，口径与同步核对一致', async (t) => {
  const env = setup(t);
  const { normalizeFilePlanV1, assertFilePlanInputsFreshAsync } = require('../../../src/main-process/archive-center/file-plan');
  const plan = normalizeFilePlanV1({ version: 1, allocation: 'eager',
    inputs: [{ filePath: env.source, role: 'input', sourceOperation: 'toolbox:merge:input' }], outputs: [] });
  await assertFilePlanInputsFreshAsync(plan);
  let syncCalls = 0;
  const lstatSync = fs.lstatSync;
  fs.lstatSync = (...args) => { syncCalls += 1; return lstatSync(...args); };
  try {
    await assertFilePlanInputsFreshAsync(plan);
  } finally {
    fs.lstatSync = lstatSync;
  }
  assert.equal(syncCalls, 0, '不在主进程同步访问文件系统');
  fs.writeFileSync(`${env.source}.new`, 'replaced');
  fs.renameSync(`${env.source}.new`, env.source);
  await assert.rejects(assertFilePlanInputsFreshAsync(plan), { code: 'ARCHIVE_INPUT_CHANGED' });
  assert.throws(() => assertFilePlanFresh(plan), { code: 'ARCHIVE_INPUT_CHANGED' });
  fs.rmSync(env.source);
  await assert.rejects(assertFilePlanInputsFreshAsync(plan), { code: 'ARCHIVE_INPUT_CHANGED' });
});

// macOS 卷不区分组合 / 分解字符：输出目录用 NFD 拼写、输入目录用 NFC 拼写（同一目录）；完整计划规范化期间被移走又移回：
//   仍报目标变化（中文提示），与工具箱既有的路径别名规则一致（Codex 第七轮）
test('merge：输出目录与输入所在目录只差 Unicode 组合形式（同一目录）、规范化期间被移走又移回：报目标变化（B57）', async (t) => {
  const base = setup(t);
  const composed = path.join(base.root, 'crédit');
  const decomposed = path.join(base.root, 'crédit');
  fs.mkdirSync(composed);
  if (!fs.existsSync(decomposed) || process.platform !== 'darwin') {
    t.skip('前提不满足：临时卷区分 Unicode 组合形式');
    return;
  }
  const source = path.join(composed, 'source.csv');
  fs.copyFileSync(base.source, source);
  const env = { ...base, source, output: decomposed };
  const parked = path.join(base.root, 'credit-parked');
  const sampling = duringFullPlanSampling(() => {
    fs.renameSync(composed, parked);
    return () => fs.renameSync(parked, composed);
  });
  const { calls, run } = loadHandlers(env, caseOverrides(env, 'merge', { normalizeFilePlanV1: sampling.normalizeFilePlanV1 }));
  const { prepared, result } = await run(CASES.merge.channel, casePayload(env, 'merge'));
  assert.equal(sampling.state.calls, 1);
  assert.equal(prepared.proceed, false);
  assert.equal(result.code, 'ARCHIVE_TARGET_CHANGED', JSON.stringify(result));
  assert.equal(calls.publication, 0);
});

// 发布目标须与冻结计划的输出逐项对应（数量、顺序）：同目录两个原本都不存在的目标调换后，父目录身份与「不存在」快照都相同，
//   共享发布器无法发现错配，须在包装层拒绝（Codex 第七轮）
test('publishToolboxArtifacts：发布目标少一个或顺序调换时在调用共享发布器前拒绝，不结算', async () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '../../../src/main.js'), 'utf8');
  const start = mainSource.indexOf('async function publishToolboxArtifacts(');
  const end = mainSource.indexOf('async function acknowledgeToolboxPublicationReceipts', start);
  const calls = { publication: 0, settle: 0, inputs: 0 };
  const publishToolboxArtifacts = Function(
    'path', 'randomUUID', 'app', 'assertFilePlanInputsFreshAsync', 'publishToolboxPublicationAsync',
    `${mainSource.slice(start, end)}\nreturn publishToolboxArtifacts;`
  )(path, () => 'id', { getPath: () => '/user-data' }, async () => { calls.inputs += 1; }, async () => {
    calls.publication += 1;
    return { taskId: 't', files: [] };
  });
  const plan = { inputs: [], outputs: [
    { filePath: path.resolve('/out/A.xlsx'), artifactKey: 'a', targetParentIdentity: { inode: '1' } },
    { filePath: path.resolve('/out/B.xlsx'), artifactKey: 'b', targetParentIdentity: { inode: '1' } }
  ] };
  const options = { fileEvidence: { filePlan: plan }, settleManifestArtifacts: async () => { calls.settle += 1; return { durable: true }; } };
  await assert.rejects(publishToolboxArtifacts('split', [], [path.resolve('/out/A.xlsx')], {}, options), /数量不一致/);
  await assert.rejects(publishToolboxArtifacts('split', [], [path.resolve('/out/B.xlsx'), path.resolve('/out/A.xlsx')], {}, options),
    /工具箱发布目标与 FilePlan 输出不一致/);
  await assert.rejects(publishToolboxArtifacts('split', [], [{ targetPath: path.resolve('/out/B.xlsx') }, { targetPath: path.resolve('/out/A.xlsx') }], {}, options),
    /工具箱发布目标与 FilePlan 输出不一致/);
  // 数量相同但有空槽（第八轮）
  await assert.rejects(publishToolboxArtifacts('split', [], [path.resolve('/out/A.xlsx'), ,], {}, options),
    /工具箱发布目标与 FilePlan 输出不一致/);
  assert.deepEqual(calls, { publication: 0, settle: 0, inputs: 0 });
});

// 生成器报错：生成期间源文件被替换（拆分换成缺少所选字段的表头）时报源文件已变化，不报「找不到字段」；源文件未变时保留原错误
//   （Codex 第十轮）
const GENERATION_FAILURE_CASES = [
  { kind: 'single', channel: 'small' },
  { kind: 'single', channel: 'large' },
  { kind: 'multiple', channel: 'small' },
  { kind: 'multiple', channel: 'large' },
  { kind: 'merge', channel: 'small' }
];
for (const { kind, channel } of GENERATION_FAILURE_CASES) {
  for (const replaced of [true, false]) {
    test(`${kind}（${channel === 'large' ? '大文件通道' : '普通'}）：生成器报错${replaced ? '、生成期间源文件被替换：报源文件已变化' : '、源文件未变：保留原错误'}（B58-T3）`, async (t) => {
      const env = setup(t);
      const replaceSource = () => {
        if (!replaced) return;
        fs.writeFileSync(`${env.source}.tmp`, 'Other,Price\n1,2\n');
        fs.renameSync(`${env.source}.tmp`, env.source);
      };
      const injected = () => Object.assign(new Error('注入的生成失败'), { code: 'TOOLBOX_INJECTED_GENERATION_FAILURE' });
      // 普通拆分用真实生成器（表头换掉后报找不到字段），合表与大文件通道注入失败
      const realThenReplaced = (generate) => async (...args) => {
        replaceSource();
        if (!replaced) throw injected();
        return generate(...args);
      };
      const overrides = channel === 'large' ? {
        shouldUseLargeChannel: async () => true,
        dispatchLargeSplit: () => {
          replaceSource();
          return { promise: Promise.reject(injected()) };
        }
      } : {
        exportToolboxFilter: realThenReplaced(exportToolboxFilter),
        exportToolboxMultiFilters: realThenReplaced(exportToolboxMultiFilters),
        toolboxMergeFilesToXlsx: async () => {
          replaceSource();
          throw injected();
        }
      };
      const { calls, contracts, execute } = loadHandlers(env, caseOverrides(env, kind, overrides));
      const contract = contracts.get(CASES[kind].channel);
      const prepared = await prepareIpcTaskInvocation(contract, {}, casePayload(env, kind) ? [casePayload(env, kind)] : []);
      assert.equal(prepared.proceed, true);
      const result = await execute(contract, prepared);
      assert.equal(result.status, 'failed');
      if (replaced) {
        assert.equal(result.code, kind === 'merge' ? 'ARCHIVE_INPUT_CHANGED' : 'TOOLBOX_SPLIT_READ_CONTEXT_STALE', JSON.stringify(result));
        assert.doesNotMatch(String(result.message), /找不到字段/);
      } else {
        // 源文件未变：原样透传注入的错误（Codex 第十一轮）
        assert.deepEqual([result.code, result.message], ['TOOLBOX_INJECTED_GENERATION_FAILURE', '注入的生成失败'], JSON.stringify(result));
      }
      assert.equal(calls.publication, 0);
    });
  }
}

// 改报源文件已变化时保留原错误的暂存保留标志与清理诊断：清理失败的暂存文件不被外层删除（Codex 第十一轮）
for (const kind of ['single', 'multiple', 'merge']) {
  test(`${kind}：生成器清理失败且源文件已被替换：报源文件已变化，保留暂存文件与清理诊断（B58-T3）`, async (t) => {
    const env = setup(t);
    const kept = [];
    const failAfterReplacing = async (options) => {
      const savePath = options.savePath || options.groups[0].savePath;
      fs.writeFileSync(savePath, 'staged');
      kept.push(savePath);
      fs.writeFileSync(`${env.source}.tmp`, 'Other,Price\n1,2\n');
      fs.renameSync(`${env.source}.tmp`, env.source);
      throw Object.assign(new Error('源文件中找不到字段「Name」'), {
        detailLines: ['字段说明', '清理工具箱临时产物失败：EBUSY'],
        preserveTemporaryFiles: true
      });
    };
    t.after(() => kept.forEach((filePath) => fs.rmSync(path.dirname(filePath), { recursive: true, force: true })));
    const { calls, contracts, execute } = loadHandlers(env, caseOverrides(env, kind, {
      exportToolboxFilter: failAfterReplacing,
      exportToolboxMultiFilters: failAfterReplacing,
      toolboxMergeFilesToXlsx: failAfterReplacing
    }));
    const contract = contracts.get(CASES[kind].channel);
    const prepared = await prepareIpcTaskInvocation(contract, {}, casePayload(env, kind) ? [casePayload(env, kind)] : []);
    const result = await execute(contract, prepared);
    assert.equal(result.code, kind === 'merge' ? 'ARCHIVE_INPUT_CHANGED' : 'TOOLBOX_SPLIT_READ_CONTEXT_STALE', JSON.stringify(result));
    assert.deepEqual(result.detailLines, ['清理工具箱临时产物失败：EBUSY']);
    assert.equal(kept.length, 1);
    assert.equal(fs.existsSync(kept[0]), true, '清理失败的暂存文件保留');
    assert.equal(calls.publication, 0);
  });
}
