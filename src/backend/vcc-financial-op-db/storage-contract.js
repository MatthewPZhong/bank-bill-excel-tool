'use strict';

const VCC_STORAGE_CONTRACT_VERSION = 3;
const VCC_STORAGE_CONTRACT_SETTING_KEY = 'vcc_storage_contract_version';
const VCC_STORAGE_WRITE_CAPABILITY_FUNCTION = 'vcc_storage_write_capability_v3';
const VCC_STORAGE_WRITE_CAPABILITY_TOKEN = 'vcc-storage-contract-v3';
const VCC_STORAGE_GUARD_TRIGGER_PREFIX = 'vcc_storage_contract_v3_guard_';
const LEGACY_STORAGE_CONTRACT_VERSION = 2;
const { VCC_TABLE_POLICY_REGISTRY } = require('../vcc-financial-op/mutation-policy');
const SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertDatabase(db) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('VCC storage contract 需要 DatabaseSync');
  }
}

function tableColumns(db, tableName) {
  return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map((row) => row.name));
}

function addColumnIfMissing(db, tableName, columnName, definition) {
  if (tableColumns(db, tableName).has(columnName)) return;
  db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${definition}`);
}

function assertTableName(tableName) {
  const name = String(tableName || '');
  if (!SQL_IDENTIFIER_RE.test(name)) throw new TypeError('VCC 表名非法');
  return name;
}

function registerStorageWriteCapability(db, version) {
  assertDatabase(db);
  if (typeof db.function !== 'function') {
    throw new Error('当前 SQLite 连接不支持 VCC storage contract 写能力注册');
  }
  db.function(
    `vcc_storage_write_capability_v${version}`,
    { deterministic: true },
    () => `vcc-storage-contract-v${version}`
  );
}

function registerVccStorageWriteCapability(db, version = VCC_STORAGE_CONTRACT_VERSION) {
  registerStorageWriteCapability(db, version);
}

function vccTableNames(db) {
  return db.prepare(`
    SELECT name
    FROM sqlite_master
    WHERE type = 'table' AND name GLOB 'vcc_fin_op_*'
    ORDER BY name
  `).all().map((row) => assertTableName(row.name));
}

function inspectVccStorageData(db) {
  assertDatabase(db);
  const tableCounts = [];
  const nonEmptyTables = [];
  let moduleStateFirstMonth = null;
  let structuralModuleState = false;
  for (const tableName of vccTableNames(db)) {
    const rowCount = Number(db.prepare(`
      SELECT COUNT(*) AS row_count FROM ${assertTableName(tableName)}
    `).get().row_count) || 0;
    const count = Object.freeze({ tableName, rowCount });
    tableCounts.push(count);
    if (rowCount === 0) continue;
    if (tableName === 'vcc_fin_op_module_state' && rowCount === 1) {
      const columns = tableColumns(db, tableName);
      if (columns.has('singleton_id') && columns.has('first_month')) {
        const row = db.prepare(`
          SELECT singleton_id, first_month FROM vcc_fin_op_module_state LIMIT 1
        `).get();
        moduleStateFirstMonth = row && row.first_month === null
          ? null
          : String(row && row.first_month || '');
        structuralModuleState = Number(row && row.singleton_id) === 1
          && row.first_month === null;
        if (structuralModuleState) continue;
      }
    }
    nonEmptyTables.push(count);
  }
  return Object.freeze({
    empty: nonEmptyTables.length === 0,
    structuralModuleState,
    moduleStateFirstMonth,
    tableCounts: Object.freeze(tableCounts),
    nonEmptyTables: Object.freeze(nonEmptyTables)
  });
}

function assertEmptyVccStorageForUpgrade(db) {
  const assessment = inspectVccStorageData(db);
  if (assessment.empty) return assessment;
  const summary = assessment.nonEmptyTables
    .map((entry) => `${entry.tableName}=${entry.rowCount}`)
    .join('、');
  const error = new Error(`检测到非空 VCC storage contract v1，禁止自动迁移或清空（${summary}）`);
  error.code = 'vcc-storage-v1-data-present';
  error.nonEmptyTables = assessment.nonEmptyTables;
  error.moduleStateFirstMonth = assessment.moduleStateFirstMonth;
  throw error;
}

function guardTriggerName(tableName, operation, version) {
  return assertTableName(`vcc_storage_contract_v${version}_guard_${tableName}_${operation}`);
}

function vccStorageGuardTriggerDefinition(tableName, operation, version = VCC_STORAGE_CONTRACT_VERSION) {
  if (![2, 3].includes(version)) throw new TypeError('VCC 写保护版本非法');
  const name = assertTableName(tableName);
  const normalizedOperation = String(operation || '').toLowerCase();
  if (!['insert', 'update', 'delete'].includes(normalizedOperation)) {
    throw new TypeError('VCC storage guard trigger 操作非法');
  }
  const triggerName = guardTriggerName(name, normalizedOperation, version);
  const body = `
    BEFORE ${normalizedOperation.toUpperCase()} ON ${name}
    BEGIN
      SELECT CASE
        WHEN vcc_storage_write_capability_v${version}() <> 'vcc-storage-contract-v${version}'
        THEN RAISE(ABORT, 'VCC storage contract v${version} write capability required')
      END;
    END
  `;
  return Object.freeze({
    name: triggerName,
    tableName: name,
    operation: normalizedOperation,
    sql: `CREATE TRIGGER ${triggerName}${body}`,
    createSql: `CREATE TRIGGER IF NOT EXISTS ${triggerName}${body}`
  });
}

function installStorageWriteGuards(db, version) {
  assertDatabase(db);
  registerStorageWriteCapability(db, version);
  for (const tableName of vccTableNames(db)) {
    for (const operation of ['insert', 'update', 'delete']) {
      db.exec(vccStorageGuardTriggerDefinition(tableName, operation, version).createSql);
    }
  }
}

function installVccStorageWriteGuards(db) {
  installStorageWriteGuards(db, VCC_STORAGE_CONTRACT_VERSION);
}

function createSlimEffectiveRowsTable(db, tableName = 'vcc_fin_op_effective_rows') {
  assertDatabase(db);
  const name = assertTableName(tableName);
  db.exec(`
    CREATE TABLE ${name} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_type TEXT NOT NULL
        CHECK (source_type IN ('recharge_refund', 'fee_fx', 'channel', 'pending_archive_removal')),
      idempotency_key TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      hash_version INTEGER NOT NULL DEFAULT 1,
      raw_contract_version INTEGER NOT NULL DEFAULT 1,
      legacy_content_hash TEXT,
      target_month TEXT NOT NULL,
      subject TEXT NOT NULL,
      stat_currency TEXT,
      signed_amount TEXT,
      business_department TEXT,
      counterparty_department TEXT,
      business_sub_type TEXT,
      channel_name TEXT,
      mid TEXT,
      recon_type TEXT,
      pending_currency TEXT,
      pending_amount TEXT,
      flow_currency TEXT,
      flow_amount TEXT,
      currency_mismatch INTEGER,
      import_record_id INTEGER NOT NULL,
      import_source_id INTEGER,
      sheet_name TEXT NOT NULL,
      source_row INTEGER NOT NULL,
      first_imported_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (import_record_id) REFERENCES vcc_fin_op_import_records(id),
      FOREIGN KEY (import_source_id) REFERENCES vcc_fin_op_import_sources(id),
      UNIQUE (source_type, idempotency_key)
    );
  `);
}

// v3.2.17 通道明细补录记录：每个被修改字段一行，原件存档不改；删除原表数据时保留作审计。
const CHANNEL_CORRECTIONS_TABLE = 'vcc_fin_op_channel_corrections';
const CHANNEL_CORRECTIONS_SQL = `
  CREATE TABLE IF NOT EXISTS vcc_fin_op_channel_corrections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    import_record_id INTEGER NOT NULL,
    import_source_id INTEGER NOT NULL,
    target_month TEXT NOT NULL,
    sheet_name TEXT NOT NULL,
    source_row INTEGER NOT NULL CHECK (source_row >= 1),
    idempotency_key TEXT NOT NULL,
    field_name TEXT NOT NULL,
    original_value TEXT NOT NULL,
    corrected_value TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    created_app_version TEXT,
    created_build_sha TEXT,
    FOREIGN KEY (import_record_id) REFERENCES vcc_fin_op_import_records(id) ON DELETE CASCADE,
    FOREIGN KEY (import_source_id) REFERENCES vcc_fin_op_import_sources(id) ON DELETE CASCADE,
    UNIQUE (import_source_id, sheet_name, source_row, field_name)
  );
  CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_channel_corrections_record
    ON vcc_fin_op_channel_corrections(import_record_id, id);
`;

// 必须在 v3 存储合同断言之前调用：断言要求实际表集合与策略登记完全一致。
function ensureVccChannelCorrectionsTable(db) {
  assertDatabase(db);
  db.exec(CHANNEL_CORRECTIONS_SQL);
  const hasSettings = Boolean(db.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'
  `).get());
  const version = hasSettings ? getVccStorageContractVersion(db) : 1;
  if (version >= 2) {
    for (const operation of ['insert', 'update', 'delete']) {
      db.exec(vccStorageGuardTriggerDefinition(CHANNEL_CORRECTIONS_TABLE, operation, version).createSql);
    }
  }
}

function ensureVccStorageSideTables(db) {
  assertDatabase(db);
  const version = getVccStorageContractVersion(db);
  ensureVccChannelCorrectionsTable(db);
  addColumnIfMissing(
    db,
    'vcc_fin_op_import_records',
    'anomaly_count',
    'anomaly_count INTEGER NOT NULL DEFAULT 0 CHECK (anomaly_count >= 0)'
  );
  addColumnIfMissing(
    db,
    'vcc_fin_op_import_records',
    'archive_state',
    "archive_state TEXT NOT NULL DEFAULT 'pending'"
  );
  addColumnIfMissing(
    db,
    'vcc_fin_op_effective_rows',
    'import_source_id',
    'import_source_id INTEGER'
  );
  addColumnIfMissing(
    db,
    'vcc_fin_op_system_snapshots',
    'import_source_id',
    'import_source_id INTEGER'
  );
  addColumnIfMissing(
    db,
    'vcc_fin_op_system_snapshot_attempts',
    'import_source_id',
    'import_source_id INTEGER'
  );

  db.exec(`
    CREATE TABLE IF NOT EXISTS vcc_fin_op_import_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      import_record_id INTEGER NOT NULL,
      source_ordinal INTEGER NOT NULL CHECK (source_ordinal >= 1),
      source_file_name TEXT NOT NULL,
      source_sha256 TEXT NOT NULL CHECK (
        length(source_sha256) = 64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'
      ),
      source_size_bytes INTEGER NOT NULL CHECK (source_size_bytes >= 0),
      archive_artifact_id INTEGER,
      archive_state TEXT NOT NULL DEFAULT 'pending'
        CHECK (archive_state IN ('pending', 'ready', 'failed', 'unavailable')),
      last_error_code TEXT,
      last_error_message TEXT,
      bound_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (import_record_id) REFERENCES vcc_fin_op_import_records(id) ON DELETE CASCADE,
      UNIQUE (import_record_id, source_ordinal)
    );

    CREATE ${version >= 3 ? '' : 'UNIQUE '}INDEX IF NOT EXISTS idx_vcc_fin_op_import_sources_artifact
      ON vcc_fin_op_import_sources(archive_artifact_id)
      WHERE archive_artifact_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_import_sources_record
      ON vcc_fin_op_import_sources(import_record_id, source_ordinal);
    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_import_sources_sha
      ON vcc_fin_op_import_sources(source_sha256, source_size_bytes);

    CREATE TABLE IF NOT EXISTS vcc_fin_op_import_staging_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      import_record_id INTEGER NOT NULL,
      import_source_id INTEGER NOT NULL,
      source_type TEXT NOT NULL,
      target_month TEXT NOT NULL,
      idempotency_key_raw TEXT,
      idempotency_key TEXT,
      content_hash TEXT,
      hash_version INTEGER NOT NULL DEFAULT 1,
      raw_contract_version INTEGER NOT NULL DEFAULT 1,
      subject TEXT,
      stat_currency TEXT,
      signed_amount TEXT,
      business_department TEXT,
      counterparty_department TEXT,
      business_sub_type TEXT,
      channel_name TEXT,
      mid TEXT,
      recon_type TEXT,
      pending_currency TEXT,
      pending_amount TEXT,
      flow_currency TEXT,
      flow_amount TEXT,
      currency_mismatch INTEGER,
      source_file TEXT NOT NULL,
      sheet_name TEXT NOT NULL,
      source_row INTEGER NOT NULL,
      raw_json TEXT NOT NULL,
      disposition TEXT CHECK (disposition IS NULL OR disposition IN (
        'accepted', 'idempotent_skip', 'idempotent_conflict',
        'invalid_key', 'format_error', 'rolled_back'
      )),
      validation_field TEXT,
      validation_message TEXT,
      existing_effective_id INTEGER,
      comparison_import_row_id INTEGER,
      diff_fields_json TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (import_record_id) REFERENCES vcc_fin_op_import_records(id) ON DELETE CASCADE,
      FOREIGN KEY (import_source_id) REFERENCES vcc_fin_op_import_sources(id) ON DELETE CASCADE,
      FOREIGN KEY (existing_effective_id) REFERENCES vcc_fin_op_effective_rows(id) ON DELETE SET NULL,
      FOREIGN KEY (comparison_import_row_id) REFERENCES vcc_fin_op_import_staging_rows(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_staging_record_disposition
      ON vcc_fin_op_import_staging_rows(import_record_id, disposition, id);
    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_staging_record_key
      ON vcc_fin_op_import_staging_rows(import_record_id, idempotency_key, content_hash, id);
    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_staging_comparison
      ON vcc_fin_op_import_staging_rows(comparison_import_row_id)
      WHERE comparison_import_row_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS vcc_fin_op_import_anomalies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      import_record_id INTEGER NOT NULL,
      import_source_id INTEGER,
      effective_row_id INTEGER,
      source_type TEXT NOT NULL,
      target_month TEXT NOT NULL,
      idempotency_key TEXT,
      source_file_name TEXT NOT NULL DEFAULT '',
      sheet_name TEXT,
      source_row INTEGER,
      category TEXT NOT NULL CHECK (category IN (
        'invalid_key', 'format_error', 'idempotent_conflict',
        'system_subject_error', 'file_failure'
      )),
      abnormal_fields_json TEXT NOT NULL DEFAULT '[]',
      description TEXT NOT NULL,
      incoming_content_hash TEXT,
      existing_content_hash TEXT,
      diff_fields_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (import_record_id) REFERENCES vcc_fin_op_import_records(id) ON DELETE CASCADE,
      FOREIGN KEY (import_source_id) REFERENCES vcc_fin_op_import_sources(id) ON DELETE SET NULL,
      FOREIGN KEY (effective_row_id) REFERENCES vcc_fin_op_effective_rows(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_anomalies_record
      ON vcc_fin_op_import_anomalies(import_record_id, id);
    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_anomalies_category
      ON vcc_fin_op_import_anomalies(category, target_month, id);

    CREATE TABLE IF NOT EXISTS vcc_fin_op_effective_raw_fallback (
      effective_row_id INTEGER PRIMARY KEY,
      import_source_id INTEGER NOT NULL,
      raw_contract_version INTEGER NOT NULL DEFAULT 1,
      raw_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      FOREIGN KEY (effective_row_id) REFERENCES vcc_fin_op_effective_rows(id) ON DELETE CASCADE,
      FOREIGN KEY (import_source_id) REFERENCES vcc_fin_op_import_sources(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_fallback_source
      ON vcc_fin_op_effective_raw_fallback(import_source_id, effective_row_id);
    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_effective_source_coordinate
      ON vcc_fin_op_effective_rows(
        import_source_id, target_month, source_type, sheet_name, source_row, id
      );
    CREATE INDEX IF NOT EXISTS idx_vcc_fin_op_system_snapshots_import_source
      ON vcc_fin_op_system_snapshots(import_source_id, id)
      WHERE import_source_id IS NOT NULL;
  `);

  if (version >= 3) {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_vcc_fin_op_import_sources_record_artifact
      ON vcc_fin_op_import_sources(import_record_id, archive_artifact_id)
      WHERE archive_artifact_id IS NOT NULL`);
  }

  // v1 数据库不会在普通启动时隐式执行物理重建。历史终态记录没有
  // import_sources，不能沿用新增列的默认 pending 冒充“输入文件待存档”。
  db.exec(`
    UPDATE vcc_fin_op_import_records
    SET archive_state = 'unavailable'
    WHERE archive_state = 'pending'
      AND status <> 'importing'
      AND NOT EXISTS (
        SELECT 1 FROM vcc_fin_op_import_sources AS source
        WHERE source.import_record_id = vcc_fin_op_import_records.id
      );
  `);

  if (getVccStorageContractVersion(db) >= VCC_STORAGE_CONTRACT_VERSION) {
    installVccStorageWriteGuards(db);
  }
}

function getVccStorageContractVersion(db) {
  assertDatabase(db);
  const hasSettings = Boolean(db.prepare(`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_settings'
  `).get());
  if (!hasSettings) return 1;
  const row = db.prepare(`
    SELECT setting_value FROM app_settings WHERE setting_key = ?
  `).get(VCC_STORAGE_CONTRACT_SETTING_KEY);
  if (!row) return 1;
  const version = Number(row.setting_value);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error('VCC 存储合同版本无效，禁止继续打开数据库');
  }
  if (version > VCC_STORAGE_CONTRACT_VERSION) {
    throw new Error(`VCC 存储合同版本 ${version} 高于当前程序支持的 ${VCC_STORAGE_CONTRACT_VERSION}`);
  }
  return version;
}

function writeStorageContractMarker(db, version) {
  db.prepare(`
    INSERT INTO app_settings (setting_key, setting_value, updated_at)
    VALUES (?, ?, datetime('now', 'localtime'))
    ON CONFLICT(setting_key) DO UPDATE SET
      setting_value = excluded.setting_value, updated_at = excluded.updated_at
  `).run(VCC_STORAGE_CONTRACT_SETTING_KEY, String(version));
}

function canonicalSql(sql) {
  return String(sql || '').replace(/\s+/g, ' ').trim().replace(/;$/, '');
}

function storageContractMismatch(detail) {
  return Object.assign(new Error(`VCC 存储合同不完整，禁止写入：${detail}`), {
    code: 'vcc-storage-contract-mismatch', detailLines: [detail]
  });
}

function assertVccStorageContract(db, version = VCC_STORAGE_CONTRACT_VERSION) {
  if (getVccStorageContractVersion(db) !== version || ![2, 3].includes(version)) {
    throw storageContractMismatch(`marker 与 v${version} 不一致`);
  }
  const names = vccTableNames(db);
  const expectedTables = Object.keys(VCC_TABLE_POLICY_REGISTRY).sort();
  if (JSON.stringify(names) !== JSON.stringify(expectedTables)) {
    throw storageContractMismatch('受保护表集合不一致');
  }
  for (const name of names) {
    const primaryKey = db.prepare(`PRAGMA table_info(${name})`).all()
      .filter((row) => row.pk > 0).sort((a, b) => a.pk - b.pk).map((row) => row.name);
    if (JSON.stringify(primaryKey) !== JSON.stringify(VCC_TABLE_POLICY_REGISTRY[name].primaryKey)) {
      throw storageContractMismatch(`${name} 主键不一致`);
    }
  }
  const effectiveColumns = tableColumns(db, 'vcc_fin_op_effective_rows');
  for (const column of ['raw_json', 'idempotency_key_raw', 'source_file']) {
    if (effectiveColumns.has(column)) throw storageContractMismatch(`有效事实仍有旧字段 ${column}`);
  }
  for (const column of ['import_source_id', 'sheet_name', 'source_row', 'raw_contract_version', 'hash_version']) {
    if (!effectiveColumns.has(column)) throw storageContractMismatch(`有效事实缺少 ${column}`);
  }
  const guards = db.prepare(`SELECT name, tbl_name, sql FROM sqlite_master
    WHERE type = 'trigger' AND name GLOB 'vcc_storage_contract_*'`).all();
  if (guards.length !== names.length * 3) throw storageContractMismatch('写保护数量或版本不一致');
  const byName = new Map(guards.map((row) => [row.name, row]));
  for (const name of names) {
    for (const operation of ['insert', 'update', 'delete']) {
      const expected = vccStorageGuardTriggerDefinition(name, operation, version);
      const actual = byName.get(expected.name);
      if (!actual || actual.tbl_name !== name || canonicalSql(actual.sql) !== canonicalSql(expected.sql)) {
        throw storageContractMismatch(`非 canonical 写保护 ${expected.name}`);
      }
    }
  }
  const expectedIndexes = {
    idx_vcc_fin_op_import_sources_artifact: `CREATE ${version === 2 ? 'UNIQUE ' : ''}INDEX idx_vcc_fin_op_import_sources_artifact ON vcc_fin_op_import_sources(archive_artifact_id) WHERE archive_artifact_id IS NOT NULL`
  };
  if (version === 3) {
    expectedIndexes.idx_vcc_fin_op_import_sources_record_artifact = 'CREATE UNIQUE INDEX idx_vcc_fin_op_import_sources_record_artifact ON vcc_fin_op_import_sources(import_record_id, archive_artifact_id) WHERE archive_artifact_id IS NOT NULL';
  }
  for (const [name, sql] of Object.entries(expectedIndexes)) {
    const actual = db.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get('index', name);
    if (!actual || canonicalSql(actual.sql) !== canonicalSql(sql)) throw storageContractMismatch(`索引 ${name}`);
  }
  if (version === 2 && db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?')
    .get('idx_vcc_fin_op_import_sources_record_artifact')) throw storageContractMismatch('v2 混入 v3 索引');
  for (const [table, columns] of [
    ['vcc_fin_op_import_sources', ['import_record_id', 'source_ordinal']],
    ['vcc_fin_op_import_records', ['batch_id', 'source_type']]
  ]) {
    const unique = db.prepare(`PRAGMA index_list(${table})`).all().filter((row) => row.unique && !row.partial);
    if (!unique.some((index) => JSON.stringify(db.prepare(`PRAGMA index_info(${assertTableName(index.name)})`)
      .all().map((row) => row.name)) === JSON.stringify(columns))) {
      throw storageContractMismatch(`${table} 唯一键 ${columns.join('/')}`);
    }
  }
  return Object.freeze({ version, tableCount: names.length, guardCount: guards.length });
}

// 只供空 v1 建库及维护 COW 候选使用，保留明确的中间版本。
function installVccStorageContractV2(db) {
  if (getVccStorageContractVersion(db) !== 1) throw storageContractMismatch('v2 中间步骤要求 v1 候选库');
  installStorageWriteGuards(db, LEGACY_STORAGE_CONTRACT_VERSION);
  writeStorageContractMarker(db, LEGACY_STORAGE_CONTRACT_VERSION);
  assertVccStorageContract(db, LEGACY_STORAGE_CONTRACT_VERSION);
}

function migrateVccStorageContractV3(db, { faultInjector } = {}) {
  const currentVersion = getVccStorageContractVersion(db);
  if (currentVersion === 3) {
    assertVccStorageContract(db);
    return Object.freeze({ upgraded: false, fromVersion: 3, toVersion: 3 });
  }
  if (currentVersion !== 2) throw storageContractMismatch('增量迁移要求完整 v2');
  const fault = (phase) => { if (faultInjector) faultInjector(phase); };
  db.exec('SAVEPOINT vcc_storage_contract_v3_upgrade');
  try {
    assertVccStorageContract(db, 2);
    registerStorageWriteCapability(db, 2);
    registerVccStorageWriteCapability(db);
    db.exec(`DROP INDEX idx_vcc_fin_op_import_sources_artifact;
      CREATE INDEX idx_vcc_fin_op_import_sources_artifact
        ON vcc_fin_op_import_sources(archive_artifact_id) WHERE archive_artifact_id IS NOT NULL;
      CREATE UNIQUE INDEX idx_vcc_fin_op_import_sources_record_artifact
        ON vcc_fin_op_import_sources(import_record_id, archive_artifact_id)
        WHERE archive_artifact_id IS NOT NULL;`);
    fault('after-indexes');
    for (const table of vccTableNames(db)) {
      for (const operation of ['insert', 'update', 'delete']) {
        db.exec(`DROP TRIGGER ${vccStorageGuardTriggerDefinition(table, operation, 2).name}`);
      }
    }
    installVccStorageWriteGuards(db);
    fault('after-guards');
    writeStorageContractMarker(db, 3);
    fault('after-marker');
    assertVccStorageContract(db);
    if (db.prepare('PRAGMA foreign_key_check').all().length) throw storageContractMismatch('foreign_key_check 失败');
    fault('before-commit');
    db.exec('RELEASE SAVEPOINT vcc_storage_contract_v3_upgrade');
    return Object.freeze({ upgraded: true, fromVersion: 2, toVersion: 3 });
  } catch (error) {
    try {
      db.exec('ROLLBACK TO SAVEPOINT vcc_storage_contract_v3_upgrade; RELEASE SAVEPOINT vcc_storage_contract_v3_upgrade;');
    } catch (rollbackError) { error.rollbackError = rollbackError; }
    throw error;
  }
}

function setVccStorageContractVersion(db, version) {
  assertDatabase(db);
  const normalized = Number(version);
  if (normalized !== VCC_STORAGE_CONTRACT_VERSION) {
    throw new TypeError(`只能写入 VCC storage contract v${VCC_STORAGE_CONTRACT_VERSION}`);
  }
  db.exec('SAVEPOINT vcc_storage_contract_install');
  try {
    if (getVccStorageContractVersion(db) === 1) installVccStorageContractV2(db);
    migrateVccStorageContractV3(db);
    registerVccStorageWriteCapability(db);
    db.exec('RELEASE SAVEPOINT vcc_storage_contract_install');
  } catch (error) {
    try {
      db.exec(`
        ROLLBACK TO SAVEPOINT vcc_storage_contract_install;
        RELEASE SAVEPOINT vcc_storage_contract_install;
      `);
    } catch (_rollbackError) { /* preserve original error */ }
    throw error;
  }
  return normalized;
}

function restoreAutoincrementSequence(db, tableName, sequence) {
  if (!Number.isSafeInteger(sequence) || sequence < 0) return;
  const existing = db.prepare(`
    SELECT seq FROM sqlite_sequence WHERE name = ?
  `).get(tableName);
  if (existing) {
    db.prepare('UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(sequence, tableName);
  } else {
    db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(tableName, sequence);
  }
}

function upgradeEmptyVccStorageContract(db) {
  assertDatabase(db);
  const currentVersion = getVccStorageContractVersion(db);
  if (currentVersion >= VCC_STORAGE_CONTRACT_VERSION) {
    assertVccStorageContract(db);
    return Object.freeze({
      upgraded: false,
      fromVersion: currentVersion,
      toVersion: currentVersion,
      assessment: inspectVccStorageData(db)
    });
  }
  if (currentVersion === 2) return migrateVccStorageContractV3(db);
  const initialAssessment = assertEmptyVccStorageForUpgrade(db);
  db.exec('SAVEPOINT vcc_empty_storage_contract_v2_upgrade');
  try {
    const beforeReplace = assertEmptyVccStorageForUpgrade(db);
    const sequenceRow = db.prepare(`
      SELECT seq FROM sqlite_sequence WHERE name = 'vcc_fin_op_effective_rows'
    `).get();
    const effectiveSequence = sequenceRow ? Number(sequenceRow.seq) : null;
    db.exec('DROP TABLE vcc_fin_op_effective_rows');
    createSlimEffectiveRowsTable(db);
    db.exec(`
      CREATE INDEX idx_vcc_fin_op_effective_month_source
        ON vcc_fin_op_effective_rows(target_month, source_type, subject, stat_currency);
      CREATE INDEX idx_vcc_fin_op_effective_pending
        ON vcc_fin_op_effective_rows(
          target_month, source_type, subject, pending_currency, flow_currency
        );
      CREATE INDEX idx_vcc_fin_op_effective_source_coordinate
        ON vcc_fin_op_effective_rows(
          import_source_id, target_month, source_type, sheet_name, source_row, id
        );
    `);
    restoreAutoincrementSequence(db, 'vcc_fin_op_effective_rows', effectiveSequence);

    const effectiveColumns = tableColumns(db, 'vcc_fin_op_effective_rows');
    for (const removedColumn of ['raw_json', 'idempotency_key_raw', 'source_file']) {
      if (effectiveColumns.has(removedColumn)) {
        throw new Error(`VCC 空库升级后仍存在旧字段 ${removedColumn}`);
      }
    }
    const foreignKeyFailures = db.prepare('PRAGMA foreign_key_check').all();
    if (foreignKeyFailures.length > 0) {
      const error = new Error('VCC 空库升级后的 foreign_key_check 未通过');
      error.code = 'vcc-storage-empty-upgrade-foreign-key-failed';
      error.failures = foreignKeyFailures.slice(0, 20);
      throw error;
    }
    setVccStorageContractVersion(db, VCC_STORAGE_CONTRACT_VERSION);
    const triggerCount = Number(db.prepare(`
      SELECT COUNT(*) AS trigger_count
      FROM sqlite_master
      WHERE type = 'trigger' AND name LIKE ?
    `).get(`${VCC_STORAGE_GUARD_TRIGGER_PREFIX}%`).trigger_count) || 0;
    const expectedTriggerCount = vccTableNames(db).length * 3;
    if (triggerCount !== expectedTriggerCount) {
      throw new Error(`VCC 空库升级写保护不完整（${triggerCount}/${expectedTriggerCount}）`);
    }
    db.exec('RELEASE SAVEPOINT vcc_empty_storage_contract_v2_upgrade');
    return Object.freeze({
      upgraded: true,
      fromVersion: currentVersion,
      toVersion: VCC_STORAGE_CONTRACT_VERSION,
      assessment: beforeReplace,
      initialAssessment
    });
  } catch (error) {
    try {
      db.exec(`
        ROLLBACK TO SAVEPOINT vcc_empty_storage_contract_v2_upgrade;
        RELEASE SAVEPOINT vcc_empty_storage_contract_v2_upgrade;
      `);
    } catch (_rollbackError) { /* preserve original error */ }
    throw error;
  }
}

module.exports = {
  VCC_STORAGE_CONTRACT_SETTING_KEY,
  VCC_STORAGE_CONTRACT_VERSION,
  VCC_STORAGE_GUARD_TRIGGER_PREFIX,
  VCC_STORAGE_WRITE_CAPABILITY_FUNCTION,
  VCC_STORAGE_WRITE_CAPABILITY_TOKEN,
  assertVccStorageContract,
  installVccStorageContractV2,
  migrateVccStorageContractV3,
  createSlimEffectiveRowsTable,
  assertEmptyVccStorageForUpgrade,
  ensureVccStorageSideTables,
  ensureVccChannelCorrectionsTable,
  getVccStorageContractVersion,
  inspectVccStorageData,
  installVccStorageWriteGuards,
  registerVccStorageWriteCapability,
  setVccStorageContractVersion,
  upgradeEmptyVccStorageContract,
  vccStorageGuardTriggerDefinition
};
