// SPDX-License-Identifier: Apache-2.0
// ABOUTME: A nuanced or late reply is evidence only in the turn that received it.
// ABOUTME: Real hook writes distinguish stale, mixed-version and incomplete witnesses from plain approvals.

import { afterEach, beforeEach, expect, it } from '@jest/globals';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { onStop, prepareOffer } from '../../../src/cli/drafts-hook';
import { buildMissionProtocolContext, executeMissionProtocolTool } from '../../../src/index';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { openDraftRuntime, type DraftRuntime } from '../../../src/tools/rbook/draft-runtime';
import { noteMissedDraftTurn } from '../../../src/tools/rbook/draft-runtime-loss';
import { draftTurnOrder } from '../../../src/tools/rbook/draft-runtime-turns';
import { harnessSessionHash } from '../../../src/tools/rbook/harness-session';
import { rbookDecisions } from '../../../src/tools/rbook/rbook-decisions';
import { setExternalSessionOwner } from '../../../src/tools/rbook/session-owner';
import { reidentifyRbookTestStore, seedRbookDb } from '../../helpers/seedRbookDb';

const session = 'decision-turn';
const hash = harnessSessionHash(session);
const choice = 'Keep the monthly report for later comparison.';
const partial = 'Use the first layout, leave the second open.';
let tmp: string;
let projectRoot: string;
let dbPath: string;
let runtime: DraftRuntime;
let now: number;
let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.RBOOK_AGENT_ROLE;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-turn-'));
  process.env.RBOOK_CONFIG_DIR = path.join(tmp, 'config');
  projectRoot = path.join(tmp, 'project');
  dbPath = seedRbookDb(projectRoot, { projectName: 'decision-turn' });
  reidentifyRbookTestStore(projectRoot);
  runtime = openDraftRuntime(dbPath, process.env)!;
  now = Date.now() - 5000;
  RbookDetector.resetInstance();
  setExternalSessionOwner(session);
});

afterEach(() => {
  runtime.close();
  setExternalSessionOwner(null);
  RbookDetector.resetInstance();
  process.env = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function options(turnClock: bigint) {
  return {
    dbPath,
    env: process.env,
    rawSessionId: session,
    now,
    turnClock,
    deadlineAtMs: Date.now() + 20000,
  };
}

function answer(words = partial, late = false) {
  const reply =
    'Would record: Use the first layout for the dashboard widgets.\nWould record: ' + choice;
  expect(
    onStop({ ...options(1n), reply, now: now - (late ? 3 * 60 * 60 * 1000 : 1) }).created
  ).toBe(2);
  const offer = prepareOffer({ ...options(3n), message: words });
  offer.commit();
  expect(offer.reply).toBe(late || words === partial ? 'other' : 'approval');
}

const record = () => rbookDecisions({ action: 'record', fromDraft: 'P2', projectRoot });

async function refused() {
  expect((await record()).error?.code).toBe('APPROVAL_REQUIRED');
  const db = new Database(dbPath, { readonly: true });
  try {
    expect(db.prepare('SELECT outcome,record_id FROM proposals WHERE id=2').get()).toEqual({
      outcome: 'pending',
      record_id: null,
    });
    expect(
      db.prepare('SELECT 1 FROM strategic_decisions WHERE approval_draft=?').get('P2')
    ).toBeUndefined();
  } finally {
    db.close();
  }
}

it.each(['stop', 'prompt', 'unrelated'])(
  'a later %s in the same millisecond ends the first reply',
  async (next) => {
    answer();
    if (next !== 'prompt')
      onStop({
        ...options(4n),
        reply:
          next === 'stop'
            ? 'Should we keep it?'
            : 'Would record: Keep the blue icon on the profile page.',
      });
    if (next !== 'stop') prepareOffer({ ...options(5n), message: 'yes' }).commit();
    await refused();
  }
);

it('a plain yes to several drafts outlives the turn even though the final mode is agent-judged', async () => {
  answer('yes');
  onStop({ ...options(4n), reply: 'Next question.' });
  prepareOffer({ ...options(5n), message: 'continue' }).commit();
  expect((await record()).data).toMatchObject({ approval: { mode: 'agent-judged', words: 'yes' } });
});

it.each(['current', 'older', 'pending', 'replayed', 'replayed at equal time'])(
  'a late yes needs its own closed prompt even after loss recovery (%s)',
  async (state) => {
    answer('yes', true);
    if (state !== 'current') {
      noteMissedDraftTurn(
        dbPath,
        process.env,
        hash,
        now + (state === 'replayed' ? 1 : 0),
        'stop',
        draftTurnOrder(state === 'older' ? 2n : 4n)
      );
      if (state.startsWith('replayed')) openDraftRuntime(dbPath, process.env)!.close();
    }
    if (state === 'current' || state === 'older') {
      expect((await record()).data).toMatchObject({
        approval: { mode: 'agent-judged', words: 'yes' },
      });
    } else await refused();
  }
);

it.each([
  "UPDATE excerpts SET reply='standing-setting'",
  "UPDATE excerpts SET reply='unknown'",
  "UPDATE excerpts SET reply='approval', late=1",
  "UPDATE excerpts SET reply='approval', late=2",
  "UPDATE excerpts SET reply='approval', late='unknown'",
  "UPDATE excerpts SET reply='approval', at=at+3600000",
  "UPDATE excerpts SET reply='approval', window_size=0",
  "UPDATE excerpts SET reply='approval'; ALTER TABLE excerpts DROP COLUMN late",
  "UPDATE excerpts SET reply='approval'; ALTER TABLE excerpts DROP COLUMN late; ALTER TABLE excerpts ADD COLUMN late INTEGER",
  'DELETE FROM windows',
  'UPDATE windows SET at=at-1',
  "UPDATE windows SET draft_ids='[1]'",
  "UPDATE windows SET draft_ids='[2,3]'",
  'DELETE FROM excerpts WHERE draft_id=1',
  "UPDATE windows SET draft_ids='bad'",
  "UPDATE windows SET draft_ids='[2,2]'",
  'UPDATE windows SET open=0',
  'UPDATE excerpts SET late=1',
  'DELETE FROM turn_order WHERE item=0',
  'DELETE FROM turn_order WHERE item=2',
  'UPDATE turn_order SET at=at-1 WHERE item=2',
  "UPDATE turn_order SET sequence='00000000000000000002' WHERE item=2",
  ...['00000000000000000000', '3', '0000000000000000000x'].map(
    (bad) =>
      `UPDATE turn_order SET sequence='${bad}'; UPDATE turn_history SET sequence='${bad}' WHERE showing IS NULL`
  ),
  "UPDATE turn_history SET showing='{}' WHERE showing IS NULL",
  'DELETE FROM turn_history',
  'DROP TABLE turn_order',
  'DROP TABLE turn_history',
])('contradictory or missing evidence never grants an approval (%s)', async (sql) => {
  answer();
  runtime.db.exec(sql);
  await refused();
});

it('dispatch rechecks a newly created history table and never borrows another project or chat’s answer', async () => {
  answer();
  const context = await buildMissionProtocolContext();
  const dispatch = async (root: string) => {
    const result = await executeMissionProtocolTool(
      'rbook_decisions',
      { action: 'record', projectRoot: root, fromDraft: 'P2' },
      context
    );
    return result.structuredContent;
  };
  const missing = { success: false, error: { code: 'APPROVAL_REQUIRED' } };
  const other = path.join(tmp, 'foreign');
  const file = seedRbookDb(other, { projectName: 'foreign' });
  reidentifyRbookTestStore(other);
  expect(
    onStop({
      ...options(1n),
      dbPath: file,
      reply:
        'Would record: Use the first layout for the dashboard widgets.\nWould record: ' + choice,
    }).created
  ).toBe(2);
  expect(await dispatch(other)).toMatchObject(missing);
  setExternalSessionOwner('different-chat');
  expect(await dispatch(projectRoot)).toMatchObject(missing);
  setExternalSessionOwner(session);
  runtime.db.exec('ALTER TABLE turn_history RENAME TO saved_history');
  expect(await dispatch(projectRoot)).toMatchObject(missing);
  runtime.db.exec('ALTER TABLE saved_history RENAME TO turn_history');
  expect(await dispatch(projectRoot)).toMatchObject({
    success: true,
    data: { approval: { words: partial } },
  });
});

it('a marker read failure cannot validate a decision', async () => {
  answer();
  fs.mkdirSync(runtime.lossDirectory, { recursive: true });
  fs.writeFileSync(path.join(runtime.lossDirectory, 'a'.repeat(36) + '.json'), '{}');
  await expect(record()).rejects.toThrow('Invalid missed draft turn');
});

it.each([
  "INSERT INTO shown SELECT session, '[]', at+1 FROM windows",
  "INSERT INTO shown SELECT session, '[]', at FROM windows",
  "INSERT INTO shown SELECT session, '[2]', at+1 FROM windows",
  "UPDATE excerpts SET at=at+2, message='no', reply='decline', late=0, window_size=1 WHERE draft_id=1",
  "UPDATE excerpts SET message='no', reply='decline', late=0, window_size=1 WHERE draft_id=1",
])('a legacy Stop or answer ends a late prompt even when the stamps survive (%s)', async (sql) => {
  answer('yes', true);
  // v4.12 closed the window in place. Its next prompt consumed shown without writing history.
  runtime.db.exec('UPDATE windows SET open=0; ' + sql);
  await refused();
});

it('a newer answer in a different conversation cannot end this late prompt', async () => {
  answer('yes', true);
  runtime.db
    .prepare(
      'INSERT INTO excerpts (session,draft_id,at,message,reply,window_size,late) SELECT ?,draft_id,at+2,message,reply,window_size,late FROM excerpts WHERE draft_id=1'
    )
    .run(harnessSessionHash('other'));
  expect((await record()).data).toMatchObject({ approval: { words: 'yes' } });
});

describe.each([false, true])('a single question (late=%s)', (late) => {
  it.each([38, 999, 1000, 1001])(
    'the class alone cannot prove consent at length %i',
    async (length) => {
      const message = 'Should we actually retain that report?'.padEnd(length, ' ');
      onStop({
        ...options(1n),
        reply: 'Would record: ' + choice,
        now: now - (late ? 3 * 60 * 60 * 1000 : 1),
      });
      const offer = prepareOffer({ ...options(2n), message });
      expect(offer.reply).toBe('question');
      offer.commit();
      expect(runtime.db.prepare("UPDATE excerpts SET reply='other'").run().changes).toBe(1);
      const result = await rbookDecisions({ action: 'record', projectRoot, fromDraft: 'P1' });
      expect(result.error?.code).toBe('APPROVAL_REQUIRED');
    }
  );
});

it('a long nuanced answer can still link the retained words on its own turn', async () => {
  const message = 'Keep it with the monthly archive. '.repeat(32);
  onStop({ ...options(1n), reply: 'Would record: ' + choice });
  const offer = prepareOffer({ ...options(2n), message });
  expect(offer.reply).toBe('other');
  offer.commit();
  const result = await rbookDecisions({ action: 'record', projectRoot, fromDraft: 'P1' });
  expect(result.data).toMatchObject({ approval: { words: message.slice(0, 1000) } });
});

it('an earlier excerpt in the same millisecond does not invalidate a newer nuanced answer', async () => {
  answer();
  onStop({ ...options(4n), reply: 'Would record: ' + choice });
  const message = 'Keep it with the monthly archive.';
  prepareOffer({ ...options(5n), message }).commit();
  expect((await record()).data).toMatchObject({ approval: { words: message } });
});
