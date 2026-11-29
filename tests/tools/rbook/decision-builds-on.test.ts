// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercises decision evidence through the writer, capture, reader and signal boundaries.
// ABOUTME: Builds-on keeps the earlier decision active, while a correction still replaces it.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { buildMissionProtocolContext, executeMissionProtocolTool } from '../../../src/index';
import { ProjectGraphRegistry } from '../../../src/intelligence/project-graph-registry';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { readSignals } from '../../../src/signals';
import { share } from '../../helpers/replica-fixture';
import { createSeededRbookProject, type SeededRbookProject } from '../../helpers/seedRbookDb';

let project: SeededRbookProject;
let context: Awaited<ReturnType<typeof buildMissionProtocolContext>>;
const priorConfig = process.env.RBOOK_CONFIG_DIR;
beforeAll(async () => {
  context = await buildMissionProtocolContext();
});
beforeEach(async () => {
  project = await createSeededRbookProject({ projectId: 'builds-on-fixture' }, 'rbook-builds-on-');
  process.env.RBOOK_CONFIG_DIR = path.join(project.projectRoot, 'config');
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
});
afterEach(async () => {
  ProjectGraphRegistry.resetInstance();
  RbookDetector.resetInstance();
  if (priorConfig === undefined) delete process.env.RBOOK_CONFIG_DIR;
  else process.env.RBOOK_CONFIG_DIR = priorConfig;
  await project.cleanup();
});

function tool(name: string, args: Record<string, unknown>) {
  return executeMissionProtocolTool(name, { projectRoot: project.projectRoot, ...args }, context);
}

function text(result: Awaited<ReturnType<typeof tool>>): string {
  return result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
}

function decisionRef(id: string | number) {
  return { type: 'decision', id: String(id) };
}

async function record(content: string, extra: Record<string, unknown> = {}) {
  const result = await tool('rbook_decisions', { action: 'record', content, ...extra });
  expect(result.structuredContent).toMatchObject({ success: true });
  return (result.structuredContent as { data: { decisionId: number } }).data.decisionId;
}

async function show(decisionId: number) {
  return text(await tool('rbook_decisions', { action: 'show', decisionId }));
}

function changeStore(change: (db: Database.Database) => void) {
  const db = new Database(project.dbPath, { fileMustExist: true });
  try {
    change(db);
  } finally {
    db.close();
  }
}

function projectRows() {
  const db = new Database(project.dbPath, { readonly: true, fileMustExist: true });
  try {
    return db
      .prepare('SELECT id,status,superseded_by,evidence FROM strategic_decisions ORDER BY id')
      .all();
  } finally {
    db.close();
  }
}

it('reads a decision chain as background, with the superseded citation alarm reserved for a correction', async () => {
  const a = await record('Set archive retention for cache storage and retention audits.');
  const b = await record('Schedule monthly cache archive retention reviews.', {
    evidence: [decisionRef(a)],
  });
  await record(`The reporting detail cites decision #${a} for the audit.`);

  expect(await show(b)).toContain(`Builds on: #${a}`);
  expect(await show(a)).toContain(`Built on by: #${b}`);
  const missionId = 'm-archive-builds-on';
  const added = await tool('rbook_mission', {
    action: 'add',
    missionId,
    name: 'Cache archive retention review',
    objective: 'Plan the monthly cache storage archive retention review.',
    status: 'Queued',
  });
  expect(added.structuredContent).toMatchObject({ success: true });
  const started = await tool('rbook_mission_transition', { action: 'start', missionId });
  expect(started.structuredContent).toMatchObject({ success: true });
  const data = (started.structuredContent as { data: { relevantDecisions: Array<{ id: number }> } })
    .data;
  const ordered = data.relevantDecisions.map(({ id }) => id);
  expect(ordered).toEqual(expect.arrayContaining([a, b]));
  expect(ordered.indexOf(b)).toBeLessThan(ordered.indexOf(a));
  const count = () =>
    readSignals(project.dbPath, { now: Date.now(), only: ['superseded_cited'] }).signals.find(
      ({ kind }) => kind === 'superseded_cited'
    )?.count;
  expect(count()).toBe(0);
  expect(projectRows()[0]).toMatchObject({ id: a, status: 'active', superseded_by: null });

  const correction = await record('Replace the archive retention policy on this project.', {
    supersedes: [a],
  });
  expect(count()).toBe(1);
  expect(projectRows()[0]).toMatchObject({
    id: a,
    status: 'superseded',
    superseded_by: correction,
  });
});

it.each(['rbook_decisions', 'rbook_session'])(
  'refuses a missing decision reference through the %s MCP boundary',
  async (name) => {
    const before = projectRows();
    const result = await tool(name, {
      ...(name === 'rbook_decisions'
        ? { action: 'record' }
        : { action: 'capture', category: 'decision' }),
      content: 'Use the reviewed archive layout.',
      evidence: [decisionRef(91234)],
    });
    expect(result.structuredContent).toMatchObject({
      success: false,
      error: {
        code: 'INVALID_PARAMETER',
        field: 'evidence',
        message: expect.stringContaining('#91234'),
      },
    });
    expect(projectRows()).toEqual(before);
  }
);

it.each(['0', '01', '-1', '9007199254740992', 'd:1'])(
  'requires a canonical positive decision id in evidence, refusing %s',
  async (id) => {
    const result = await tool('rbook_decisions', {
      action: 'record',
      content: 'Review the archive details.',
      evidence: [decisionRef(id)],
    });
    expect(result.structuredContent).toMatchObject({
      success: false,
      error: { code: 'INVALID_PARAMETER', field: 'evidence' },
    });
    expect(projectRows()).toEqual([]);
  }
);

it('refuses foreign targets without exposing their text', async () => {
  const a = await record('Private foreign evidence fixture.', {});
  changeStore((db) =>
    db.prepare("UPDATE strategic_decisions SET project_id='another-project' WHERE id=?").run(a)
  );
  const result = await tool('rbook_decisions', {
    action: 'record',
    content: 'Refine the archive layout.',
    evidence: [decisionRef(a)],
  });
  expect(result.structuredContent).toMatchObject({
    success: false,
    error: { code: 'INVALID_PARAMETER', message: expect.stringMatching(/another project|local/i) },
  });
  expect(text(result)).not.toContain('Private foreign evidence fixture.');
});

it('offers sync when a target is missing from a shared copy', async () => {
  await share(project.projectRoot, 0);
  const result = await tool('rbook_session', {
    action: 'capture',
    category: 'decision',
    content: 'Review the background for the archive.',
    evidence: [decisionRef(91234)],
  });
  expect(result.structuredContent).toMatchObject({
    success: false,
    error: { code: 'INVALID_PARAMETER', suggestion: expect.stringMatching(/sync/i) },
  });
  expect(projectRows()).toEqual([]);
});

it('warns about the successor of a replaced target and displays a capture relation', async () => {
  const a = await record('Keep the original retention policy.');
  const b = await record('Use the revised retention policy.', { supersedes: [a] });
  const capture = await tool('rbook_session', {
    action: 'capture',
    category: 'decision',
    content: 'Retain the earlier policy as audit background.',
    evidence: [decisionRef(a)],
  });
  expect(capture.structuredContent).toMatchObject({
    success: true,
    warnings: expect.arrayContaining([expect.stringMatching(new RegExp(`superseded.*#${b}`, 'i'))]),
  });
  expect(text(capture)).toMatch(new RegExp(`builds on #${a}`, 'i'));
});

it('keeps evidence whose target clock is ahead without claiming it as an active link', async () => {
  const a = await record('Keep the original archive review date.');
  changeStore((db) => {
    db.prepare('UPDATE strategic_decisions SET created_at=? WHERE id=?').run(
      new Date(Date.now() + 200_000).toISOString(),
      a
    );
  });
  const evidence = [decisionRef(a)];
  const capture = await tool('rbook_session', {
    action: 'capture',
    category: 'decision',
    content: 'Review the archive coverage.',
    evidence,
  });
  expect(capture.structuredContent).toMatchObject({
    success: true,
    data: { evidenceStored: evidence },
    warnings: expect.arrayContaining([expect.stringMatching(/builds-on.*earlier/i)]),
  });
  const { decisionId } = (capture.structuredContent as { data: { decisionId: number } }).data;
  expect(text(capture)).not.toMatch(new RegExp(`builds on #${a}`, 'i'));
  expect(await show(decisionId)).not.toContain(`Builds on: #${a}`);
});

it('interprets the same pair as a correction when both relations are supplied', async () => {
  const a = await record('Keep the original archive layout.');
  const result = await tool('rbook_decisions', {
    action: 'record',
    content: 'Use the new archive layout.',
    evidence: [decisionRef(a)],
    supersedes: [a],
  });
  expect(result.structuredContent).toMatchObject({
    success: true,
    warnings: expect.arrayContaining([
      expect.stringMatching(/both.*supersedes|supersedes.*precedence/i),
    ]),
  });
  const b = (result.structuredContent as { data: { decisionId: number } }).data.decisionId;
  expect(await show(a)).toContain(`Superseded by #${b}`);
  expect(await show(b)).not.toContain(`Builds on: #${a}`);
});

it('skips unresolved, self and forward targets and stays readable on a legacy store without record_links', async () => {
  const a = await record('Set the original archive placement.');
  const b = await record('Add the later archive documentation.');
  const c = await record('Keep historical evidence recoverable.');
  changeStore((db) => {
    const write = db.prepare('UPDATE strategic_decisions SET evidence=?,created_at=? WHERE id=?');
    const since = Date.now();
    write.run(
      JSON.stringify([decisionRef(a), decisionRef(b), decisionRef(91234)]),
      new Date(since - 3000).toISOString(),
      a
    );
    write.run(JSON.stringify([decisionRef(a)]), new Date(since - 2000).toISOString(), b);
    write.run('{invalid', new Date(since - 1000).toISOString(), c);
    db.exec('DROP TABLE IF EXISTS record_links');
  });
  const legacy = path.join(project.projectRoot, 'cmos');
  fs.renameSync(path.join(project.projectRoot, 'rbook'), legacy);
  fs.renameSync(path.join(legacy, 'db/rbook.sqlite'), path.join(legacy, 'db/cmos.sqlite'));
  RbookDetector.resetInstance();

  const older = await show(a);
  expect(older).toContain(`Built on by: #${b}`);
  expect(older).toMatch(/1 unresolved/i);
  expect(older).not.toContain('Builds on: #');
  expect(await show(b)).toContain(`Builds on: #${a}`);
  const malformed = await show(c);
  expect(malformed).toContain('Keep historical evidence recoverable.');
  expect(malformed).not.toMatch(/Builds on:|Built on by:/);
});
