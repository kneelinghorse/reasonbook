// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Verifies that registered MCP reports committed transitions when decision surfacing fails.
// ABOUTME: Checks the warning, retry, and event against seeded and real SQLite stores.
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import os from 'os';
import path from 'path';
import { buildMissionProtocolContext, registerToolHandlers } from '../../src/index';
import { setEmbedderForTesting } from '../../src/intelligence/embedding-pipeline';
import { ProjectGraphRegistry } from '../../src/intelligence/project-graph-registry';
import { RbookDetector } from '../../src/intelligence/rbook-detector';
import { RbookDatabaseClient, type QueryParams } from '../../src/tools/rbook/client';
import { FTS_MAX_KEYWORDS, HybridRetriever } from '../../src/tools/rbook/fts5-retriever';
import { extractKeywords } from '../../src/tools/rbook/keyword-extraction';
import { textOf, type ToolResult } from '../e2e/stdio-harness';
import { requiresPrivateEvidence } from '../helpers/public-mirror';
import { reidentifyRbookTestStore, seedRbookDb } from '../helpers/seedRbookDb';

const privateEvidence = requiresPrivateEvidence({
  reason: "A SQLite backup of Reasonbook's live store verifies the actual corrupted-index read.",
  paths: { liveDb: 'rbook/db/rbook.sqlite' },
});
const missionId = 'surfacing-warning-fixture';
const missionName = 'Check "copper" relief valves';
const longObjective = Array.from(
  { length: FTS_MAX_KEYWORDS + 6 },
  (_, index) => `frequencywitness${index.toString(36)}`
).join(' ');
const warningLead = 'Relevant past decisions could not be surfaced.';
const savedEnv = {
  RBOOK_EDITION: process.env.RBOOK_EDITION,
  RBOOK_CHECKPOINT_SYNC: process.env.RBOOK_CHECKPOINT_SYNC,
  RBOOK_CONFIG_DIR: process.env.RBOOK_CONFIG_DIR,
};

let temp: string;
let root: string;
let dbPath: string;
let client: Client | undefined;
let server: Server | undefined;

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-surfacing-warning-'));
  root = path.join(temp, 'project');
  dbPath = path.join(root, 'rbook/db/rbook.sqlite');
  process.env.RBOOK_CONFIG_DIR = path.join(temp, 'config');
  process.env.RBOOK_CHECKPOINT_SYNC = 'off';
  process.env.RBOOK_EDITION = 'full';
  setEmbedderForTesting(async () => Float32Array.from({ length: 384 }, (_, i) => Number(i === 0)));
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
});

afterEach(async () => {
  await client?.close();
  await server?.close();
  client = undefined;
  server = undefined;
  setEmbedderForTesting(null);
  jest.restoreAllMocks();
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(temp, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  return (await client!.callTool({
    name,
    arguments: { projectRoot: root, ...args },
  })) as ToolResult;
}

async function addMission(objective?: string): Promise<void> {
  server = new Server({ name: 'rbook', version: '1' }, { capabilities: { tools: {} } });
  registerToolHandlers(await buildMissionProtocolContext(), server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'mission-warning-client', version: '1' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const added = await call('rbook_mission', {
    action: 'add',
    missionId,
    name: missionName,
    objective,
  });
  expect(added.structuredContent).toMatchObject({ success: true });
}

function transition(targetStatus?: 'In Progress' | 'Current'): Promise<ToolResult> {
  return call('rbook_mission_transition', { action: 'start', missionId, targetStatus });
}

function readMission() {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db
      .prepare('SELECT status, started_at, objective, success_criteria FROM missions WHERE id = ?')
      .get(missionId) as {
      status: string;
      started_at: string | null;
      objective: string | null;
      success_criteria: string | null;
    };
    const events = db
      .prepare(
        "SELECT action, status FROM session_events WHERE mission = ? AND action IN ('start', 'promote') ORDER BY id"
      )
      .all(missionId);
    return { ...row, events };
  } finally {
    db.close();
  }
}

function failFrequencyRead() {
  const original = RbookDatabaseClient.prototype.getMany;
  return jest.spyOn(RbookDatabaseClient.prototype, 'getMany').mockImplementation(function (
    this: RbookDatabaseClient,
    sql: string,
    params?: QueryParams
  ) {
    if (sql.includes('terms.value')) {
      return {
        success: false,
        error: { code: 'DB_QUERY_FAILED', message: 'frequency fixture' },
      };
    }
    return original.call(this, sql, params);
  });
}

async function expectCommittedWarning(
  code: 'DB_QUERY_FAILED' | 'DB_SCHEMA_MISMATCH',
  targetStatus: 'In Progress' | 'Current'
): Promise<void> {
  const stderr = jest.spyOn(console, 'error').mockImplementation(() => {});
  const result = await transition(targetStatus === 'Current' ? 'Current' : undefined);
  const observed = readMission();
  expect(observed).toMatchObject({
    status: targetStatus,
    started_at: targetStatus === 'Current' ? null : expect.any(String),
    events: [{ action: targetStatus === 'Current' ? 'promote' : 'start', status: targetStatus }],
  });
  expect(result.isError ?? false).toBe(false);
  expect(result.structuredContent).toMatchObject({
    success: true,
    data: { missionId, previousStatus: 'Queued', currentStatus: targetStatus },
  });
  expect(JSON.stringify(result.structuredContent?.data)).not.toContain('relevantDecisions');
  if (targetStatus === 'Current') {
    expect(result.structuredContent?.data).not.toHaveProperty('startedAt');
  } else {
    expect(result.structuredContent?.data).toHaveProperty('startedAt', observed.started_at);
  }
  const warnings = result.structuredContent?.warnings;
  const warning =
    `${warningLead} Search with rbook_context(action="search", query=${JSON.stringify(missionName)}, ` +
    `searchLimit=5, searchTypes=["decision"], projectRoot=${JSON.stringify(root)}).`;
  expect(warnings).toEqual([warning]);
  expect(textOf(result).split(warning)).toHaveLength(2);
  expect(textOf(result)).not.toContain(code);
  expect(JSON.stringify(result.structuredContent)).not.toContain(code);
  expect(stderr).toHaveBeenCalledWith(
    warning,
    expect.objectContaining({
      message: `FTS5 document frequency read failed for decisions_fts: ${code}`,
    })
  );

  const retry = await transition(targetStatus === 'Current' ? 'Current' : undefined);
  expect(retry.isError).toBe(true);
  expect(retry.structuredContent?.error).toMatchObject({
    code: 'MISSION_INVALID_STATE',
    currentState: targetStatus,
  });
  expect(readMission()).toEqual(observed);
  expect(stderr.mock.calls.filter(([message]) => message === warning)).toHaveLength(1);
}

it.each(['In Progress', 'Current'] as const)(
  'reports a committed transition to %s when the document frequency read fails',
  async (targetStatus) => {
    seedRbookDb(root, { projectName: 'surfacing warning' });
    expect(extractKeywords(longObjective)).toHaveLength(FTS_MAX_KEYWORDS + 6);
    await addMission(longObjective);
    const read = failFrequencyRead();
    await expectCommittedWarning('DB_QUERY_FAILED', targetStatus);
    expect(read.mock.calls.filter(([sql]) => sql.includes('terms.value'))).toHaveLength(1);
  }
);

it('surfaces the matching decision on a healthy store without a warning', async () => {
  seedRbookDb(root, { projectName: 'surfacing healthy' });
  await addMission('Copper accumulator pressure relief.');
  const record = await call('rbook_decisions', {
    action: 'record',
    content: 'Use copper tubing with a pressure relief valve for the accumulator.',
  });
  expect(record.structuredContent).toMatchObject({
    success: true,
    data: { decisionId: expect.any(Number) },
  });
  const decisionId = (record.structuredContent?.data as { decisionId: number }).decisionId;
  const result = await transition();
  expect(result.isError ?? false).toBe(false);
  expect(result.structuredContent).toMatchObject({
    success: true,
    data: { relevantDecisions: [expect.objectContaining({ id: decisionId })] },
  });
  expect(result.structuredContent?.warnings).toBeUndefined();
  expect(textOf(result)).not.toContain(warningLead);
});

it('skips search entirely when the stored objective and criteria are both NULL', async () => {
  seedRbookDb(root, { projectName: 'surfacing empty' });
  await addMission();
  expect(readMission()).toMatchObject({ objective: null, success_criteria: null });
  const search = jest.spyOn(HybridRetriever.prototype, 'search');
  const result = await transition();
  expect(result.isError ?? false).toBe(false);
  expect(result.structuredContent).toMatchObject({ success: true });
  expect(JSON.stringify(result.structuredContent?.data)).not.toContain('relevantDecisions');
  expect(result.structuredContent?.warnings).toBeUndefined();
  expect(textOf(result)).not.toContain(warningLead);
  expect(search).not.toHaveBeenCalled();
});

privateEvidence.describe('mission surfacing on a SQLite backup of the live store', () => {
  it('reports the committed start with a warning when decisions_fts is a plain table', async () => {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const live = new Database(privateEvidence.paths.liveDb, { readonly: true });
    try {
      await live.backup(dbPath);
    } finally {
      live.close();
    }
    reidentifyRbookTestStore(root);
    await addMission(longObjective);
    const copy = new Database(dbPath);
    try {
      copy.exec('DROP TABLE decisions_fts; CREATE TABLE decisions_fts(decision_text TEXT);');
    } finally {
      copy.close();
    }
    await expectCommittedWarning('DB_SCHEMA_MISMATCH', 'In Progress');
  });
});
