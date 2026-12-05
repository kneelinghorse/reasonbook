// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Writes harmless canaries through the same default paths that can reach an operator's home.
// ABOUTME: The outer Jest probe checks the guard's diagnosis and real-home isolation.
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, Server } from '@modelcontextprotocol/server';
import { spawnSync } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { buildMissionProtocolContext, registerToolHandlers } from '../../../src/index';
import { CredentialStore } from '../../../src/intelligence/credential-store';

const now = new Date().toISOString();
const sample = { key: 'fixture-credential', label: 'probe', issuedAt: now, lastUsedAt: now };

it('writes credentials with the config variable unset', async () => {
  delete process.env.RBOOK_CONFIG_DIR;
  // The guard must detect filesystem residue independently from what the test reports.
  const store = await CredentialStore.create();
  await store.upsertUserScopedKey('probe', sample);
  expect(fs.existsSync(store.path)).toBe(true);
});

it('writes credentials through registered rbook_auth', async () => {
  delete process.env.RBOOK_CONFIG_DIR;
  const dashboard = http.createServer((request, response) => {
    if (request.url !== '/api/auth/device/token') {
      response.writeHead(404).end();
      return;
    }
    response.end(JSON.stringify({ key: sample.key, keyId: 'probe', label: sample.label }));
  });
  const server = new Server({ name: 'probe', version: '1' }, { capabilities: { tools: {} } });
  const client = new Client({ name: 'probe', version: '1' });
  const url = process.env.RBOOK_DASHBOARD_URL;
  try {
    dashboard.listen(0, '127.0.0.1');
    await once(dashboard, 'listening');
    const address = dashboard.address();
    if (!address || typeof address === 'string') throw new Error('Probe requires a loopback port');
    process.env.RBOOK_DASHBOARD_URL = `http://127.0.0.1:${address.port}`;
    registerToolHandlers(await buildMissionProtocolContext(), server);
    const [caller, handler] = InMemoryTransport.createLinkedPair();
    await server.connect(handler);
    await client.connect(caller);
    const answer = await client.callTool({
      name: 'rbook_auth',
      arguments: {
        action: 'login_complete',
        deviceCode: 'probe',
        pollIntervalSeconds: 1,
        maxWaitSeconds: 4,
      },
    });
    expect(answer.structuredContent).toMatchObject({ success: true, data: { keyId: 'probe' } });
    expect(fs.existsSync(CredentialStore.getInstance().path)).toBe(true);
  } finally {
    if (url === undefined) delete process.env.RBOOK_DASHBOARD_URL;
    else process.env.RBOOK_DASHBOARD_URL = url;
    await client.close();
    await server.close();
    dashboard.close();
  }
});

it.each(['implicit', 'spread'])('catches writes from a child using %s env', (kind) => {
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      "const fs = require('node:fs'); const home = require('node:os').homedir();" +
        "fs.writeFileSync(require('node:path').join(home, '.npmrc'), 'fixture setting');",
    ],
    {
      encoding: 'utf8',
      ...(kind === 'spread' && { env: { ...process.env } }),
    }
  );
  expect({ code: child.status, stderr: child.stderr }).toEqual({ code: 0, stderr: '' });
});

it('lets a test and its child use explicit scratch folders', async () => {
  delete process.env.RBOOK_CONFIG_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'explicit-home-'));
  try {
    const store = await CredentialStore.create({ configDir: root });
    await store.upsertUserScopedKey('probe', sample);
    expect(fs.existsSync(store.path)).toBe(true);
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    const child = spawnSync(process.execPath, ['-p', "require('node:os').homedir()"], {
      env: { ...process.env },
      encoding: 'utf8',
    });
    expect(child.stdout.trim()).toBe(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

afterAll(() => {
  if (process.env.JEST_HOME_PROBE_CASE === 'afterAll') {
    fs.writeFileSync(path.join(os.homedir(), '.npmrc'), 'late fixture setting');
  }
});
