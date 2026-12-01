// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Captures active registered stores into disposable SQLite backups for recall measurement.
// ABOUTME: Reads foreign identities only for citation disambiguation and keeps source text in scratch.

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const Database = require('better-sqlite3');
const sqliteVec = require('sqlite-vec');

const INVENTORY_TABLES = [
  'strategic_decisions',
  'learnings',
  'constraints',
  'next_steps',
  'agent_feedback',
];

class ExcludedStore extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

class StagingRuntimeError extends Error {}

const stageProcess = promisify(execFile);
const projectIdPresent = (id) => typeof id === 'string' && id.trim().length > 0;
const openReadOnly = (file, timeout) =>
  new Database(file, { readonly: true, fileMustExist: true, timeout });

function isWithin(directory, file) {
  const relative = path.relative(directory, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// SQLite READONLY can still create WAL and SHM sidecars. The staging helper acquires the
// standard SQLite read-lock bytes before copying pages and retries a changing WAL view.
async function stageDatabase(source, target, timeoutMs) {
  try {
    await stageProcess(
      'python3',
      [
        '-I',
        '-B',
        '-S',
        path.join(__dirname, 'recall-quality-stage.py'),
        source,
        target,
        String(timeoutMs),
      ],
      { env: process.env }
    );
  } catch (error) {
    const reason = { 3: 'locked', 4: 'missing', 5: 'unreadable' }[error.code];
    if (reason) throw new ExcludedStore(reason);
    if (error.code === 'ENOENT' || error.code === 6)
      throw new StagingRuntimeError(
        'Recall snapshot staging requires Python 3 (python3 on PATH) with POSIX fcntl'
      );
    throw new StagingRuntimeError('Recall snapshot staging helper failed', { cause: error });
  }
}

function columns(db, table, required = []) {
  const names = new Set(db.pragma(`table_info(${table})`).map((column) => column.name));
  if (required.some((column) => !names.has(column))) throw new ExcludedStore('unsupported-schema');
  return names;
}

function readCorpus(db, projectId) {
  const rows = (table, fields, required, localOnly = false) => {
    const names = columns(db, table, required);
    if (!names.size) return [];
    const select = fields.map((field) => (names.has(field) ? field : `NULL AS ${field}`)).join(',');
    const where = localOnly ? ' WHERE project_id IS NULL OR project_id = ?' : '';
    const query = db.prepare(`SELECT ${select} FROM ${table}${where} ORDER BY id`);
    return localOnly ? query.all(projectId) : query.all();
  };
  const identity = ['id', 'created_at', 'project_id'];
  return {
    schemaVersion: 1,
    projectId,
    decisions: rows(
      'strategic_decisions',
      [
        ...identity,
        'decision_text',
        'context_text',
        'alternatives',
        'consequences',
        'deciders',
        'status',
        'sprint_id',
        'superseded_by',
        'evidence',
      ],
      [...identity, 'decision_text', 'status', 'sprint_id', 'superseded_by', 'evidence'],
      true
    ),
    learnings: rows(
      'learnings',
      [...identity, 'content', 'status', 'sprint_id', 'evergreen'],
      [...identity, 'content', 'status', 'sprint_id'],
      true
    ),
    missions: rows(
      'missions',
      [...identity, 'objective', 'success_criteria', 'started_at', 'status', 'sprint_id'],
      [...identity, 'objective', 'success_criteria', 'started_at'],
      true
    ),
    sprints: rows(
      'sprints',
      ['id', 'status', 'start_date', 'end_date'],
      ['id', 'status', 'start_date', 'end_date']
    ),
    collisionInventory: Object.fromEntries(
      INVENTORY_TABLES.map((table) => [table, rows(table, identity, [])])
    ),
  };
}

function vectorInventory(db, projectId) {
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_schema WHERE type = 'table'
              AND name IN ('decisions_vec', 'learnings_vec')`
    )
    .pluck()
    .all();
  if (!tables.length) return { decisions: 0, learnings: 0 };
  try {
    sqliteVec.load(db);
    const count = (table, id, records) =>
      tables.includes(table)
        ? db
            .prepare(
              `SELECT COUNT(*) FROM ${table} AS v JOIN ${records} AS r ON v.${id} = r.id
               WHERE r.project_id IS NULL OR r.project_id = ?`
            )
            .pluck()
            .get(projectId)
        : 0;
    return {
      decisions: count('decisions_vec', 'decision_id', 'strategic_decisions'),
      learnings: count('learnings_vec', 'learning_id', 'learnings'),
    };
  } catch {
    return null;
  }
}

async function backupStore(source, file, timeoutMs) {
  const db = openReadOnly(source, timeoutMs);
  try {
    db.exec('BEGIN');
    // Establish a SQLite read lock before backup starts; SQLITE_BUSY at the initial backup
    // step can otherwise be returned as progress with zero pages instead of an error.
    db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
    await db.backup(file, { progress: () => 0x7fffffff });
  } finally {
    db.close();
  }
}

function readBackup(file, expectedId) {
  const copy = new Database(file, { fileMustExist: true });
  try {
    // Produce a standalone file for per-build copies, including any committed source WAL pages.
    copy.pragma('journal_mode = DELETE');
    columns(copy, 'metadata', ['key', 'value']);
    const id = copy.prepare("SELECT value FROM metadata WHERE key = 'project_id'").pluck().get();
    if (!projectIdPresent(id)) throw new ExcludedStore('missing-project-id');
    if (id !== expectedId) throw new ExcludedStore('project-id-mismatch');
    if (!copy.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'decisions_fts'").get())
      throw new ExcludedStore('unsupported-schema');
    const corpus = readCorpus(copy, id);
    const vectorRows = vectorInventory(copy, id);
    const hasVectors = vectorRows !== null && vectorRows.decisions + vectorRows.learnings > 0;
    return { corpus, vectorRows, hasVectors };
  } finally {
    copy.close();
  }
}

function storePath(projectRoot, resolveRecordPaths) {
  if (resolveRecordPaths) return resolveRecordPaths(projectRoot).dbPath;
  const current = path.join(projectRoot, 'rbook');
  const legacy = path.join(projectRoot, 'cmos');
  return !fs.existsSync(current) && fs.existsSync(legacy)
    ? path.join(legacy, 'db', 'cmos.sqlite')
    : path.join(current, 'db', 'rbook.sqlite');
}

function exclusionReason(error) {
  if (error instanceof ExcludedStore) return error.reason;
  if (error.code === 'ENOENT') return 'missing';
  if (/^SQLITE_(BUSY|LOCKED)/.test(error.code ?? '')) return 'locked';
  if (error.constructor?.name === 'RecordMigrationError') return 'record-migration';
  return 'unreadable';
}

async function captureStores({
  registry,
  scratch,
  timeoutMs = 1500,
  configRoot = path.dirname(registry),
  resolveRecordPaths,
}) {
  let registrySource;
  try {
    registrySource = fs.realpathSync(registry);
  } catch (error) {
    throw new Error(`Registry snapshot unavailable (${exclusionReason(error)})`, { cause: error });
  }
  const protectedRoot = fs.existsSync(configRoot)
    ? fs.realpathSync(configRoot)
    : path.resolve(configRoot);
  const realScratch = fs.realpathSync(scratch);
  if (isWithin(protectedRoot, realScratch) || isWithin(path.dirname(registrySource), realScratch))
    throw new Error('Snapshot scratch directory must be outside the protected config');
  const staging = fs.mkdtempSync(path.join(scratch, 'staged-'));
  try {
    const registryCopy = path.join(staging, 'registry.sqlite');
    try {
      await stageDatabase(registrySource, registryCopy, timeoutMs);
    } catch (error) {
      if (error instanceof StagingRuntimeError) throw error;
      throw new Error(`Registry snapshot unavailable (${exclusionReason(error)})`, {
        cause: error,
      });
    }
    const reader = openReadOnly(registryCopy, timeoutMs);
    let projects;
    try {
      projects = reader
        .prepare(
          `SELECT project_id, name, store_path FROM projects WHERE archived_at IS NULL
           ORDER BY project_id COLLATE BINARY, name COLLATE BINARY`
        )
        .all();
    } finally {
      reader.close();
    }
    if (!projects.length) throw new Error('Registry contains no active registered stores');

    const copies = fs.mkdtempSync(path.join(scratch, 'stores-'));
    const stores = [];
    const skipped = [];
    for (const [index, row] of projects.entries()) {
      const projectId = projectIdPresent(row.project_id) ? row.project_id : null;
      const name = row.name || projectId || 'Unnamed store';
      const file = path.join(copies, `store-${index}.sqlite`);
      try {
        if (!projectId) throw new ExcludedStore('missing-project-id');
        if (typeof row.store_path !== 'string' || !row.store_path)
          throw new ExcludedStore('missing');
        const sourcePath = fs.realpathSync(storePath(row.store_path, resolveRecordPaths));
        const source = path.join(staging, `store-${index}.sqlite`);
        await stageDatabase(sourcePath, source, timeoutMs);
        await backupStore(source, file, timeoutMs);
        const data = readBackup(file, projectId);
        fs.chmodSync(file, 0o400);
        stores.push({ projectId, name, sourcePath, file, ...data });
      } catch (error) {
        if (error instanceof StagingRuntimeError) throw error;
        for (const suffix of ['', '-wal', '-shm', '-journal'])
          fs.rmSync(file + suffix, { force: true });
        skipped.push({ projectId, name, reason: exclusionReason(error) });
      }
    }
    return { stores, skipped, registered: projects.length };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

module.exports = { captureStores };
