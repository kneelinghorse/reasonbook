// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Seed independent SQLite stores, scoped credentials and a loopback owner for upload checks.
// ABOUTME: Inspect actual message and SQLite bytes in memory and retain only counts for evidence.

import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import * as http from 'http';
import * as path from 'path';
import { CredentialStore } from '../../src/intelligence/credential-store';
import { ProjectGraphRegistry } from '../../src/intelligence/project-graph-registry';
import { LEGACY } from '../../src/intelligence/legacy-compat';
import { seedRbookDb } from './seedRbookDb';

export function seedProject(home: string, slug: string, registered = true) {
  const root = path.join(home, slug);
  const projectId = randomUUID();
  const id = randomUUID();
  const marker = randomUUID();
  const address = 'rbook://owner/' + slug;
  const dbPath = seedRbookDb(root, {
    projectId,
    slug,
    description: marker,
    ...(registered && {
      owner: 'owner',
      dashboardUsername: 'owner',
      dashboardProjectId: id,
      rbookAddress: address,
    }),
  });
  const db = new Database(dbPath);
  try {
    if (registered)
      db.exec("INSERT OR REPLACE INTO metadata VALUES ('dashboard_registered','true')");
    else db.exec("DELETE FROM metadata WHERE key='dashboard_slug'");
  } finally {
    db.close();
  }
  return { root, dbPath, projectId, id, slug, address, marker, registered };
}

export type Project = ReturnType<typeof seedProject>;

export async function configure(configDir: string, projects: Project[]) {
  const graph = await ProjectGraphRegistry.create({ configDir, ephemeralRoots: [] });
  const store = await CredentialStore.create({ configDir });
  const issuedAt = new Date().toISOString();
  const common = { issuedAt, lastUsedAt: issuedAt, label: 'fixture' };
  await store.upsertUserScopedKey('parent', { ...common, key: 'owner' });
  for (const p of projects) {
    graph.register({ project_id: p.projectId, store_path: p.root, name: p.slug });
    if (p.registered)
      await store.upsertProjectKey(p.root, {
        ...common,
        key: p.slug,
        keyId: p.id,
        parentKeyId: 'parent',
      });
  }
  return graph;
}

export function readValue(file: string, sql: string, key: string): unknown {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(sql).pluck().get(key);
  } finally {
    db.close();
  }
}

export const sync = '/api/sync/sqlite-backfill';
export const register = '/api/projects/register-new';
export const send = {
  action: 'send',
  type: 'question',
  summary: 'Received the update?',
  body: 'A deliberate message.',
  targetAddress: 'rbook://owner/beta',
};

export async function listenForUploads(
  alpha: Project,
  beta: Project,
  recovery: Project,
  fresh: Project
) {
  const projects = [alpha, beta, recovery, fresh];
  const violations = ['blockedMarkerHits', 'blockedProbes', 'blockedUploads', 'unexpectedRequests'];
  const counts: Record<string, number> = Object.fromEntries(violations.map((key) => [key, 0]));
  const blocked = new Set<Project>();
  const sendId = randomUUID();
  const inboxId = randomUUID();
  const writtenWhileOff = randomUUID();
  const writtenAfter = randomUUID();
  const count = (key: string) => counts[key] ?? 0;
  let requests = 0;
  const increment = (key: string) => {
    counts[key] = count(key) + 1;
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    const endpoint = url.pathname;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    requests++;
    const key = projects.find((p) => req.headers.authorization === 'Bearer ' + p.slug);
    const headers = req.url + JSON.stringify(req.rawHeaders);
    const contains = (marker: string) => body.includes(marker) || headers.includes(marker);
    for (const p of blocked) {
      if (contains(p.marker) || (p === alpha && contains(writtenWhileOff)))
        increment('blockedMarkerHits');
      if (key === p && endpoint === '/api/projects/me') increment('blockedProbes');
    }
    const ok = (data: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
    };
    if (endpoint === '/api/sync/status' && req.method === 'GET') {
      const selected = projects.find((p) => p.slug === url.searchParams.get('projectSlug'));
      if (selected && (!key || key === selected)) {
        increment(endpoint + ' ' + selected.slug);
        return ok({ lastSyncAt: null });
      }
    }
    if (
      req.method === 'GET' &&
      (endpoint === '/api/projects/me' || endpoint === '/api/projects/directory/public')
    ) {
      increment(endpoint + ' ' + (key?.slug ?? 'owner'));
      return ok({
        user: { id: 'owner-id', username: 'owner' },
        projects: projects
          .filter((p) => p.registered)
          .map(({ slug, id, address }) => ({
            id,
            slug,
            name: slug,
            owner: 'owner',
            address,
            isOwner: true,
          })),
      });
    }
    if (
      endpoint === '/api/messages/resolve' &&
      req.method === 'GET' &&
      key === alpha &&
      url.searchParams.get('address') === LEGACY.addressScheme + 'owner/beta'
    ) {
      increment(endpoint);
      return ok({
        resolved: { projectId: beta.id, projectSlug: beta.slug, projectName: beta.slug },
      });
    }
    if (endpoint === '/api/messages' && key === alpha) {
      if (req.method === 'POST') {
        const data = JSON.parse(body.toString());
        if (
          data.senderProjectId === alpha.id &&
          data.senderAddress === LEGACY.addressScheme + 'owner/alpha' &&
          data.targetAddress === LEGACY.addressScheme + 'owner/beta' &&
          data.body === send.body &&
          data.type === send.type &&
          data.summary === send.summary
        ) {
          increment('POST ' + endpoint);
          return ok({ messageId: sendId, status: 'pending' });
        }
      } else if (req.method === 'GET' && url.searchParams.get('tab') === 'inbox') {
        increment('GET ' + endpoint);
        return ok({
          messages: [
            {
              id: inboxId,
              senderProjectId: beta.id,
              senderProject: 'beta',
              targetProjectId: alpha.id,
              summary: 'Received it.',
              type: 'status_update',
              status: 'pending',
              createdAt: new Date().toISOString(),
            },
          ],
          unreadCount: 1,
          totalCount: 1,
        });
      }
    }
    if (req.method === 'POST' && (endpoint === sync || endpoint === register)) {
      const slug = /name="(?:projectSlug|projectName)"\r\n\r\n([^\r]+)/.exec(body.toString())?.[1];
      const p = projects.find((item) => item.slug === slug);
      if (
        p &&
        (endpoint === register ? p === fresh && !p.registered : p.registered) &&
        body.includes('SQLite format 3') &&
        body.includes(p.marker) &&
        projects.every((other) => other === p || !body.includes(other.marker)) &&
        (p === fresh ? req.headers.authorization === 'Bearer owner' : p === key)
      ) {
        increment(endpoint + ' ' + p.slug);
        if (blocked.has(p)) increment('blockedUploads');
        if (endpoint === register) {
          fresh.registered = true;
          return ok({
            projectId: fresh.id,
            slug: fresh.slug,
            reregistered: false,
            backfill: { counts: {} },
          });
        }
        if (p === alpha && body.includes(writtenWhileOff)) {
          increment('uploadedAfterRestore');
          if (body.includes(writtenAfter)) increment('oldAndNewTogether');
        }
        return ok({ counts: {}, errors: [], durationMs: 1 });
      }
    }
    increment('unexpectedRequests');
    increment(endpoint + ' ' + (key?.slug ?? 'owner'));
    res.writeHead(400).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
    sendId,
    inboxId,
    writtenWhileOff,
    writtenAfter,
    counts,
    count,
    blocked,
    requests: () => requests,
    verify() {
      for (const key of violations) assert.equal(count(key), 0, key + JSON.stringify(counts));
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
