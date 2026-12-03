// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Checks the experimental keyword configuration against real SQLite FTS5 and vector stores.
// ABOUTME: Keeps deployed defaults and the vector candidate pool independent of the experiment.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EMBEDDING_DIM } from '../../../src/intelligence/embedding-pipeline';
import { RbookDatabaseClient } from '../../../src/tools/rbook/client';
import { HybridRetriever } from '../../../src/tools/rbook/fts5-retriever';
import { ensureRecordLinks, materializeRecordLinks } from '../../../src/tools/rbook/record-links';
import { ensureVectorStorage } from '../../../src/tools/rbook/schema-migrations';
import { seedRbookDb } from '../../helpers/seedRbookDb';

let root: string;
let client: RbookDatabaseClient;
let now: number;

beforeEach(async () => {
  now = Date.now();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rbook-keyword-tuning-'));
  const dbPath = seedRbookDb(root, { projectId: 'keyword-tuning' });
  const result = await RbookDatabaseClient.create({ dbPath, registerProject: false });
  if (!result.success || !result.data) throw new Error('Cannot open keyword tuning fixture');
  client = result.data;
  ensureVectorStorage(client);
});

afterEach(() => {
  jest.restoreAllMocks();
  client?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function decision(text: string, ageDays = 0): number {
  const created = new Date(now - ageDays * 86_400_000).toISOString();
  const result = client.execute(
    'INSERT INTO strategic_decisions (decision_text, created_at, status) VALUES (?, ?, ?)',
    [text, created, 'active']
  );
  if (!result.success || !result.data) throw new Error('Cannot insert tuning fixture decision');
  return Number(result.data.lastInsertRowid);
}

function keywordOnly(): HybridRetriever {
  const retriever = new HybridRetriever(client);
  jest
    .spyOn(retriever as unknown as { embedQuery: () => Promise<null> }, 'embedQuery')
    .mockResolvedValue(null);
  return retriever;
}

const absentWords = Array.from({ length: 15 }, (_, index) => `absentword${index}`).join(' ');

it('selects among the phrases that occur, rarest first, with ties in query order', async () => {
  // Why it matters: a slot spent on a word no record holds can match nothing, so 4.15.0's
  // "rarest including zero" rule emptied long queries in small records (s114-m01).
  const common = [decision('sharedterm red'), decision('sharedterm blue')];
  const phrase = decision('A rain proof shelter.');
  const apart = decision('Keep rain away from the external proof.');
  const singles = Array.from({ length: 16 }, (_, index) => decision(`Only single${index} here.`));
  const single = (index: number): string => `single${index}`;
  const retriever = keywordOnly();
  const first = {
    limit: 20,
    recencyWeight: 0,
    keywordTuning: { keywordCap: 16, keywordSelection: 'first' } as const,
  };
  const rare = {
    ...first,
    keywordTuning: { ...first.keywordTuning, keywordSelection: 'rarest' } as const,
  };
  const found = async (query: string, options: typeof first | typeof rare): Promise<number[]> =>
    (await retriever.search(query, options)).map(({ id }) => Number(id)).sort((a, b) => a - b);

  // Fifteen absent words, then 18 that occur: sharedterm in two records, and the rain-proof
  // phrase and sixteen single words in one record each. Sixteen slots, seventeen one-record terms.
  const ordered = Array.from({ length: 16 }, (_, index) => single(index));
  const query = `${absentWords} sharedterm rain-proof ${ordered.join(' ')}`;
  expect(await found(query, first)).toEqual(common);
  // The absent words take no slot. The commoner sharedterm and the last tied term lose theirs,
  // and rain-proof is counted as the phrase SQLite ranks, not as its two words.
  expect(await found(query, rare)).toEqual([phrase, ...singles.slice(0, 15)]);

  // Moving the last single to the front of the ties moves the lost slot to the new last one.
  const reordered = `${absentWords} sharedterm ${single(15)} rain-proof ${ordered.slice(0, 15).join(' ')}`;
  expect(await found(reordered, rare)).toEqual([phrase, ...singles.slice(0, 14), singles[15]]);
  expect(await found(reordered, rare)).not.toContain(apart);
});

it('pools five times the limit by default, the width that kept every store at top five', async () => {
  // s114-m01: a ten-times pool lets a citation neighbour ranked below 25 by keyword into the top
  // five. With the live-term rule that cost one store top-five recall against the build before
  // sprint 113 (-0.0769 [-0.1538, -0.0096] over 52 units), so the store guard refused it and
  // the five-times pool shipped. Here a fresh row ranked sixth by BM25 stays outside a
  // one-result search's pool; a caller that asks for ten times gets it.
  const old = Array.from({ length: 5 }, () => decision('manifest manifest manifest', 365));
  const fresh = decision('Keep the manifest stable during signed release publication.');
  const retriever = keywordOnly();
  const base = { limit: 1, recencyWeight: 1 };
  const wider = { ...base, keywordTuning: { poolMultiplier: 10 } as const };

  expect(old).toContain((await retriever.search('manifest', base))[0].id);
  expect((await retriever.search('manifest', wider)).map(({ id }) => id)).toEqual([fresh]);
});

it('pools no fewer than five times the limit: a fresh row ranked fifth by BM25 is still found', async () => {
  // The other side of the default. Four rows outrank the fresh one on keywords, so a pool narrower
  // than five times the limit would cut it before recency could prefer it.
  Array.from({ length: 4 }, () => decision('manifest manifest manifest', 365));
  const fresh = decision('Keep the manifest stable during signed release publication.');

  const results = await keywordOnly().search('manifest', { limit: 1, recencyWeight: 1 });
  expect(results.map(({ id }) => id)).toEqual([fresh]);
});

it('counts a term in the table it searches, so a learning or a mission keeps its own words', async () => {
  // Sixteen words that only decisions hold fill a cap of 16. Counted in the decisions index, a
  // word that only a learning or only a mission holds would look absent and lose its slot.
  const onlyDecisions = Array.from({ length: 16 }, (_, index) => `decisionword${index}`);
  for (const word of onlyDecisions) decision(`A decision about ${word}.`);
  const created = new Date(now).toISOString();
  const learning = client.execute(
    'INSERT INTO learnings (content, created_at, status) VALUES (?, ?, ?)',
    ['A lesson about learningword.', created, 'active']
  );
  const mission = client.execute(
    'INSERT INTO missions (id, name, status, objective) VALUES (?, ?, ?, ?)',
    ['m-own-words', 'Own words', 'Queued', 'An objective about missionword.']
  );
  expect(learning.success && mission.success).toBe(true);
  const query = `${onlyDecisions.join(' ')} learningword missionword`;
  const rare = {
    recencyWeight: 0,
    keywordTuning: { keywordCap: 16, keywordSelection: 'rarest' } as const,
  };
  const retriever = keywordOnly();

  const learnings = await retriever.search(query, { ...rare, types: ['learning'] });
  expect(learnings.map(({ id }) => id)).toEqual([Number(learning.data?.lastInsertRowid)]);
  const missions = await retriever.search(query, { ...rare, types: ['mission'] });
  expect(missions.map(({ id }) => id)).toEqual(['m-own-words']);
});

it('widening the keyword pool keeps the existing vector pool in hybrid search', async () => {
  function putVector(id: number, cosine: number): Float32Array {
    const values = new Float32Array(EMBEDDING_DIM);
    values[0] = cosine;
    values[1] = Math.sqrt(1 - cosine ** 2);
    expect(
      client.execute('INSERT INTO decisions_vec (decision_id, embedding) VALUES (?, ?)', [
        BigInt(id),
        Buffer.from(values.buffer),
      ]).success
    ).toBe(true);
    return values;
  }

  const old = Array.from({ length: 5 }, (_, index) => {
    const id = decision(`Historical selection ${index}`, 365);
    putVector(id, 1 - index * 0.1);
    return id;
  });
  putVector(decision('Fresh and unrelated.'), 0);
  const queryVec = new Float32Array(EMBEDDING_DIM);
  queryVec[0] = 1;
  const retriever = new HybridRetriever(client, { embedder: async () => queryVec });
  const base = { limit: 1, recencyWeight: 1 };
  const expanded = { ...base, keywordTuning: { poolMultiplier: 20 } as const };

  const initial = (await retriever.search('absentword', base))[0];
  expect(old).toContain(initial.id);
  expect((await retriever.search('absentword', expanded)).map(({ id }) => id)).toEqual([
    initial.id,
  ]);
});

it('defaults to BM25 rank ten for a first-seed citation-only hit and preserves rank 32 on request', async () => {
  expect(ensureRecordLinks(client).ready).toBe(true);
  const neighbor = decision('Maintain a historical copper conductor.', 30);
  const seed = decision(`Quartz primer follows decision #${neighbor}.`);
  expect(materializeRecordLinks(client, 'decision', seed).success).toBe(true);
  const retriever = keywordOnly();
  const base = { citationRecall: true, recencyWeight: 0 };
  const legacy = { ...base, keywordTuning: { citationRankCap: 32 } as const };
  const legacyNeighbor = (await retriever.search('quartz primer', legacy)).find(
    ({ id }) => id === neighbor
  );
  expect(legacyNeighbor?.rrfScore).toBeCloseTo(1 / 62, 12);
  const defaultNeighbor = (await retriever.search('quartz primer', base)).find(
    ({ id }) => id === neighbor
  );
  expect(defaultNeighbor).toMatchObject({
    bm25Score: 0,
    rrfScore: 1 / 40,
  });
});

// Fewer live terms than the cap is a legal answer, so a short list no longer shows a broken read.
// What must still fail loud is a read that did not count every query term: silently dropping the
// uncounted ones would look exactly like words that occur nowhere.
it.each([
  ['failed', (): unknown => ({ success: false, error: { code: 'DB_QUERY_FAILED', message: 'x' } })],
  ['short by one term', (rows: unknown[]): unknown => ({ success: true, data: rows.slice(1) })],
  [
    'without a count',
    (rows: Array<Record<string, unknown>>): unknown => ({
      success: true,
      data: rows.map((row, index) => (index ? row : { ...row, documents: null })),
    }),
  ],
])(
  'reports a frequency read that %s, and only when rarest selection needs it',
  async (_name, broken) => {
    const target = decision('A reliable manifest fixture.');
    const retriever = keywordOnly();
    const original = client.getMany.bind(client);
    jest.spyOn(client, 'getMany').mockImplementation((sql, params) => {
      if (!sql.includes('terms.value')) return original(sql, params);
      return (broken as (rows: unknown[]) => never)(original(sql, params).data ?? []);
    });
    const query = `${absentWords} manifest anotherword`;
    const first = {
      recencyWeight: 0,
      keywordTuning: { keywordCap: 16, keywordSelection: 'first' } as const,
    };
    expect((await retriever.search(query, first)).map(({ id }) => id)).toEqual([target]);
    // A query within the cap keeps every term and never reads frequencies, under the defaults too.
    expect(
      (await retriever.search('reliable manifest', { recencyWeight: 0 })).map(({ id }) => id)
    ).toEqual([target]);
    const rare = {
      ...first,
      keywordTuning: { keywordCap: 16, keywordSelection: 'rarest' } as const,
    };
    await expect(retriever.search(query, rare)).rejects.toThrow(/document frequency/i);
  }
);
