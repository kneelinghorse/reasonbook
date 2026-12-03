// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Mission start shows a decision although most of a long mission text matches no record.
// ABOUTME: The positive fire runs on a backup of the live store; a seeded twin runs in the mirror.

import { afterEach, describe, expect, it } from '@jest/globals';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { setEmbedderForTesting } from '../../../src/intelligence/embedding-pipeline';
import { RbookDetector } from '../../../src/intelligence/rbook-detector';
import { FTS_MAX_KEYWORDS } from '../../../src/tools/rbook/fts5-retriever';
import { extractKeywords } from '../../../src/tools/rbook/keyword-extraction';
import { rbookDecisions } from '../../../src/tools/rbook/rbook-decisions';
import { rbookMission } from '../../../src/tools/rbook/rbook-mission';
import { rbookMissionTransition } from '../../../src/tools/rbook/rbook-mission-transition';
import { requiresPrivateEvidence } from '../../helpers/public-mirror';
import { reidentifyRbookTestStore, seedRbookDb } from '../../helpers/seedRbookDb';

const PRIVATE = requiresPrivateEvidence({
  reason:
    "The live-term rule's positive fire needs a temporary SQLite backup of the live project store, whose real schema, FTS index and record size it reads.",
  paths: { liveDb: 'rbook/db/rbook.sqlite' },
});

let tmp: string | undefined;
const savedConfig = process.env.RBOOK_CONFIG_DIR;

afterEach(() => {
  setEmbedderForTesting(null);
  if (savedConfig === undefined) delete process.env.RBOOK_CONFIG_DIR;
  else process.env.RBOOK_CONFIG_DIR = savedConfig;
  RbookDetector.resetInstance();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function scratchProject(): { projectRoot: string; dbPath: string } {
  // The rule under test is the keyword arm's. With an embedding model loaded the vector arm could
  // find the decision by itself and hide a broken selection, so no model answers here.
  setEmbedderForTesting(async () => {
    throw new Error('no embedder in this test');
  });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-live-terms-'));
  const projectRoot = path.join(tmp, 'project');
  process.env.RBOOK_CONFIG_DIR = path.join(tmp, 'config');
  return { projectRoot, dbPath: path.join(projectRoot, 'rbook/db/rbook.sqlite') };
}

/**
 * A mission whose text is mostly words no record holds, and one decision that shares two words
 * with it (mission start drops a decision that shares fewer). 4.15.0 counted the absent words as
 * the rarest and gave them all 64 keyword slots, so mission start showed nothing (s114-m01).
 * Everything goes through the tools' own dispatch: record, add, start.
 */
async function startMissionOverAbsentWords(
  projectRoot: string,
  dbPath: string
): Promise<{ decisionId: number; shown: number[] }> {
  // Random words, so neither the shared pair nor an absent word can already be in a real record.
  const word = (): string => `w${randomBytes(8).toString('hex')}`;
  const shared = [word(), word()];
  const absent = Array.from({ length: FTS_MAX_KEYWORDS + 6 }, word);
  const objective = `${absent.join(' ')} ${shared.join(' ')}`;
  expect(extractKeywords(objective)).toHaveLength(absent.length + shared.length);

  const recorded = await rbookDecisions({
    action: 'record',
    content: `Route ${shared[0]} through ${shared[1]}.`,
    projectRoot,
  });
  expect(recorded.success).toBe(true);
  const decisionId = Number((recorded.data as { decisionId: number }).decisionId);
  expect(Number.isSafeInteger(decisionId)).toBe(true);

  // The fixture's own claims, read from the index the retriever will read: each shared word is in
  // the new decision alone, and enough absent words exist to fill every slot under the old rule.
  const db = new Database(dbPath, { readonly: true });
  try {
    const documents = db
      .prepare('SELECT COUNT(*) FROM decisions_fts WHERE decisions_fts MATCH ?')
      .pluck();
    expect(shared.map((term) => documents.get(`"${term}"`))).toEqual([1, 1]);
    expect(absent.filter((term) => documents.get(`"${term}"`) === 0).length).toBeGreaterThanOrEqual(
      FTS_MAX_KEYWORDS
    );
  } finally {
    db.close();
  }

  const missionId = `live-terms-${randomBytes(4).toString('hex')}`;
  const added = await rbookMission({
    action: 'add',
    missionId,
    name: 'A long objective in words no record holds',
    objective,
    sprintId: null,
    projectRoot,
  });
  expect(added.success).toBe(true);
  const started = await rbookMissionTransition({ action: 'start', missionId, projectRoot });
  expect(started.success).toBe(true);
  const relevant = (started.data as { relevantDecisions?: Array<{ id: number }> })
    .relevantDecisions;
  return { decisionId, shown: (relevant ?? []).map(({ id }) => id) };
}

PRIVATE.describe('the live-term rule at mission start, on a copy of the live store', () => {
  it('shows the one decision a long mission text names, whatever else the text says', async () => {
    const { projectRoot, dbPath } = scratchProject();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const live = new Database(PRIVATE.paths.liveDb, { readonly: true });
    try {
      await live.backup(dbPath);
    } finally {
      live.close();
    }
    reidentifyRbookTestStore(projectRoot);

    const { decisionId, shown } = await startMissionOverAbsentWords(projectRoot, dbPath);
    expect(shown).toEqual([decisionId]);
  }, 120_000);
});

describe('the live-term rule at mission start, on a seeded store', () => {
  // The mirror's twin of the fire above: the same calls on the seed schema. It is not the
  // real-store fire, because a seeded store has neither the live schema nor a real record's size.
  it('shows the one decision a long mission text names', async () => {
    const { projectRoot } = scratchProject();
    const dbPath = seedRbookDb(projectRoot, { projectName: 'live terms twin' });
    reidentifyRbookTestStore(projectRoot);

    const { decisionId, shown } = await startMissionOverAbsentWords(projectRoot, dbPath);
    expect(shown).toEqual([decisionId]);
  });
});
