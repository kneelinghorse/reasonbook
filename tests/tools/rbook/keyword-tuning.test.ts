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

it('selects the rarest FTS phrases, including zero frequencies and original-order ties', async () => {
  const common = [decision('sharedterm red'), decision('sharedterm blue')];
  const phrase = decision('A rain proof shelter.');
  decision('Keep rain away from the external proof.');
  const tied = decision('Build eventual capacity.');
  const retriever = keywordOnly();
  const first = {
    recencyWeight: 0,
    keywordTuning: { keywordCap: 16, keywordSelection: 'first' } as const,
  };
  const rare = {
    ...first,
    keywordTuning: { ...first.keywordTuning, keywordSelection: 'rarest' } as const,
  };

  const query = `${absentWords} sharedterm rain-proof eventual`;
  expect((await retriever.search(query, first)).map(({ id }) => id)).toEqual(common);
  expect((await retriever.search(query, rare)).map(({ id }) => id)).toEqual([phrase]);
  expect(
    (await retriever.search(`${absentWords} sharedterm eventual rain-proof`, rare)).map(
      ({ id }) => id
    )
  ).toEqual([tied]);
});

it('widening the keyword pool can admit a fresh result ranked sixth by BM25', async () => {
  const old = Array.from({ length: 5 }, () => decision('manifest manifest manifest', 365));
  const fresh = decision('Keep the manifest stable during signed release publication.');
  const retriever = keywordOnly();
  const base = { limit: 1, recencyWeight: 1 };
  const legacy = { ...base, keywordTuning: { poolMultiplier: 5 } as const };

  expect(old).toContain((await retriever.search('manifest', legacy))[0].id);
  expect((await retriever.search('manifest', base)).map(({ id }) => id)).toEqual([fresh]);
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

it('reports an unavailable frequency read only when rarest selection needs it', async () => {
  const target = decision('A reliable manifest fixture.');
  const retriever = keywordOnly();
  const original = client.getMany.bind(client);
  jest.spyOn(client, 'getMany').mockImplementation((sql, params) => {
    if (sql.includes('terms.value'))
      return {
        success: false,
        error: { code: 'DB_QUERY_FAILED', message: 'fixture frequency failure' },
      };
    return original(sql, params);
  });
  const query = `${absentWords} manifest anotherword`;
  const first = {
    recencyWeight: 0,
    keywordTuning: { keywordCap: 16, keywordSelection: 'first' } as const,
  };
  expect((await retriever.search(query, first)).map(({ id }) => id)).toEqual([target]);
  const rare = {
    ...first,
    keywordTuning: { keywordCap: 16, keywordSelection: 'rarest' } as const,
  };
  await expect(retriever.search(query, rare)).rejects.toThrow(/document frequency/i);
});
