// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercises snapshot-based recall use against copied stores and real telemetry readers.
// ABOUTME: Checks close boundaries, joins, historical coverage and the aggregate-only output.
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  appendTelemetry,
  readTelemetryReport,
  telemetryDir,
  type TelemetryRecord,
} from '../../src/tools/rbook/local-telemetry';
import { storedTimeMs } from '../../src/tools/rbook/stored-time';
import { toolNameSuffix } from '../../src/intelligence/legacy-compat';
import { DEFAULT_STALENESS_THRESHOLD } from '../../src/tools/rbook/staleness-detection';

const { captureUseInputs } = require('../../scripts/recall-quality-use');
const readers = { readTelemetryReport, storedTimeMs, toolNameSuffix, DEFAULT_STALENESS_THRESHOLD };
const checkout = path.resolve(__dirname, '../..');
const now = Date.now();
const day = 86_400_000;
const date = (offset: number) => new Date(now + offset).toISOString();
const codexSession = 'ext:abcdef0123456789';
const claudeSession = 'ext:0123456789abcdef';
const turnlessSession = 'ext:fedcba9876543210';
let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-use-test-'));
  env = { RBOOK_CONFIG_DIR: path.join(root, 'config') };
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function store(projectId: string) {
  const sourcePath = path.join(root, projectId, 'rbook/db/rbook.sqlite');
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  const file = path.join(root, `${projectId}.sqlite`);
  const db = new Database(file);
  db.exec(`
    CREATE TABLE strategic_decisions (
      id INTEGER PRIMARY KEY, project_id TEXT, created_at TEXT, sprint_id TEXT, status TEXT,
      last_reviewed_at TEXT, superseded_by INTEGER, evidence TEXT, secret TEXT
    );
    CREATE TABLE learnings (
      id INTEGER PRIMARY KEY, project_id TEXT, created_at TEXT, sprint_id TEXT, status TEXT,
      last_reviewed_at TEXT, evergreen INTEGER
    );
    CREATE TABLE sprints (id TEXT PRIMARY KEY, project_id TEXT, status TEXT, end_date TEXT);
  `);
  return { db, target: { projectId, dbPath: sourcePath }, spec: { projectId, sourcePath, file } };
}

function append(
  target: ReturnType<typeof store>['target'],
  offset: number,
  fields: Partial<TelemetryRecord>
) {
  appendTelemetry(
    {
      ts: date(offset),
      session: codexSession,
      surface: 'hook',
      client: 'codex',
      tool: 'hook prompt',
      action: null,
      mode: null,
      ok: true,
      refused: null,
      failOpen: null,
      ambient: 'on',
      ...fields,
    },
    target,
    env
  );
}

function measure(stores: ReturnType<typeof store>['spec'][]) {
  return captureUseInputs({
    checkout,
    stores,
    since: date(-1000),
    measuredAt: date(0),
    env,
    readers,
  });
}

it('counts only action-capable exposures and bounds later uses within one store and window', () => {
  const main = store('main');
  const other = store('other');
  main.db
    .prepare('INSERT INTO learnings VALUES (?, ?, ?, NULL, ?, NULL, ?)')
    .run(912304, 'main', date(-2 * day), 'active', 1);
  main.db.close();
  other.db.close();
  const mcp = { surface: 'mcp' as const, client: 'Codex/1', mode: 'read' as const };
  append(main.target, -1000, { idsInjected: ['d:912301'] });
  append(main.target, -900, {
    tool: 'hook session-start',
    idsInjected: ['d:912302', 'l:912304', 'c:912305', 'n:912305'],
  });
  append(main.target, -800, { idsInjected: ['d:912303', 'd:912306'] });
  append(main.target, -800, {
    ...mcp,
    client: 'rbook-call-current/1',
    tool: 'rbook_decisions',
    action: 'show',
    idsReturned: ['d:912306'],
  });
  append(main.target, -790, { idsInjected: ['d:912303'] });
  append(main.target, -700, {
    ...mcp,
    tool: 'rbook_mission_transition',
    mode: 'write',
    action: 'start',
    idsReturned: ['d:912307'],
  });
  append(main.target, -690, {
    ...mcp,
    tool: 'rbook_context',
    action: 'next_steps',
    idsCited: ['n:912305'],
  });
  append(main.target, -600, {
    ...mcp,
    session: 'pid:abc:100:123',
    tool: 'rbook_decisions',
    action: 'show',
    idsReturned: ['d:912303'],
  });
  append(main.target, -580, {
    ...mcp,
    ok: false,
    tool: 'rbook_decisions',
    action: 'show',
    idsReturned: ['d:912307'],
  });
  append(main.target, -570, {
    ...mcp,
    tool: 'rbook_decisions',
    action: 'record',
    mode: 'write',
    idsCited: ['d:912307'],
  });
  append(main.target, -550, {
    client: 'claude-code',
    session: claudeSession,
    idsInjected: ['d:912303'],
  });
  append(main.target, -500, { session: turnlessSession, idsInjected: ['d:912308'] });
  append(main.target, -400, { tool: 'hook stop' });
  append(main.target, -390, {
    tool: 'hook stop',
    session: claudeSession,
    client: 'claude-code',
  });
  append(main.target, 20, {
    ...mcp,
    tool: 'rbook_decisions',
    action: 'show',
    idsReturned: ['d:912302'],
  });
  append(other.target, -400, {
    ...mcp,
    session: null,
    tool: 'rbook_decisions',
    action: 'show',
    idsReturned: ['d:912302'],
  });

  const inputFiles = fs.readdirSync(telemetryDir(main.target, env));
  const before = inputFiles.map((file) =>
    fs.readFileSync(path.join(telemetryDir(main.target, env), file))
  );
  const result = measure([main.spec, other.spec]);
  expect(result).toEqual(measure([main.spec, other.spec]));
  expect(result.pooled).toMatchObject({
    citeThrough: {
      codex: {
        digest: { exposed: 2, used: 1, upper: 1, ratio: 0.5, upperRatio: 0.5 },
        prompt: { exposed: 2, used: 0, upper: 1, ratio: 0, upperRatio: 0.5 },
        mission: { exposed: 1, used: 1, upper: 1, ratio: 1, upperRatio: 1 },
      },
      'claude-code': { prompt: { exposed: 1, used: 0, upper: 0 } },
    },
    excluded: { rules: 2, turnless: 1, turnlessSessions: 1, unkeyed: 0 },
    repeated: { neverUsed: 1, neverUsedEvenUnderUpper: 0, byType: { decisions: 1 } },
    mcp: { codex: { total: 7, keyed: 5, share: 5 / 7 } },
  });
  expect(JSON.stringify(result)).not.toMatch(
    /91230[1-8]|abcdef0123456789|idsInjected|idsReturned|idsCited/
  );
  expect(fs.readdirSync(telemetryDir(main.target, env))).toEqual(inputFiles);
  expect(
    inputFiles.map((file) => fs.readFileSync(path.join(telemetryDir(main.target, env), file)))
  ).toEqual(before);
});

it('keeps untimestamped transitions out of the injection-time counts even after an earlier review', () => {
  const main = store('main');
  const insert = main.db.prepare(
    'INSERT INTO strategic_decisions (id,project_id,created_at,sprint_id,status,last_reviewed_at,superseded_by,evidence,secret) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const sprint = main.db.prepare("INSERT INTO sprints VALUES (?, 'main', 'Completed', ?)");
  for (let index = 0; index < DEFAULT_STALENESS_THRESHOLD; index++)
    sprint.run(`close-${index}`, date(-(index + 1) * day));
  const add = (
    id: number,
    status: string,
    reviewed: string | null,
    pointer: number | null = null,
    project = 'main'
  ) =>
    insert.run(
      id,
      project,
      date(-40 * day),
      null,
      status,
      reviewed,
      pointer,
      null,
      'private row text'
    );
  // An explicit review left a stamp while active. The later close archived this row
  // through its mission, with no direct sprint_id or new review stamp.
  main.db.exec('ALTER TABLE strategic_decisions ADD COLUMN mission_id TEXT');
  main.db.exec('CREATE TABLE missions (id TEXT PRIMARY KEY, sprint_id TEXT)');
  add(912310, 'archived', date(-2 * day));
  add(912311, 'superseded', date(-2 * day), 912310);
  add(912312, 'active', null);
  add(912313, 'archived', null);
  add(912314, 'active', date(-100));
  add(912315, 'active', date(-2 * day));
  add(912316, 'archived', date(-2 * day), null, 'foreign');
  sprint.run('later-close', date(-100));
  main.db.exec("INSERT INTO missions VALUES ('seed-mission', 'later-close')");
  main.db.exec("UPDATE strategic_decisions SET mission_id='seed-mission' WHERE id=912310");
  main.db.close();
  append(main.target, -900, {
    idsInjected: [
      'd:912310',
      'd:912311',
      'd:912312',
      'd:912313',
      'd:912314',
      'd:912315',
      'd:912316',
    ],
  });
  const result = measure([main.spec]);
  expect(result.pooled.promptStatus).toEqual({
    injected: 7,
    archived: 0,
    superseded: 0,
    due: 1,
    current: 1,
    unknown: 5,
    lowerShare: 1 / 7,
    upperShare: 6 / 7,
  });
  expect(JSON.stringify(result)).not.toMatch(/91231[0-6]|private row text|foreign/);
});

it('requires a matching local audit head before injection for each archived or superseded count', () => {
  const main = store('main');
  main.db.exec(`
    ALTER TABLE strategic_decisions ADD COLUMN stable_event_id TEXT;
    CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO metadata VALUES ('replica_id', 'local-copy');
    CREATE TABLE record_heads (entity TEXT, entity_id TEXT, field TEXT, change_id TEXT);
    CREATE TABLE record_changes (
      change_id TEXT PRIMARY KEY, project_id TEXT, replica_id TEXT, entity TEXT, entity_id TEXT,
      field TEXT, kind TEXT, value TEXT, hlc TEXT
    );
    CREATE TABLE record_conflicts (entity TEXT, entity_id TEXT, field TEXT);
  `);
  const insert = main.db.prepare(
    'INSERT INTO strategic_decisions (id, project_id, created_at, status, stable_event_id) VALUES (?, ?, ?, ?, ?)'
  );
  const head = main.db.prepare(
    "INSERT INTO record_heads VALUES ('strategic_decisions', ?, 'status', ?)"
  );
  const change = main.db.prepare(
    "INSERT INTO record_changes VALUES (?, ?, ?, 'strategic_decisions', ?, 'status', 'set', ?, ?)"
  );
  const add = (
    id: number,
    status: string,
    offset: number,
    overrides: { replica?: string; project?: string; value?: string; conflict?: boolean } = {}
  ) => {
    const stable = `record-${id}`;
    const changeId = `change-${id}`;
    insert.run(id, 'main', date(-2 * day), status, stable);
    head.run(stable, changeId);
    change.run(
      changeId,
      overrides.project ?? 'main',
      overrides.replica ?? 'local-copy',
      stable,
      JSON.stringify(overrides.value ?? status),
      `${now + offset}-000000`
    );
    if (overrides.conflict)
      main.db
        .prepare("INSERT INTO record_conflicts VALUES ('strategic_decisions', ?, 'status')")
        .run(stable);
  };
  add(912320, 'archived', -1900);
  add(912321, 'superseded', -1000);
  add(912322, 'archived', -1900, { replica: 'remote-copy' });
  add(912323, 'archived', -1900, { conflict: true });
  add(912324, 'archived', -100);
  add(912325, 'archived', -1900, { value: 'active' });
  add(912326, 'archived', -1900, { project: 'another-project' });
  main.db.close();
  append(main.target, -900, {
    idsInjected: [
      'd:912320',
      'd:912321',
      'd:912322',
      'd:912323',
      'd:912324',
      'd:912325',
      'd:912326',
    ],
  });
  const result = measure([main.spec]);
  expect(result.pooled.promptStatus).toMatchObject({
    injected: 7,
    archived: 1,
    superseded: 1,
    unknown: 5,
    lowerShare: 2 / 7,
    upperShare: 1,
  });
  expect(JSON.stringify(result)).not.toMatch(/91232[0-6]|local-copy|remote-copy|another-project/);
});

it('distinguishes missing telemetry and an unavailable window from observed zeroes', () => {
  const main = store('main');
  main.db.close();
  const result = measure([main.spec]);
  expect(result.projects[0].telemetry).toMatchObject({ available: false, files: 0 });
  expect(result.pooled.citeThrough.codex.prompt.ratio).toBeNull();
  expect(result.pooled.promptStatus.lowerShare).toBeNull();
  expect(
    captureUseInputs({
      checkout,
      stores: [main.spec],
      since: null,
      measuredAt: date(0),
      env,
      readers,
    })
  ).toMatchObject({ available: false, window: { since: null, until: date(0) } });
});
