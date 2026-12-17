'use strict';

const crypto = require('node:crypto');
const {
  addCanonicalDecimals,
  subtractCanonicalDecimals,
  canonicalizeDecimal
} = require('../../main-process/financial-decimal');
const { canonicalizeVccAmount } = require('./amount-rules');
const {
  SOURCE_TYPES,
  SOURCE_LABELS,
  SUPPORTED_CURRENCIES,
  normalizeLegacyStoredCurrency
} = require('./definitions');
const { normalizeYearMonth } = require('./row-mapper');
const { DecimalAccumulator, addToAccumulatorMap } = require('./decimal-accumulator');
const {
  getVccFinancialOpModuleState,
  claimVccFinancialOpFirstMonth
} = require('../vcc-financial-op-db/repository');
const {
  buildRunRowKey,
  getEffectiveRunResult,
  assertExpectedResultRevision
} = require('./result-adjustments');
const {
  collectRunEvidence,
  insertOperationAudit,
  assertSuccessOperationAudit,
  persistRolledBackAudit
} = require('./operation-audit');
const { readDatabaseLocalTimestamp } = require('./operation-state');
const {
  RESULT_MUTATION_OPERATIONS,
  snapshotResultMutationState,
  assertPreservedOperationState
} = require('./preserved-state');

const REQUIRED_DETAIL_TYPES = Object.freeze([
  SOURCE_TYPES.RECHARGE,
  SOURCE_TYPES.FEE_FX,
  SOURCE_TYPES.CHANNEL,
  SOURCE_TYPES.PENDING
]);
const REQUIRED_DATASET_TYPES = Object.freeze([
  ...REQUIRED_DETAIL_TYPES,
  SOURCE_TYPES.SYSTEM_OP
]);
const REPLACE_CALCULATED_RESULT_OPERATION = 'replace_calculated_result';
const ARCHIVE_RESULT_OPERATION = 'archive_result';
const INPUT_FINGERPRINT_RE = /^[0-9a-f]{64}$/;
// 缺期初但可以人工录入的两种状态：首月初始化；首月之后新出现的主体（v3.2.29）。
const OPENING_REQUIRED_STATUSES = Object.freeze([
  'first-month-initialization-required',
  'subject-opening-required'
]);

function previousYearMonth(yearMonth) {
  const normalized = normalizeYearMonth(yearMonth);
  if (!normalized) return null;
  const [year, month] = normalized.split('-').map(Number);
  const date = new Date(year, month - 2, 1);
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function nextYearMonth(yearMonth) {
  const normalized = normalizeYearMonth(yearMonth);
  if (!normalized) return null;
  const [year, month] = normalized.split('-').map(Number);
  const date = new Date(year, month, 1);
  return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function parseBalancesJson(value, label) {
  let parsed;
  try { parsed = JSON.parse(value); } catch (_error) { parsed = null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label}余额数据损坏`);
  }
  const balances = {};
  for (const currency of SUPPORTED_CURRENCIES) {
    if (!Object.hasOwn(parsed, currency)) throw new Error(`${label}缺少 ${currency} 余额`);
    balances[currency] = canonicalizeDecimal(parsed[currency], { label: `${label} ${currency}` });
  }
  return balances;
}

function datasetSnapshot(db, targetMonth) {
  const rows = db.prepare(`
    SELECT dataset_type, data_status, revision
    FROM vcc_fin_op_datasets
    WHERE target_month = ?
    ORDER BY dataset_type
  `).all(targetMonth);
  return {
    rows,
    revisions: Object.fromEntries(rows.map((row) => [row.dataset_type, Number(row.revision) || 1]))
  };
}

function activeImportBatches(db, targetMonth) {
  return db.prepare(`
    SELECT b.id, b.started_at, COUNT(r.id) AS record_count
    FROM vcc_fin_op_import_batches b
    LEFT JOIN vcc_fin_op_import_records r ON r.batch_id = b.id
    WHERE b.target_month = ? AND b.status = 'importing'
    GROUP BY b.id, b.started_at
    ORDER BY b.started_at, b.id
  `).all(targetMonth);
}

function createVccStateError(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function classifyOpeningState({
  targetMonth,
  previousMonth,
  moduleState,
  manualOpeningRows,
  previousArchiveRows,
  expectedSubjects,
  subjectOpeningRows = [],
  earlierArchivedSubjects = []
}) {
  if (moduleState.migrationDiagnostic) {
    return {
      status: 'blocked',
      code: moduleState.migrationDiagnostic.code,
      message: moduleState.migrationDiagnostic.message,
      reason: moduleState.migrationDiagnostic.reason,
      diagnostic: moduleState.migrationDiagnostic,
      firstMonth: moduleState.firstMonth,
      previousMonth
    };
  }

  const firstMonth = moduleState.firstMonth;
  const manualSubjects = manualOpeningRows.map((row) => row.subject);
  const archiveSubjects = previousArchiveRows.map((row) => row.subject);
  const openedSubjects = subjectOpeningRows.map((row) => row.subject);
  if (firstMonth === null) {
    if (manualSubjects.length > 0 || archiveSubjects.length > 0) {
      return {
        status: 'blocked',
        code: 'vcc-first-month-state-inconsistent',
        message: '首月状态为空但已存在期初来源，已阻止 VCC 财务OP运行',
        firstMonth,
        previousMonth,
        manualSubjects,
        archiveSubjects
      };
    }
    // 首月被清空后（v3.2.32 删除首月期初），本月若留有以前录的新主体期初，录完首月期初也会冲突：先提示删掉。
    if (openedSubjects.length > 0) {
      return {
        status: 'blocked',
        code: 'subject-opening-conflict',
        message: `${openedSubjects.join('、')} 在 ${targetMonth} 录过新主体期初，但本月将作为首月录入期初，已阻止运行；请先在【删除】删除本月新主体期初`,
        firstMonth,
        previousMonth,
        conflictingSubjects: openedSubjects
      };
    }
    return {
      status: 'first-month-initialization-required',
      code: 'missing-opening-balance',
      firstMonth,
      previousMonth,
      missingOpeningSubjects: [...expectedSubjects]
    };
  }

  if (targetMonth < firstMonth) {
    return {
      status: 'blocked',
      code: 'target-before-first-month',
      message: `目标账期 ${targetMonth} 早于模块首月 ${firstMonth}，已阻止运行`,
      firstMonth,
      previousMonth
    };
  }

  // 新主体期初只属于首月之后的账期，且该主体不能另有归档余额；同时存在说明状态已被改动，不取任何一方。
  const archivedSubjectSet = new Set([...archiveSubjects, ...earlierArchivedSubjects]);
  const conflictingSubjects = targetMonth === firstMonth
    ? openedSubjects
    : openedSubjects.filter((subject) => archivedSubjectSet.has(subject));
  if (conflictingSubjects.length > 0) {
    return {
      status: 'blocked',
      code: 'subject-opening-conflict',
      message: `${conflictingSubjects.join('、')} 在 ${targetMonth} 录过新主体期初，但已有归档或首月期初，已阻止运行；请先在【删除】删除本月新主体期初`,
      firstMonth,
      previousMonth,
      conflictingSubjects
    };
  }

  if (targetMonth === firstMonth) {
    if (archiveSubjects.length > 0) {
      return {
        status: 'blocked',
        code: 'vcc-first-month-state-inconsistent',
        message: `首月 ${firstMonth} 同时检测到上月归档来源，已阻止运行`,
        firstMonth,
        previousMonth,
        archiveSubjects
      };
    }
    const manualSet = new Set(manualSubjects);
    const missingOpeningSubjects = expectedSubjects.filter((subject) => !manualSet.has(subject));
    if (missingOpeningSubjects.length > 0) {
      return {
        status: 'first-month-initialization-required',
        code: 'missing-opening-balance',
        firstMonth,
        previousMonth,
        missingOpeningSubjects
      };
    }
    return {
      status: 'ready',
      source: 'manual_initialization',
      firstMonth,
      previousMonth,
      subjects: manualSubjects
    };
  }

  if (manualSubjects.length > 0) {
    return {
      status: 'blocked',
      code: 'not-first-month',
      message: `非首月 ${targetMonth} 不允许使用人工期初，必须先归档 ${previousMonth}`,
      firstMonth,
      previousMonth,
      manualSubjects
    };
  }
  const archiveSet = new Set(archiveSubjects);
  const unarchivedSubjects = expectedSubjects.filter((subject) => !archiveSet.has(subject));
  const openedSet = new Set(openedSubjects);
  const missingArchiveSubjects = unarchivedSubjects.filter((subject) => !openedSet.has(subject));
  // 上月已归档、缺的全是从未归档过的主体：允许逐主体补录期初（v3.2.29）。上月整体没有归档时一律不放行。
  const archiveMissing = archiveSubjects.length === 0 && unarchivedSubjects.length > 0;
  if (
    !archiveMissing
    && missingArchiveSubjects.length > 0
    && missingArchiveSubjects.every((subject) => !archivedSubjectSet.has(subject))
  ) {
    return {
      status: 'subject-opening-required',
      code: 'missing-opening-balance',
      firstMonth,
      previousMonth,
      missingOpeningSubjects: missingArchiveSubjects
    };
  }
  if (archiveMissing || missingArchiveSubjects.length > 0) {
    return {
      status: 'blocked',
      code: 'missing-previous-archive',
      message: `${targetMonth} 缺少 ${previousMonth} 的完整归档余额，禁止人工期初绕过`,
      firstMonth,
      previousMonth,
      missingArchiveSubjects: archiveMissing ? unarchivedSubjects : missingArchiveSubjects
    };
  }
  return {
    status: 'ready',
    source: 'previous_archive',
    firstMonth,
    previousMonth,
    subjects: archiveSubjects,
    ...(openedSubjects.length > 0 ? { openedSubjects } : {})
  };
}

function preflightIssueMessage(issue) {
  if (!issue || typeof issue !== 'object') return '';
  return String(issue.message || '').trim();
}

function primaryPreflightCode(issues) {
  const code = issues.length > 0 ? issues[0].code : '';
  if (code === 'missing-dataset' || code === 'empty-dataset') return 'missing-datasets';
  if (code === 'archived-dataset') return 'month-already-archived';
  if (code === 'invalid-system-snapshot') return 'invalid-system-snapshots';
  if (code === 'missing-system-subject') return 'missing-system-subject';
  if (code === 'unexpected-system-subject') return 'subject-mismatch';
  return code || 'preflight-blocked';
}

function preflightCalculation(db, targetMonth) {
  const normalizedMonth = normalizeYearMonth(targetMonth);
  if (!normalizedMonth || normalizedMonth !== targetMonth) {
    throw createVccStateError('invalid-target-month', `计算账期格式无效：${targetMonth}`);
  }
  const moduleState = getVccFinancialOpModuleState(db);
  const snapshot = datasetSnapshot(db, targetMonth);
  const byType = new Map(snapshot.rows.map((row) => [row.dataset_type, row]));
  const detailCounts = new Map();
  for (const sourceType of REQUIRED_DETAIL_TYPES) {
    const count = db.prepare(`
      SELECT COUNT(*) AS row_count
      FROM vcc_fin_op_effective_rows
      WHERE target_month = ? AND source_type = ?
    `).get(targetMonth, sourceType);
    detailCounts.set(sourceType, Number(count.row_count) || 0);
  }
  const systemRows = db.prepare(`
    SELECT subject, balances_json, content_hash
    FROM vcc_fin_op_system_snapshots
    WHERE target_month = ?
    ORDER BY subject
  `).all(targetMonth);
  const invalidSystemSubjects = [];
  for (const row of systemRows) {
    try {
      parseBalancesJson(row.balances_json, `${targetMonth} ${row.subject} 系统财务OP`);
    } catch (error) {
      invalidSystemSubjects.push({ subject: row.subject, reason: error.message });
    }
  }
  const datasets = REQUIRED_DATASET_TYPES.map((sourceType) => {
    const dataset = byType.get(sourceType) || null;
    const rowCount = sourceType === SOURCE_TYPES.SYSTEM_OP
      ? systemRows.length
      : (detailCounts.get(sourceType) || 0);
    const reasons = [];
    if (!dataset) reasons.push('缺少数据集');
    if (rowCount === 0) reasons.push('没有有效数据');
    if (dataset && dataset.data_status !== 'unprocessed') reasons.push('数据已归档');
    if (sourceType === SOURCE_TYPES.SYSTEM_OP && invalidSystemSubjects.length > 0) {
      reasons.push(`九币种快照不完整：${invalidSystemSubjects.map((item) => item.subject).join('、')}`);
    }
    return {
      sourceType,
      label: sourceType === SOURCE_TYPES.SYSTEM_OP
        ? SOURCE_LABELS[sourceType]
        : `${SOURCE_LABELS[sourceType]}_校验表`,
      datasetExists: Boolean(dataset),
      rowCount,
      dataStatus: dataset ? dataset.data_status : null,
      revision: dataset ? Number(dataset.revision) || 1 : null,
      complete: reasons.length === 0,
      reason: reasons.join('；')
    };
  });
  const missing = datasets.filter((item) => (
    !item.datasetExists || item.rowCount === 0
  )).map((item) => item.sourceType);
  const archived = snapshot.rows
    .filter((row) => row.data_status === 'archived')
    .map((row) => row.dataset_type);
  const activeImports = activeImportBatches(db, targetMonth);
  const detailSubjects = db.prepare(`
    SELECT DISTINCT subject
    FROM vcc_fin_op_effective_rows
    WHERE target_month = ? AND source_type IN (?, ?, ?, ?)
    ORDER BY subject
  `).all(targetMonth, ...REQUIRED_DETAIL_TYPES).map((row) => row.subject);
  const systemSubjects = systemRows.map((row) => row.subject);
  const previousMonth = previousYearMonth(targetMonth);
  const previousArchiveRows = db.prepare(`
    SELECT subject, balances_json, run_id
    FROM vcc_fin_op_archives
    WHERE target_month = ?
    ORDER BY subject
  `).all(previousMonth);
  const manualOpeningRows = db.prepare(`
    SELECT subject, balances_json, content_hash
    FROM vcc_fin_op_opening_balances
    WHERE target_month = ?
    ORDER BY subject
  `).all(targetMonth);
  const subjectOpeningRows = db.prepare(`
    SELECT subject, balances_json, content_hash
    FROM vcc_fin_op_subject_openings
    WHERE target_month = ?
    ORDER BY subject
  `).all(targetMonth);
  const earlierArchivedSubjects = db.prepare(`
    SELECT DISTINCT subject
    FROM vcc_fin_op_archives
    WHERE target_month < ?
    ORDER BY subject
  `).all(targetMonth).map((row) => row.subject);
  const openingSubjects = [...new Set([
    ...previousArchiveRows.map((row) => row.subject),
    ...manualOpeningRows.map((row) => row.subject),
    ...subjectOpeningRows.map((row) => row.subject)
  ])].sort();
  const expectedSubjects = [...new Set([...detailSubjects, ...openingSubjects])].sort();
  const systemSubjectSet = new Set(systemSubjects);
  const expectedSubjectSet = new Set(expectedSubjects);
  const missingSystemSubjects = expectedSubjects.filter((subject) => !systemSubjectSet.has(subject));
  const unexpectedSystemSubjects = systemSubjects.filter((subject) => !expectedSubjectSet.has(subject));
  const openingState = classifyOpeningState({
    targetMonth,
    previousMonth,
    moduleState,
    manualOpeningRows,
    previousArchiveRows,
    expectedSubjects,
    subjectOpeningRows,
    earlierArchivedSubjects
  });
  const inputFingerprint = crypto.createHash('sha256').update(JSON.stringify({
    targetMonth,
    datasets: datasets.map((item) => ({
      sourceType: item.sourceType,
      rowCount: item.rowCount,
      dataStatus: item.dataStatus,
      revision: item.revision
    })),
    system: systemRows.map((row) => [row.subject, row.content_hash]),
    firstMonth: moduleState.firstMonth,
    opening: manualOpeningRows.map((row) => [row.subject, row.content_hash]),
    previousArchive: previousArchiveRows.map((row) => [
      row.subject,
      Number(row.run_id),
      crypto.createHash('sha256').update(String(row.balances_json), 'utf8').digest('hex')
    ]),
    // 只在有新主体期初时加入，既有待确认结果的指纹不变。
    ...(subjectOpeningRows.length > 0
      ? { subjectOpenings: subjectOpeningRows.map((row) => [row.subject, row.content_hash]) }
      : {})
  }), 'utf8').digest('hex');
  const issues = [];
  if (moduleState.migrationDiagnostic) {
    issues.push({
      code: moduleState.migrationDiagnostic.code,
      message: moduleState.migrationDiagnostic.message,
      reason: moduleState.migrationDiagnostic.reason,
      diagnostic: moduleState.migrationDiagnostic
    });
  }
  if (activeImports.length > 0) {
    issues.push({
      code: 'active-imports',
      message: `账期内仍有 ${activeImports.length} 个导入批次未结束，请等待导入完成后重新运行。`,
      count: activeImports.length,
      batchIds: activeImports.map((row) => row.id)
    });
  }
  for (const dataset of datasets) {
    if (!dataset.datasetExists) {
      issues.push({
        code: 'missing-dataset',
        message: `缺少必需原表：${dataset.label}。`,
        sourceType: dataset.sourceType,
        label: dataset.label,
        reason: '缺少数据集'
      });
    } else if (dataset.rowCount === 0) {
      issues.push({
        code: 'empty-dataset',
        message: `${dataset.label}没有有效数据。`,
        sourceType: dataset.sourceType,
        label: dataset.label,
        reason: '没有有效数据'
      });
    }
  }
  for (const invalid of invalidSystemSubjects) {
    issues.push({
      code: 'invalid-system-snapshot',
      message: `系统财务OP主体 ${invalid.subject} 的九币种快照无效：${invalid.reason}。`,
      sourceType: SOURCE_TYPES.SYSTEM_OP,
      subject: invalid.subject,
      reason: invalid.reason
    });
  }
  if (archived.length > 0) {
    const labels = archived.map((sourceType) => SOURCE_LABELS[sourceType]);
    issues.push({
      code: 'archived-dataset',
      message: `以下原表已归档，不可再次计算或改写：${labels.join('、')}。`,
      sourceTypes: [...archived],
      labels
    });
  }
  const systemDataset = datasets.find((item) => item.sourceType === SOURCE_TYPES.SYSTEM_OP);
  const canCheckSystemSubjects = systemDataset && systemDataset.datasetExists && systemDataset.rowCount > 0;
  if (canCheckSystemSubjects && missingSystemSubjects.length > 0) {
    issues.push({
      code: 'missing-system-subject',
      message: `缺少主体对应的系统财务OP：${missingSystemSubjects.join('、')}。`,
      subjects: [...missingSystemSubjects]
    });
  }
  if (canCheckSystemSubjects && unexpectedSystemSubjects.length > 0) {
    issues.push({
      code: 'unexpected-system-subject',
      message: `系统财务OP存在未参与本月运算的主体：${unexpectedSystemSubjects.join('、')}。`,
      subjects: [...unexpectedSystemSubjects]
    });
  }
  if (!moduleState.migrationDiagnostic && openingState.status === 'blocked') {
    issues.push({
      code: openingState.code,
      message: openingState.message,
      category: 'opening-state',
      openingState: { ...openingState }
    });
  }
  if (issues.length > 0) {
    return {
      ok: false,
      code: primaryPreflightCode(issues),
      message: issues.map(preflightIssueMessage).filter(Boolean).join('\n'),
      issues,
      missing: missing.map((sourceType) => (
        datasets.find((item) => item.sourceType === sourceType).label
      )),
      archived: archived.map((sourceType) => SOURCE_LABELS[sourceType]),
      activeImports,
      invalidSystemSubjects,
      missingSystemSubjects,
      unexpectedSystemSubjects,
      datasets,
      revisions: snapshot.revisions,
      inputFingerprint,
      openingState
    };
  }
  return {
    ok: true,
    issues: [],
    datasets,
    revisions: snapshot.revisions,
    inputFingerprint,
    openingState
  };
}

function movementGroupKey(row) {
  if (row.source_type === SOURCE_TYPES.RECHARGE) {
    return JSON.stringify([
      row.subject,
      row.source_type,
      row.business_sub_type || '',
      row.counterparty_department || '',
      row.stat_currency
    ]);
  }
  if (row.source_type === SOURCE_TYPES.FEE_FX) {
    return JSON.stringify([
      row.subject,
      row.source_type,
      row.business_sub_type || '',
      '',
      row.stat_currency
    ]);
  }
  return JSON.stringify([
    row.subject,
    row.source_type,
    row.mid || '',
    row.channel_name || '',
    row.stat_currency
  ]);
}

function pendingSummaryKey(row) {
  return JSON.stringify([
    row.subject,
    row.channel_name || '',
    Number(row.currency_mismatch) || 0,
    row.flow_currency,
    row.pending_currency,
    row.recon_type || ''
  ]);
}

function nestedAmountKey(subject, currency) {
  return JSON.stringify([subject, currency]);
}

// 精确十进制加法与顺序无关，因此不再让 SQLite 按 id 排序整月数据；各汇总集合按“最早出现的行 id”
// 重排，保证主体、分组和合计的遍历顺序（以及写入 run_rows 的顺序、报错首项）与按 id 处理时完全一致。
function firstSeen(ranks, key, rank) {
  const previous = ranks.get(key);
  if (previous === undefined || rank < previous) ranks.set(key, rank);
}

function orderedByFirstSeen(map, ranks) {
  return new Map([...map.entries()].sort((left, right) => ranks.get(left[0]) - ranks.get(right[0])));
}

function aggregateEffectiveRows(db, targetMonth) {
  const movementGroups = new Map();
  const pendingGroups = new Map();
  const pendingCurrencyTotals = new Map();
  const movementPeriodTotals = new Map();
  const subjectRanks = new Map();
  const movementRanks = new Map();
  const pendingRanks = new Map();
  const pendingTotalRanks = new Map();
  const periodRanks = new Map();
  const rows = db.prepare(`
    SELECT id, source_type, subject, stat_currency, signed_amount,
           business_sub_type, counterparty_department, channel_name, mid,
           recon_type, pending_currency, pending_amount,
           flow_currency, flow_amount, currency_mismatch
    FROM vcc_fin_op_effective_rows
    WHERE target_month = ?
  `).iterate(targetMonth);

  for (const storedRow of rows) {
    // 历史明细保持原始审计字节不变，只在计算边界读取为最新 CNY 契约。
    const row = {
      ...storedRow,
      stat_currency: normalizeLegacyStoredCurrency(storedRow.stat_currency),
      pending_currency: normalizeLegacyStoredCurrency(storedRow.pending_currency),
      flow_currency: normalizeLegacyStoredCurrency(storedRow.flow_currency)
    };
    // 同一行内先流水币种、后 Pending 币种，保持原有插入先后。
    const rank = Number(storedRow.id) * 2;
    firstSeen(subjectRanks, row.subject, rank);
    if (row.source_type !== SOURCE_TYPES.PENDING) {
      const key = movementGroupKey(row);
      let group = movementGroups.get(key);
      if (!group) {
        const parsed = JSON.parse(key);
        group = {
          subject: parsed[0], sourceType: parsed[1], categoryMajor: parsed[2],
          categoryMinor: parsed[3], currency: parsed[4], amount: new DecimalAccumulator()
        };
        movementGroups.set(key, group);
      }
      firstSeen(movementRanks, key, rank);
      group.amount.add(row.signed_amount);
      const periodKey = nestedAmountKey(row.subject, row.stat_currency);
      addToAccumulatorMap(movementPeriodTotals, periodKey, row.signed_amount);
      firstSeen(periodRanks, periodKey, rank);
      continue;
    }

    const summaryKey = pendingSummaryKey(row);
    let summary = pendingGroups.get(summaryKey);
    if (!summary) {
      const parsed = JSON.parse(summaryKey);
      summary = {
        subject: parsed[0], channelName: parsed[1], currencyMismatch: parsed[2],
        flowCurrency: parsed[3], pendingCurrency: parsed[4], reconType: parsed[5],
        flowAmount: new DecimalAccumulator(), pendingAmount: new DecimalAccumulator()
      };
      pendingGroups.set(summaryKey, summary);
    }
    firstSeen(pendingRanks, summaryKey, rank);
    summary.flowAmount.add(row.flow_amount);
    summary.pendingAmount.add(row.pending_amount);
    const flowKey = nestedAmountKey(row.subject, row.flow_currency);
    addToAccumulatorMap(pendingCurrencyTotals, flowKey, row.flow_amount);
    firstSeen(pendingTotalRanks, flowKey, rank);
    const pendingKey = nestedAmountKey(row.subject, row.pending_currency);
    addToAccumulatorMap(pendingCurrencyTotals, pendingKey, row.pending_amount);
    firstSeen(pendingTotalRanks, pendingKey, rank + 1);
  }

  const orderedPendingCurrencyTotals = orderedByFirstSeen(pendingCurrencyTotals, pendingTotalRanks);
  const periodTotals = orderedByFirstSeen(movementPeriodTotals, periodRanks);
  for (const [key, amount] of orderedPendingCurrencyTotals) {
    addToAccumulatorMap(periodTotals, key, amount.value());
  }
  return {
    movementGroups: orderedByFirstSeen(movementGroups, movementRanks),
    pendingGroups: orderedByFirstSeen(pendingGroups, pendingRanks),
    pendingCurrencyTotals: orderedPendingCurrencyTotals,
    periodTotals,
    subjects: new Set([...subjectRanks.entries()]
      .sort((left, right) => left[1] - right[1])
      .map(([subject]) => subject))
  };
}

function loadSystemSnapshots(db, targetMonth) {
  const rows = db.prepare(`
    SELECT subject, balances_json FROM vcc_fin_op_system_snapshots
    WHERE target_month = ? ORDER BY subject
  `).all(targetMonth);
  return new Map(rows.map((row) => [row.subject, parseBalancesJson(row.balances_json, `${targetMonth} ${row.subject} 系统财务OP`)]));
}

function loadOpeningBalances(db, targetMonth) {
  const previousMonth = previousYearMonth(targetMonth);
  const archiveRows = db.prepare(`
    SELECT subject, balances_json FROM vcc_fin_op_archives
    WHERE target_month = ? ORDER BY subject
  `).all(previousMonth);
  const initializedRows = db.prepare(`
    SELECT subject, balances_json FROM vcc_fin_op_opening_balances
    WHERE target_month = ? ORDER BY subject
  `).all(targetMonth);
  const balances = new Map();
  const sources = new Map();
  for (const row of archiveRows) {
    balances.set(row.subject, parseBalancesJson(row.balances_json, `${previousMonth} ${row.subject} 归档OP`));
    sources.set(row.subject, 'previous_archive');
  }
  for (const row of initializedRows) {
    if (balances.has(row.subject)) {
      throw new Error(`${targetMonth} ${row.subject} 同时存在上月归档和人工期初，数据状态异常`);
    }
    balances.set(row.subject, parseBalancesJson(row.balances_json, `${targetMonth} ${row.subject} 人工期初OP`));
    sources.set(row.subject, 'manual_initialization');
  }
  for (const row of db.prepare(`
    SELECT subject, balances_json FROM vcc_fin_op_subject_openings
    WHERE target_month = ? ORDER BY subject
  `).all(targetMonth)) {
    if (balances.has(row.subject)) {
      throw new Error(`${targetMonth} ${row.subject} 的新主体期初与其他期初来源重复，数据状态异常`);
    }
    balances.set(row.subject, parseBalancesJson(row.balances_json, `${targetMonth} ${row.subject} 新主体期初OP`));
    sources.set(row.subject, 'subject_opening');
  }
  return {
    previousMonth,
    balances,
    sources
  };
}

function buildBalanceRows(aggregate, systemSnapshots, openingBalances) {
  const subjects = new Set([
    ...aggregate.subjects,
    ...systemSnapshots.keys(),
    ...openingBalances.balances.keys()
  ]);
  const missingSystemSubjects = [...subjects].filter((subject) => !systemSnapshots.has(subject));
  const missingOpeningSubjects = [...subjects].filter((subject) => !openingBalances.balances.has(subject));
  if (missingSystemSubjects.length > 0 || missingOpeningSubjects.length > 0) {
    return { ok: false, missingSystemSubjects, missingOpeningSubjects };
  }

  const balances = [];
  for (const subject of [...subjects].sort()) {
    const opening = openingBalances.balances.get(subject);
    const system = systemSnapshots.get(subject);
    for (const currency of SUPPORTED_CURRENCIES) {
      const periodAccumulator = aggregate.periodTotals.get(nestedAmountKey(subject, currency));
      const periodAmount = periodAccumulator ? periodAccumulator.value() : '0';
      const calculatedBalance = addCanonicalDecimals(opening[currency], periodAmount, {
        label: `${subject} ${currency} 当月计算财务OP`
      });
      const difference = subtractCanonicalDecimals(system[currency], calculatedBalance, {
        label: `${subject} ${currency} 财务OP差异`
      });
      balances.push({
        subject,
        currency,
        openingBalance: opening[currency],
        periodAmount,
        calculatedBalance,
        systemBalance: system[currency],
        difference
      });
    }
  }
  return { ok: true, subjects: [...subjects].sort(), balances };
}

function validateCalculatedOutputAmounts(aggregate, balanceResult) {
  for (const group of aggregate.movementGroups.values()) {
    canonicalizeVccAmount(group.amount.value(), `${group.subject} ${group.currency} 单据发生额汇总`);
  }
  for (const group of aggregate.pendingGroups.values()) {
    canonicalizeVccAmount(group.flowAmount.value(), `${group.subject} Pending流水金额汇总`);
    canonicalizeVccAmount(group.pendingAmount.value(), `${group.subject} Pending金额汇总`);
  }
  for (const [key, amount] of aggregate.pendingCurrencyTotals) {
    const [subject, currency] = JSON.parse(key);
    canonicalizeVccAmount(amount.value(), `${subject} ${currency} Pending差额`);
  }
  for (const balance of balanceResult.balances) {
    for (const [field, label] of [
      ['openingBalance', '期初财务OP'],
      ['periodAmount', '当月发生额'],
      ['calculatedBalance', '当月计算财务OP'],
      ['systemBalance', '系统财务OP'],
      ['difference', '差异']
    ]) {
      canonicalizeVccAmount(
        balance[field],
        `${balance.subject} ${balance.currency} ${label}`
      );
    }
  }
}

function normalizeOpeningEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('至少需要填写一个主体的期初财务OP余额');
  }
  const seen = new Set();
  return entries.map((entry) => {
    const subject = String(entry && entry.subject || '').trim();
    if (!subject) throw new Error('期初财务OP公司主体不能为空');
    if (seen.has(subject)) throw new Error(`期初财务OP公司主体重复：${subject}`);
    seen.add(subject);
    const inputBalances = entry && entry.balances;
    if (!inputBalances || typeof inputBalances !== 'object' || Array.isArray(inputBalances)) {
      throw new Error(`${subject} 期初财务OP余额格式无效`);
    }
    const unsupported = Object.keys(inputBalances).filter((currency) => !SUPPORTED_CURRENCIES.includes(currency));
    if (unsupported.length > 0) {
      throw new Error(`${subject} 期初财务OP包含不支持币种：${unsupported.join('、')}`);
    }
    const balances = {};
    for (const currency of SUPPORTED_CURRENCIES) {
      if (!Object.hasOwn(inputBalances, currency)) throw new Error(`${subject} 期初财务OP缺少 ${currency} 余额`);
      balances[currency] = canonicalizeVccAmount(
        inputBalances[currency],
        `${subject} ${currency} 期初财务OP`
      );
    }
    const balancesJson = JSON.stringify(balances);
    const contentHash = crypto.createHash('sha256').update(balancesJson, 'utf8').digest('hex');
    return { subject, balances, balancesJson, contentHash };
  });
}

// 首月之后新出现主体的期初。预检已确认：上月已归档，待录主体从未归档过，系统财务OP 齐全。
function insertSubjectOpenings(db, { targetMonth, openingState, entries, note, appVersion, buildSha }) {
  const required = openingState.missingOpeningSubjects || [];
  const existing = new Map(db.prepare(`
    SELECT subject, content_hash FROM vcc_fin_op_subject_openings WHERE target_month = ?
  `).all(targetMonth).map((row) => [row.subject, row.content_hash]));
  const entrySubjects = new Set(entries.map((entry) => entry.subject));
  const omitted = required.filter((subject) => !entrySubjects.has(subject));
  if (omitted.length > 0) throw new Error(`以下主体仍缺少期初财务OP：${omitted.join('、')}`);

  const initializedSubjects = [];
  const skippedSubjects = [];
  const insert = db.prepare(`
    INSERT INTO vcc_fin_op_subject_openings (
      target_month, subject, balances_json, content_hash, initialization_note,
      created_app_version, created_build_sha
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const entry of entries) {
    if (existing.has(entry.subject)) {
      if (existing.get(entry.subject) !== entry.contentHash) {
        throw new Error(`${targetMonth} ${entry.subject} 期初财务OP已经录入，禁止改写；如需更正请先在【删除】删除本月新主体期初`);
      }
      skippedSubjects.push(entry.subject);
      continue;
    }
    if (!required.includes(entry.subject)) {
      throw new Error(`${entry.subject} 不是 ${targetMonth} 新出现的主体，不允许人工录入期初`);
    }
    insert.run(targetMonth, entry.subject, entry.balancesJson, entry.contentHash, note, appVersion, buildSha);
    initializedSubjects.push(entry.subject);
  }
  return {
    status: initializedSubjects.length > 0 ? 'initialized' : 'all_skipped',
    targetMonth,
    firstMonth: openingState.firstMonth,
    initializedSubjects,
    skippedSubjects
  };
}

function initializeOpeningBalances({
  db,
  targetMonth,
  entries,
  note,
  appVersion = null,
  buildSha = null
}) {
  const normalizedMonth = normalizeYearMonth(targetMonth);
  if (!normalizedMonth) throw new Error(`期初财务OP账期格式无效：${targetMonth}`);
  // v3.2.30 起界面不再填写核对说明，未提供时存空字符串；已保存的旧说明保留。
  const normalizedNote = String(note == null ? '' : note).trim();
  if (normalizedNote.length > 500) throw new Error('期初财务OP核对说明不能超过 500 个字符');
  const normalizedEntries = normalizeOpeningEntries(entries);

  db.exec('BEGIN IMMEDIATE');
  try {
    const preflight = preflightCalculation(db, normalizedMonth);
    if (!preflight.ok) {
      throw createVccStateError(
        preflight.code || 'opening-initialization-blocked',
        preflight.message || '当前账期原表不完整、已归档或仍有未处理异常，不能初始化期初财务OP',
        { preflight }
      );
    }
    const openingState = preflight.openingState || {};
    const initializationRequired = openingState.status === 'first-month-initialization-required';
    const idempotentReplay = openingState.status === 'ready'
      && openingState.source === 'manual_initialization'
      && openingState.firstMonth === normalizedMonth;
    if (
      openingState.status === 'subject-opening-required'
      || (openingState.status === 'ready' && openingState.openedSubjects)
    ) {
      const result = insertSubjectOpenings(db, {
        targetMonth: normalizedMonth,
        openingState,
        entries: normalizedEntries,
        note: normalizedNote,
        appVersion,
        buildSha
      });
      db.exec('COMMIT');
      return result;
    }
    if (!initializationRequired && !idempotentReplay) {
      throw createVccStateError(
        'not-first-month',
        openingState.firstMonth
          ? `仅首月 ${openingState.firstMonth} 可人工初始化期初财务OP`
          : '当前账期不允许人工初始化期初财务OP',
        { openingState }
      );
    }
    const aggregate = aggregateEffectiveRows(db, normalizedMonth);
    const systemSnapshots = loadSystemSnapshots(db, normalizedMonth);
    const opening = loadOpeningBalances(db, normalizedMonth);
    const subjects = new Set([
      ...aggregate.subjects,
      ...systemSnapshots.keys(),
      ...opening.balances.keys()
    ]);
    const missingSystem = [...subjects].filter((subject) => !systemSnapshots.has(subject));
    if (missingSystem.length > 0) {
      throw new Error(`以下主体缺少系统财务OP，不能初始化期初余额：${missingSystem.join('、')}`);
    }
    const entryBySubject = new Map(normalizedEntries.map((entry) => [entry.subject, entry]));
    const missingOpeningSubjects = [...subjects].filter((subject) => !opening.balances.has(subject));
    const omitted = missingOpeningSubjects.filter((subject) => !entryBySubject.has(subject));
    if (omitted.length > 0) throw new Error(`以下主体仍缺少期初财务OP：${omitted.join('、')}`);

    const initializedSubjects = [];
    const skippedSubjects = [];
    const insert = db.prepare(`
      INSERT INTO vcc_fin_op_opening_balances (
        target_month, subject, balances_json, content_hash, initialization_note
      ) VALUES (?, ?, ?, ?, ?)
    `);
    for (const entry of normalizedEntries) {
      if (!subjects.has(entry.subject)) {
        throw new Error(`${entry.subject} 不属于 ${normalizedMonth} 的有效原表主体`);
      }
      if (opening.sources.get(entry.subject) === 'previous_archive') {
        throw new Error(`${entry.subject} 已有 ${opening.previousMonth} 归档余额，不允许人工初始化期初`);
      }
      const existing = db.prepare(`
        SELECT content_hash FROM vcc_fin_op_opening_balances
        WHERE target_month = ? AND subject = ?
      `).get(normalizedMonth, entry.subject);
      if (existing) {
        if (existing.content_hash !== entry.contentHash) {
          throw new Error(`${normalizedMonth} ${entry.subject} 期初财务OP已经初始化，禁止改写`);
        }
        skippedSubjects.push(entry.subject);
        continue;
      }
      insert.run(
        normalizedMonth,
        entry.subject,
        entry.balancesJson,
        entry.contentHash,
        normalizedNote
      );
      initializedSubjects.push(entry.subject);
    }
    const stateBeforeClaim = getVccFinancialOpModuleState(db);
    if (stateBeforeClaim.migrationDiagnostic) {
      throw createVccStateError(
        stateBeforeClaim.migrationDiagnostic.code,
        stateBeforeClaim.migrationDiagnostic.message,
        { diagnostic: stateBeforeClaim.migrationDiagnostic }
      );
    }
    if (stateBeforeClaim.firstMonth === null) {
      const claim = claimVccFinancialOpFirstMonth(db, normalizedMonth);
      if (claim.diagnostic) {
        throw createVccStateError(claim.diagnostic.code, claim.diagnostic.message, {
          diagnostic: claim.diagnostic
        });
      }
      if (claim.conflict || claim.firstMonth !== normalizedMonth) {
        throw createVccStateError(
          'not-first-month',
          `首月已由其他事务确定为 ${claim.firstMonth || '未知月份'}，本次初始化已回滚`,
          { firstMonth: claim.firstMonth }
        );
      }
    } else if (stateBeforeClaim.firstMonth !== normalizedMonth) {
      throw createVccStateError(
        'not-first-month',
        `仅首月 ${stateBeforeClaim.firstMonth} 可人工初始化期初财务OP`,
        { firstMonth: stateBeforeClaim.firstMonth }
      );
    }
    const committedState = getVccFinancialOpModuleState(db);
    if (
      committedState.migrationDiagnostic
      || committedState.firstMonth !== normalizedMonth
    ) {
      throw createVccStateError(
        'vcc-first-month-state-inconsistent',
        '期初余额与首月状态未能原子保持一致，本次初始化已回滚',
        { moduleState: committedState }
      );
    }
    db.exec('COMMIT');
    return {
      status: initializedSubjects.length > 0 ? 'initialized' : 'all_skipped',
      targetMonth: normalizedMonth,
      firstMonth: committedState.firstMonth,
      initializedSubjects,
      skippedSubjects
    };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* ignore */ }
    throw error;
  }
}

function collectCalculatedReplacementEvidence(db, targetMonth, revisions, inputFingerprint) {
  const runIds = db.prepare(`
    SELECT id
    FROM vcc_fin_op_runs
    WHERE target_month = ? AND status = 'calculated'
    ORDER BY id
  `).all(targetMonth).map((row) => Number(row.id));
  if (runIds.length === 0) return null;
  const evidence = {
    action: REPLACE_CALCULATED_RESULT_OPERATION,
    targetMonth,
    replacementInput: {
      inputFingerprint,
      inputRevisions: revisions
    },
    replacedRunIds: runIds,
    replacedRuns: []
  };
  for (const runId of runIds) {
    try {
      evidence.replacedRuns.push(collectRunEvidence(db, runId));
    } catch (error) {
      error.replacementEvidence = {
        ...evidence,
        replacedRuns: [...evidence.replacedRuns],
        evidenceCollectionFailure: {
          failedRunId: runId,
          collectedRunIds: evidence.replacedRuns.map((row) => row.run.runId),
          name: error && error.name ? error.name : 'Error',
          code: error && error.code ? error.code : null,
          message: error && error.message ? error.message : String(error)
        }
      };
      throw error;
    }
  }
  return evidence;
}

function countRunChildren(db, tableName, runIds) {
  if (runIds.length === 0) return 0;
  const placeholders = runIds.map(() => '?').join(', ');
  return Number(db.prepare(`
    SELECT COUNT(*) AS row_count FROM ${tableName} WHERE run_id IN (${placeholders})
  `).get(...runIds).row_count) || 0;
}

function persistCalculation(
  db,
  targetMonth,
  revisions,
  inputFingerprint,
  aggregate,
  balanceResult,
  {
    replacementEvidence = null,
    replacementAuditBoundaryId = null,
    transactionTimestamp = null,
    appVersion = null,
    buildSha = null
  } = {}
) {
  let replacementAuditId = null;
  const replacedRunIds = replacementEvidence ? replacementEvidence.replacedRunIds : [];
  const deletedRuns = Number(db.prepare(`
    DELETE FROM vcc_fin_op_runs
    WHERE target_month = ? AND status = 'calculated'
  `).run(targetMonth).changes) || 0;
  if (deletedRuns !== replacedRunIds.length) {
    throw createVccStateError(
      'replace-calculated-result-invariant-failed',
      '旧未归档结果未能完整替换，本次计算已回滚。',
      { targetMonth, expectedRunIds: replacedRunIds, deletedRuns }
    );
  }
  for (const tableName of [
    'vcc_fin_op_run_rows',
    'vcc_fin_op_run_balances',
    'vcc_fin_op_pending_summary_rows',
    'vcc_fin_op_pending_currency_totals',
    'vcc_fin_op_run_adjustments'
  ]) {
    if (countRunChildren(db, tableName, replacedRunIds) !== 0) {
      throw createVccStateError(
        'replace-calculated-result-invariant-failed',
        `旧未归档结果子表 ${tableName} 未能完整清理，本次计算已回滚。`,
        { targetMonth, tableName, replacedRunIds }
      );
    }
  }
  const result = db.prepare(`
    INSERT INTO vcc_fin_op_runs (
      target_month, input_revisions_json, result_revision, input_fingerprint, updated_at
    ) VALUES (?, ?, 0, ?, datetime('now', 'localtime'))
  `).run(targetMonth, JSON.stringify(revisions), inputFingerprint);
  const runId = Number(result.lastInsertRowid);
  const insertRow = db.prepare(`
    INSERT INTO vcc_fin_op_run_rows (
      run_id, subject, row_kind, source_type,
      category_major, category_minor, currency, amount
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const rowCoordinates = new Set();
  const insertRunRow = (row) => {
    const rowKey = buildRunRowKey(row);
    const coordinate = JSON.stringify([rowKey, row.currency]);
    if (rowCoordinates.has(coordinate)) {
      throw createVccStateError(
        'run-row-key-collision',
        `run ${runId} 存在重复 rowKey + currency：${rowKey} / ${row.currency}`,
        { runId, rowKey, currency: row.currency }
      );
    }
    rowCoordinates.add(coordinate);
    insertRow.run(
      runId,
      row.subject,
      row.rowKind,
      row.sourceType,
      row.categoryMajor,
      row.categoryMinor,
      row.currency,
      row.amount
    );
  };
  for (const group of aggregate.movementGroups.values()) {
    insertRunRow({
      rowKind: 'movement',
      subject: group.subject,
      sourceType: group.sourceType,
      categoryMajor: group.categoryMajor,
      categoryMinor: group.categoryMinor,
      currency: group.currency,
      amount: group.amount.value()
    });
  }
  for (const [key, amount] of aggregate.pendingCurrencyTotals) {
    const [subject, currency] = JSON.parse(key);
    insertRunRow({
      rowKind: 'pending',
      subject,
      sourceType: SOURCE_TYPES.PENDING,
      categoryMajor: '当月移除pending',
      categoryMinor: '',
      currency,
      amount: amount.value()
    });
  }

  const insertBalance = db.prepare(`
    INSERT INTO vcc_fin_op_run_balances (
      run_id, subject, currency, opening_balance, period_amount,
      calculated_balance, system_balance, difference
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const balance of balanceResult.balances) {
    insertBalance.run(
      runId,
      balance.subject,
      balance.currency,
      balance.openingBalance,
      balance.periodAmount,
      balance.calculatedBalance,
      balance.systemBalance,
      balance.difference
    );
  }

  const insertPendingSummary = db.prepare(`
    INSERT INTO vcc_fin_op_pending_summary_rows (
      run_id, subject, channel_name, currency_mismatch,
      flow_currency, pending_currency, recon_type,
      flow_amount, pending_amount
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const group of aggregate.pendingGroups.values()) {
    insertPendingSummary.run(
      runId,
      group.subject,
      group.channelName,
      group.currencyMismatch,
      group.flowCurrency,
      group.pendingCurrency,
      group.reconType,
      group.flowAmount.value(),
      group.pendingAmount.value()
    );
  }

  const insertPendingTotal = db.prepare(`
    INSERT INTO vcc_fin_op_pending_currency_totals (run_id, subject, currency, amount)
    VALUES (?, ?, ?, ?)
  `);
  for (const [key, amount] of aggregate.pendingCurrencyTotals) {
    const [subject, currency] = JSON.parse(key);
    insertPendingTotal.run(runId, subject, currency, amount.value());
  }
  const storedRun = db.prepare(`
    SELECT id, target_month, status, result_revision, input_fingerprint,
           input_revisions_json
    FROM vcc_fin_op_runs WHERE id = ?
  `).get(runId);
  if (
    !storedRun
    || storedRun.target_month !== targetMonth
    || storedRun.status !== 'calculated'
    || Number(storedRun.result_revision) !== 0
    || storedRun.input_fingerprint !== inputFingerprint
    || storedRun.input_revisions_json !== JSON.stringify(revisions)
  ) {
    throw createVccStateError(
      'calculation-write-invariant-failed',
      '新计算结果提交前状态断言失败，本次计算已回滚。',
      { targetMonth, runId }
    );
  }
  if (replacementEvidence) {
    const successEvidence = {
      ...replacementEvidence,
      replacementRunId: runId
    };
    replacementAuditId = insertOperationAudit(db, {
      targetMonth,
      operationType: REPLACE_CALCULATED_RESULT_OPERATION,
      runId: replacedRunIds.length === 1 ? replacedRunIds[0] : null,
      status: 'success',
      evidence: successEvidence,
      appVersion,
      buildSha,
      createdAt: transactionTimestamp
    });
    assertSuccessOperationAudit(db, {
      auditId: replacementAuditId,
      auditBoundaryId: replacementAuditBoundaryId,
      targetMonth,
      operationType: REPLACE_CALCULATED_RESULT_OPERATION,
      runId: replacedRunIds.length === 1 ? replacedRunIds[0] : null,
      previewToken: null,
      evidence: successEvidence,
      appVersion,
      buildSha,
      createdAt: transactionTimestamp,
      code: 'replace-calculated-result-invariant-failed',
      message: '替换旧计算结果的成功审计提交前校验失败，本次计算已回滚。'
    });
  }
  return { runId, replacementAuditId, replacedRunIds };
}

function isValidInputFingerprint(value) {
  return typeof value === 'string' && INPUT_FINGERPRINT_RE.test(value);
}

function preflightRequiredResult(targetMonth) {
  return {
    status: 'blocked',
    code: 'preflight-required',
    targetMonth,
    message: '缺少有效的运行前检查凭证，请刷新数据并重新确认后再运行。'
  };
}

function calculateMonth({
  db,
  targetMonth,
  expectedInputFingerprint,
  appVersion = null,
  buildSha = null
}) {
  const normalizedMonth = normalizeYearMonth(targetMonth);
  if (!normalizedMonth) throw new Error(`计算账期格式无效：${targetMonth}`);
  if (!isValidInputFingerprint(expectedInputFingerprint)) {
    return preflightRequiredResult(normalizedMonth);
  }
  let transactionStarted = false;
  let replacementEvidence = null;
  try {
    db.exec('BEGIN IMMEDIATE');
    transactionStarted = true;
    const transactionTimestamp = readDatabaseLocalTimestamp(db);
    const replacementAuditBoundaryId = Number(db.prepare(`
      SELECT COALESCE(MAX(id), 0) AS max_id FROM vcc_fin_op_operation_audit
    `).get().max_id) || 0;
    const preflight = preflightCalculation(db, normalizedMonth);
    if (!preflight.ok) {
      db.exec('ROLLBACK');
      transactionStarted = false;
      return { status: 'blocked', targetMonth: normalizedMonth, ...preflight };
    }
    if (preflight.inputFingerprint !== expectedInputFingerprint) {
      db.exec('ROLLBACK');
      transactionStarted = false;
      return {
        status: 'blocked',
        code: 'state-changed',
        targetMonth: normalizedMonth,
        message: '数据状态已变化，请刷新并重新确认。',
        datasets: preflight.datasets,
        inputFingerprint: preflight.inputFingerprint
      };
    }
    // 预检已确定要先录期初：直接返回，不白算一遍全月发生额（千万行要几十秒）。
    if (OPENING_REQUIRED_STATUSES.includes(preflight.openingState.status)) {
      db.exec('ROLLBACK');
      transactionStarted = false;
      return {
        status: 'blocked',
        code: 'missing-opening-balance',
        targetMonth: normalizedMonth,
        previousMonth: previousYearMonth(normalizedMonth),
        openingState: preflight.openingState,
        canInitializeOpening: true,
        missingSystemSubjects: [],
        missingOpeningSubjects: [...preflight.openingState.missingOpeningSubjects].sort()
      };
    }
    const aggregate = aggregateEffectiveRows(db, normalizedMonth);
    const systemSnapshots = loadSystemSnapshots(db, normalizedMonth);
    const openingBalances = loadOpeningBalances(db, normalizedMonth);
    const balanceResult = buildBalanceRows(aggregate, systemSnapshots, openingBalances);
    if (!balanceResult.ok) {
      db.exec('ROLLBACK');
      transactionStarted = false;
      return {
        status: 'blocked',
        code: balanceResult.missingSystemSubjects.length > 0
          ? 'missing-system-subject'
          : 'missing-opening-balance',
        targetMonth: normalizedMonth,
        previousMonth: openingBalances.previousMonth,
        openingState: preflight.openingState,
        canInitializeOpening: false,
        ...balanceResult
      };
    }
    validateCalculatedOutputAmounts(aggregate, balanceResult);
    try {
      replacementEvidence = collectCalculatedReplacementEvidence(
        db,
        normalizedMonth,
        preflight.revisions,
        preflight.inputFingerprint
      );
    } catch (error) {
      replacementEvidence = error && error.replacementEvidence || null;
      throw error;
    }
    const persisted = persistCalculation(
      db,
      normalizedMonth,
      preflight.revisions,
      preflight.inputFingerprint,
      aggregate,
      balanceResult,
      {
        replacementEvidence,
        replacementAuditBoundaryId,
        transactionTimestamp,
        appVersion,
        buildSha
      }
    );
    db.exec('COMMIT');
    transactionStarted = false;
    return {
      status: 'calculated',
      runId: persisted.runId,
      targetMonth: normalizedMonth,
      previousMonth: openingBalances.previousMonth,
      subjects: balanceResult.subjects,
      balances: balanceResult.balances,
      inputFingerprint: preflight.inputFingerprint,
      replacedRunIds: persisted.replacedRunIds,
      replacementAuditId: persisted.replacementAuditId
    };
  } catch (error) {
    if (transactionStarted) {
      try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* preserve primary error */ }
    }
    if (replacementEvidence && db.isTransaction !== true) {
      persistRolledBackAudit(db, {
        targetMonth: normalizedMonth,
        operationType: REPLACE_CALCULATED_RESULT_OPERATION,
        runId: replacementEvidence.replacedRunIds.length === 1
          ? replacementEvidence.replacedRunIds[0]
          : null,
        evidence: replacementEvidence,
        error,
        appVersion,
        buildSha
      });
    }
    throw error;
  }
}

function assertArchiveWriteAllowset(db, {
  runId,
  targetMonth,
  resultRevision,
  inputFingerprint,
  transactionTimestamp,
  expectedArchives
}) {
  const run = db.prepare(`
    SELECT status, result_revision, input_fingerprint, archived_at, updated_at
    FROM vcc_fin_op_runs WHERE id = ?
  `).get(runId);
  const archives = db.prepare(`
    SELECT target_month, subject, balances_json, run_id, archived_at
    FROM vcc_fin_op_archives WHERE target_month = ? ORDER BY subject
  `).all(targetMonth).map((row) => ({ ...row }));
  const datasets = db.prepare(`
    SELECT dataset_type, data_status, archived_run_id, updated_at
    FROM vcc_fin_op_datasets WHERE target_month = ? ORDER BY dataset_type
  `).all(targetMonth).map((row) => ({ ...row }));
  const expectedArchiveRows = [...expectedArchives.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([subject, balances]) => ({
      target_month: targetMonth,
      subject,
      balances_json: JSON.stringify(balances),
      run_id: runId,
      archived_at: transactionTimestamp
    }));
  const valid = run
    && run.status === 'archived'
    && Number(run.result_revision) === resultRevision
    && run.input_fingerprint === inputFingerprint
    && run.archived_at === transactionTimestamp
    && run.updated_at === transactionTimestamp
    && JSON.stringify(archives) === JSON.stringify(expectedArchiveRows)
    && datasets.length === REQUIRED_DATASET_TYPES.length
    && datasets.every((row) => (
      REQUIRED_DATASET_TYPES.includes(row.dataset_type)
      && row.data_status === 'archived'
      && Number(row.archived_run_id) === runId
      && row.updated_at === transactionTimestamp
    ));
  if (valid) return;
  throw createVccStateError(
    'archive-write-invariant-failed',
    '归档提交前状态断言失败（精确写入不一致），操作已回滚。',
    {
      runId,
      targetMonth,
      context: {
        expected: {
          resultRevision,
          inputFingerprint,
          transactionTimestamp,
          archives: expectedArchiveRows,
          datasetTypes: REQUIRED_DATASET_TYPES
        },
        actual: {
          run: run ? { ...run } : null,
          archives,
          datasets
        }
      }
    }
  );
}

function archiveRun({
  db,
  runId,
  expectedResultRevision,
  appVersion = null,
  buildSha = null
}) {
  const normalizedRunId = Number(runId);
  let targetMonth = '';
  let transactionStarted = false;
  let failureEvidence = {
    action: ARCHIVE_RESULT_OPERATION,
    runId: normalizedRunId,
    expectedResultRevision
  };
  try {
    db.exec('BEGIN IMMEDIATE');
    transactionStarted = true;
    const transactionTimestamp = readDatabaseLocalTimestamp(db);
    const run = db.prepare('SELECT * FROM vcc_fin_op_runs WHERE id = ?').get(normalizedRunId);
    if (!run) throw new Error(`财务OP计算记录不存在：${normalizedRunId}`);
    targetMonth = run.target_month;
    failureEvidence.targetMonth = targetMonth;
    if (run.status !== 'calculated') throw new Error('该财务OP计算记录已经归档');
    const resultRevision = Number(run.result_revision);
    assertExpectedResultRevision(expectedResultRevision, resultRevision, {
      runId: normalizedRunId
    });
    const storedFingerprint = String(run.input_fingerprint || '').trim();
    if (!/^[a-f0-9]{64}$/.test(storedFingerprint)) {
      throw createVccStateError(
        'result-input-fingerprint-missing',
        '该结果缺少有效输入指纹，请重新运行后再归档。',
        { runId: normalizedRunId, inputFingerprint: run.input_fingerprint || null }
      );
    }
    if (activeImportBatches(db, targetMonth).length > 0) {
      throw new Error('当前账期仍有原表正在导入，禁止归档');
    }
    const currentInputs = preflightCalculation(db, targetMonth);
    if (!currentInputs.ok) {
      throw createVccStateError(
        currentInputs.code || 'result-input-changed',
        currentInputs.message || '计算完成后原表数据已变化，请重新运行后再归档',
        { preflight: currentInputs }
      );
    }
    const currentRevisionsJson = JSON.stringify(currentInputs.revisions);
    if (
      !currentInputs.inputFingerprint
      || currentInputs.inputFingerprint !== storedFingerprint
      || !run.input_revisions_json
      || currentRevisionsJson !== run.input_revisions_json
    ) {
      throw createVccStateError(
        'result-input-changed',
        '计算完成后原表数据已变化，请重新运行后再归档',
        {
          runId: normalizedRunId,
          storedInputFingerprint: storedFingerprint,
          currentInputFingerprint: currentInputs.inputFingerprint || null,
          storedInputRevisionsJson: run.input_revisions_json || null,
          currentInputRevisionsJson: currentRevisionsJson
        }
      );
    }
    const existing = db.prepare(`
      SELECT subject FROM vcc_fin_op_archives WHERE target_month = ? LIMIT 1
    `).get(targetMonth);
    if (existing) throw new Error(`${targetMonth} 已归档，禁止重复归档`);

    const effective = getEffectiveRunResult(db, normalizedRunId);
    if (!effective) throw new Error(`财务OP计算记录不存在：${normalizedRunId}`);
    const bySubject = new Map();
    for (const row of effective.balances) {
      if (!bySubject.has(row.subject)) bySubject.set(row.subject, {});
      bySubject.get(row.subject)[row.currency] = row.effectiveCalculatedBalance;
    }
    if (bySubject.size === 0) throw new Error('计算记录没有可归档的主体余额');
    const runEvidence = collectRunEvidence(db, normalizedRunId);
    failureEvidence = {
      action: ARCHIVE_RESULT_OPERATION,
      targetMonth,
      runId: normalizedRunId,
      expectedResultRevision: resultRevision,
      currentInputs: {
        inputFingerprint: currentInputs.inputFingerprint,
        inputRevisions: currentInputs.revisions,
        datasets: currentInputs.datasets
      },
      effectiveRun: runEvidence
    };
    const preservedBefore = snapshotResultMutationState(db, {
      targetMonth,
      runId: normalizedRunId,
      operation: RESULT_MUTATION_OPERATIONS.ARCHIVE_RESULT
    });
    const auditId = insertOperationAudit(db, {
      targetMonth,
      operationType: ARCHIVE_RESULT_OPERATION,
      runId: normalizedRunId,
      status: 'success',
      evidence: failureEvidence,
      appVersion,
      buildSha,
      createdAt: transactionTimestamp
    });
    const insertArchive = db.prepare(`
      INSERT INTO vcc_fin_op_archives (
        target_month, subject, balances_json, run_id, archived_at
      ) VALUES (?, ?, ?, ?, ?)
    `);
    for (const [subject, subjectBalances] of bySubject) {
      parseBalancesJson(JSON.stringify(subjectBalances), `${targetMonth} ${subject} 生效计算财务OP`);
      const nextMonth = nextYearMonth(targetMonth);
      const nextOpening = db.prepare(`
        SELECT 1 FROM vcc_fin_op_opening_balances
        WHERE target_month = ? AND subject = ?
      `).get(nextMonth, subject);
      const nextSubjectOpening = db.prepare(`
        SELECT 1 FROM vcc_fin_op_subject_openings
        WHERE target_month = ? AND subject = ?
      `).get(nextMonth, subject);
      if (nextOpening || nextSubjectOpening) {
        throw new Error(`${nextMonth} ${subject} 已人工初始化期初余额，禁止再归档 ${targetMonth}`);
      }
      insertArchive.run(
        targetMonth,
        subject,
        JSON.stringify(subjectBalances),
        normalizedRunId,
        transactionTimestamp
      );
    }

    const updatedRuns = Number(db.prepare(`
      UPDATE vcc_fin_op_runs
      SET status = 'archived', archived_at = ?, updated_at = ?
      WHERE id = ? AND status = 'calculated' AND result_revision = ?
    `).run(
      transactionTimestamp,
      transactionTimestamp,
      normalizedRunId,
      resultRevision
    ).changes) || 0;
    const updatedDatasets = Number(db.prepare(`
      UPDATE vcc_fin_op_datasets
      SET data_status = 'archived', archived_run_id = ?,
          updated_at = ?
      WHERE target_month = ? AND data_status = 'unprocessed'
    `).run(normalizedRunId, transactionTimestamp, targetMonth).changes) || 0;
    if (updatedRuns !== 1 || updatedDatasets !== REQUIRED_DATASET_TYPES.length) {
      throw createVccStateError(
        'archive-write-invariant-failed',
        '结果或五类数据集未能完整归档，操作已回滚。',
        { runId: normalizedRunId, updatedRuns, updatedDatasets }
      );
    }

    assertArchiveWriteAllowset(db, {
      runId: normalizedRunId,
      targetMonth,
      resultRevision,
      inputFingerprint: storedFingerprint,
      transactionTimestamp,
      expectedArchives: bySubject
    });
    assertSuccessOperationAudit(db, {
      auditId,
      auditBoundaryId: preservedBefore.boundaries.operationAuditMaxId,
      targetMonth,
      operationType: ARCHIVE_RESULT_OPERATION,
      runId: normalizedRunId,
      previewToken: null,
      evidence: failureEvidence,
      appVersion,
      buildSha,
      createdAt: transactionTimestamp,
      code: 'archive-write-invariant-failed',
      message: '归档成功审计提交前校验失败，操作已回滚。'
    });
    const preservedAfter = snapshotResultMutationState(db, {
      targetMonth,
      runId: normalizedRunId,
      operation: RESULT_MUTATION_OPERATIONS.ARCHIVE_RESULT,
      baseline: preservedBefore
    });
    assertPreservedOperationState(preservedBefore, preservedAfter, {
      code: 'archive-write-invariant-failed',
      message: '归档前后既有资金事实发生预期外变化，操作已回滚。'
    });
    db.exec('COMMIT');
    transactionStarted = false;
    return {
      status: 'archived',
      runId: normalizedRunId,
      targetMonth,
      resultRevision,
      subjects: [...bySubject.keys()].sort(),
      auditId
    };
  } catch (error) {
    if (transactionStarted) {
      try { db.exec('ROLLBACK'); } catch (_rollbackError) { /* preserve primary error */ }
    }
    if (targetMonth && db.isTransaction !== true) {
      persistRolledBackAudit(db, {
        targetMonth,
        operationType: ARCHIVE_RESULT_OPERATION,
        runId: Number.isSafeInteger(normalizedRunId) ? normalizedRunId : null,
        evidence: failureEvidence,
        error,
        appVersion,
        buildSha
      });
    }
    throw error;
  }
}

function getRunResult(db, runId) {
  const run = db.prepare('SELECT * FROM vcc_fin_op_runs WHERE id = ?').get(runId);
  if (!run) return null;
  return {
    runId: run.id,
    targetMonth: run.target_month,
    status: run.status,
    createdAt: run.created_at,
    archivedAt: run.archived_at,
    balances: db.prepare(`
      SELECT subject, currency,
             opening_balance AS openingBalance,
             period_amount AS periodAmount,
             calculated_balance AS calculatedBalance,
             system_balance AS systemBalance,
             difference
      FROM vcc_fin_op_run_balances
      WHERE run_id = ? ORDER BY subject, currency
    `).all(runId)
  };
}

module.exports = {
  REPLACE_CALCULATED_RESULT_OPERATION,
  ARCHIVE_RESULT_OPERATION,
  INPUT_FINGERPRINT_RE,
  REQUIRED_DETAIL_TYPES,
  REQUIRED_DATASET_TYPES,
  previousYearMonth,
  nextYearMonth,
  parseBalancesJson,
  datasetSnapshot,
  activeImportBatches,
  preflightCalculation,
  isValidInputFingerprint,
  preflightRequiredResult,
  aggregateEffectiveRows,
  loadOpeningBalances,
  buildBalanceRows,
  validateCalculatedOutputAmounts,
  initializeOpeningBalances,
  calculateMonth,
  archiveRun,
  getRunResult
};
