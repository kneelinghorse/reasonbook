// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Checks the close census through its output and exit codes using a scratch home and Git checkout.
// ABOUTME: Process-table fixtures distinguish executable slots from ordinary arguments without signalling a process.
import { execFileSync, spawn, spawnSync } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';

const { main } = require('../../scripts/close-leftovers');

let fixture: string;
let checkout: string;
let temp: string;
let home: string;

beforeEach(() => {
  fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'close-leftovers-test-')));
  checkout = path.join(fixture, 'checkout');
  temp = path.join(fixture, 'temp');
  home = path.join(fixture, 'home');
  for (const folder of [checkout, temp, home]) fs.mkdirSync(folder);
  execFileSync('git', ['init', '--quiet', checkout]);
});

afterEach(() => fs.rmSync(fixture, { recursive: true, force: true }));

function run(processLines: string[] = [], args: string[] = [], overrides = {}) {
  let stdout = '';
  const argumentsByPid = new Map(
    processLines.map((line) => {
      const [pid, ...words] = line.trim().split(/\s+/);
      return [Number(pid), words];
    })
  );
  const exitCode = main(args, {
    checkout,
    roots: [temp],
    home,
    readProcessTable: () =>
      [...argumentsByPid].map(([pid, [program]]) => `${pid} ${program}`).join('\n'),
    readArguments: (pids: number[]) =>
      new Map(
        pids.flatMap((pid) => (argumentsByPid.has(pid) ? [[pid, argumentsByPid.get(pid)]] : []))
      ),
    write: (chunk: string) => (stdout += chunk),
    ...overrides,
  });
  return { exitCode, stdout, report: JSON.parse(stdout) };
}

function versionFolder(version: string) {
  return path.join(home, '.codex', 'plugins', 'cache', 'reasonbook', 'reasonbook', version);
}

it('exits zero for an empty census', () => {
  expect(run()).toMatchObject({
    exitCode: 0,
    report: {
      tempEntries: [],
      processes: [],
      staleHooks: [],
      npmAuthTokenLines: 0,
      unavailable: [],
    },
  });
});

it('lists tracked and branded prefix matches without exposing unknown paths, argv or token values', () => {
  const source = path.join(checkout, 'temps.js');
  fs.writeFileSync(source, "fs.mkdtempSync(path.join(os.tmpdir(), 'new-tracked-prefix-'));\n");
  fs.writeFileSync(
    path.join(checkout, 'temps.sh'),
    'mktemp -d "${TMPDIR:-/tmp}/shell-known.XXXXXX"\n'
  );
  execFileSync('git', ['-C', checkout, 'add', 'temps.js', 'temps.sh']);
  fs.writeFileSync(path.join(checkout, 'untracked.js'), "fs.mkdtempSync('untracked-prefix-');\n");
  const names = [
    'rbook-private-project-name',
    'new-tracked-prefix-private-text',
    'shell-known.private-text',
    'untracked-prefix-ignored',
    'unrelated-name',
  ];
  for (const name of names) fs.mkdirSync(path.join(temp, name));
  const npmrc = path.join(home, '.npmrc');
  fs.writeFileSync(
    npmrc,
    '; _authToken=comment\n//registry.npmjs.org/:_authToken=sensitive-value\n_authToken = other-secret\n'
  );
  const scratchScript = path.join(temp, 'private-worker.js');
  const result = run([
    `  100 node ${scratchScript} raw-secret-argument`,
    `  101 node /ordinary/inspect.js ${scratchScript}`,
    `  102 python ${scratchScript}`,
    `  103 node --import ${scratchScript} /ordinary/inspect.js`,
  ]);
  expect(result).toMatchObject({
    exitCode: 1,
    report: {
      tempEntries: [
        { classification: 'prefix match, owner unknown', prefix: 'new-tracked-prefix-' },
        { classification: 'prefix match, owner unknown', prefix: 'rbook-' },
        { classification: 'prefix match, owner unknown', prefix: 'shell-known.' },
      ],
      processes: [100, 103].map((pid) => ({
        pid,
        classification: 'node script under a temp root',
      })),
      npmAuthTokenLines: 2,
    },
  });
  expect(result.stdout).not.toMatch(
    /private-project|private-text|ignored|private-worker|secret|sensitive/
  );
  expect(fs.readdirSync(temp).sort()).toEqual(names.sort());
  expect(fs.existsSync(npmrc)).toBe(true);
});

it('exposes only the paths of validated run directories and uses the process census for owner status', () => {
  const live = path.join(temp, 'rbook-jest-run-111-LIVE');
  const absent = path.join(temp, 'rbook-jest-run-222-DEAD');
  const invalid = path.join(temp, 'rbook-jest-run-333-BAD');
  for (const [folder, pid] of [
    [live, 111],
    [absent, 222],
    [invalid, 444],
  ] as const) {
    fs.mkdirSync(folder, { mode: 0o700 });
    fs.writeFileSync(
      path.join(folder, 'owner.json'),
      JSON.stringify({ pid, startedAt: Date.now() - 1000, checkout }),
      { mode: 0o600 }
    );
  }
  const migrate = `reasonbook-migration-locks-${process.getuid?.() ?? os.userInfo().username}`;
  fs.mkdirSync(path.join(temp, migrate));
  const result = run(['111 sleep 999']);
  expect(result.report.tempEntries).toEqual([
    {
      root: 1,
      classification: 'verified run folder',
      path: live,
      ownerPid: 111,
      ownerState: 'pid present',
    },
    {
      root: 1,
      classification: 'verified run folder',
      path: absent,
      ownerPid: 222,
      ownerState: 'pid absent',
    },
    { root: 1, classification: 'prefix match, owner unknown', prefix: 'rbook-jest-run-' },
    { root: 1, classification: 'product state', prefix: 'reasonbook-migration-locks-' },
  ]);
  expect(result.stdout).not.toContain(invalid);
  expect(fs.existsSync(live) && fs.existsSync(absent) && fs.existsSync(invalid)).toBe(true);
});

it('deduplicates aliases of the same temporary root and recognizes a script run through its alias', () => {
  const alias = path.join(fixture, 'temp-alias');
  fs.symlinkSync(temp, alias);
  fs.mkdirSync(path.join(temp, 'rbook-unknown'));
  const result = run([`301 node ${path.join(alias, 'worker.js')}`], [], { roots: [temp, alias] });
  expect(result.report.tempEntries).toEqual([
    { root: 1, classification: 'prefix match, owner unknown', prefix: 'rbook-' },
  ]);
  expect(result.report.processes).toEqual([
    { pid: 301, classification: 'node script under a temp root' },
  ]);
  expect(result.stdout).not.toContain(alias);
});

it('limits stale mode to actual Reasonbook script and preload slots in removed version folders', () => {
  const removed = versionFolder('4.12.0');
  const present = versionFolder('4.13.0');
  const partial = versionFolder('4.14.0');
  const goneHook = path.join(removed, 'hooks/run.mjs');
  const presentHook = path.join(present, 'hooks/run.mjs');
  const partialHook = path.join(partial, 'hooks/run.mjs');
  // Migrate treats a missing entry directory as stale, even if the version root survives.
  fs.mkdirSync(path.dirname(presentHook), { recursive: true });
  fs.mkdirSync(partial, { recursive: true });
  const result = run(
    [
      `401 /bin/node ${goneHook} hook secret-script-arg`,
      `402 node --require=${goneHook} /ordinary/inspect.js`,
      `403 node --import ${goneHook} /ordinary/inspect.js`,
      `404 node ${presentHook}`,
      `405 node /ordinary/inspect.js ${goneHook}`,
      `406 node /ordinary/inspect.js --require ${goneHook}`,
      `407 node -e ${goneHook}`,
      `408 node --unrecognized-flag ${goneHook}`,
      `409 sh -c node ${goneHook}`,
      `410 node /ordinary/spaced path.js ${goneHook}`,
      `411 node -- ${goneHook} hook`,
      `412 node --require=${goneHook} --unknown-flag /ordinary/inspect.js`,
      `413 node ${goneHook.replace('/reasonbook/reasonbook/', '/other/other/')}`,
      `414 node ${goneHook.replace('/cache/', '/cache/nested/plugins/cache/')}`,
      `415 node ${partialHook}`,
    ],
    ['--stale-hooks'],
    {
      // Stale-only mode must still work without Git, a temp root or a readable .npmrc.
      checkout: path.join(fixture, 'missing-checkout'),
      roots: [path.join(fixture, 'missing-root')],
    }
  );
  expect(result.exitCode).toBe(1);
  expect(result.report.staleHooks).toEqual(
    [401, 402, 403, 411, 415].map((pid) => ({
      pid,
      classification: 'removed Reasonbook plugin folder',
      path: path.join(pid === 415 ? partial : removed, 'hooks'),
    }))
  );
  expect(result.report).toEqual({ staleHooks: result.report.staleHooks, unavailable: [] });
  expect(result.stdout).not.toMatch(/secret-script-arg|inspect\.js|4\.13\.0/);
});

it('recognizes a /tmp launcher when /tmp and the inspected system root resolve to the same directory', () => {
  const realpath = fs.realpathSync.bind(fs);
  const resolve = jest
    .spyOn(fs, 'realpathSync')
    .mockImplementation((file, options) =>
      file === '/tmp' || file === '/private/tmp' ? temp : realpath(file, options)
    );
  try {
    const result = run(['302 node /tmp/private-worker.js'], [], { roots: ['/private/tmp'] });
    expect(result.report.processes).toEqual([
      { pid: 302, classification: 'node script under a temp root' },
    ]);
    expect(result.stdout).not.toContain('private-worker.js');
  } finally {
    resolve.mockRestore();
  }
});

it('distinguishes two live launchers that flatten to the same ps command', async () => {
  const version = versionFolder('4.16.0');
  const slot = path.join(version, 'hooks', 'run.mjs');
  const joined = `${slot} ordinary.mjs`;
  fs.mkdirSync(path.dirname(slot), { recursive: true });
  for (const file of [slot, joined]) {
    fs.writeFileSync(
      file,
      "process.stdin.resume(); process.stdout.write('ready'); setTimeout(() => process.exit(0), 20000).unref();"
    );
  }
  const children = [[slot, 'ordinary.mjs'], [joined]].map((argv) =>
    spawn(process.execPath, argv, { stdio: ['pipe', 'pipe', 'pipe'] })
  );
  const exited = children.map((child) => once(child, 'exit'));
  const ready = children.map((child) =>
    Promise.race([
      once(child.stdout, 'data'),
      once(child, 'exit').then(() => {
        throw new Error('Expected a scratch launcher to stay running');
      }),
    ])
  );
  try {
    await Promise.all(ready);
    fs.rmSync(version, { recursive: true });
    const result = run([], ['--stale-hooks'], {
      readProcessTable: undefined,
      readArguments: undefined,
    });
    expect(result).toMatchObject({
      exitCode: 1,
      report: {
        staleHooks: [
          {
            pid: children[0].pid,
            classification: 'removed Reasonbook plugin folder',
            path: path.dirname(slot),
          },
        ],
        unavailable: [],
      },
    });
    expect(result.stdout).not.toContain('ordinary.mjs');
  } finally {
    for (const child of children) child.stdin.end();
    await Promise.all(exited);
  }
});

it('classifies real entry slots when a home, executable or temp script contains a space', async () => {
  const spacedHome = path.join(fixture, 'stand in home');
  const slot = path.join(
    spacedHome,
    '.codex/plugins/cache/reasonbook/reasonbook/4.16.0/hooks/run.mjs'
  );
  const temporaryEntry = path.join(temp, 'scratch script.mjs');
  const executable = path.join(fixture, 'node tools', 'node');
  fs.mkdirSync(path.dirname(slot), { recursive: true });
  fs.mkdirSync(path.dirname(executable));
  fs.symlinkSync(process.execPath, executable);
  for (const file of [slot, temporaryEntry]) {
    fs.writeFileSync(
      file,
      "process.stdin.resume(); process.stdout.write('ready'); setTimeout(() => process.exit(0), 20000).unref();"
    );
  }
  const children = [slot, temporaryEntry].map((entry) =>
    spawn(executable, [entry], { stdio: ['pipe', 'pipe', 'pipe'] })
  );
  const exited = children.map((child) => once(child, 'exit'));
  try {
    await Promise.all(
      children.map((child) =>
        Promise.race([
          once(child.stdout, 'data'),
          once(child, 'exit').then(() => {
            throw new Error('Expected a scratch launcher to stay running');
          }),
        ])
      )
    );
    fs.rmSync(path.dirname(slot), { recursive: true });
    const result = run([], [], {
      home: spacedHome,
      readProcessTable: undefined,
      readArguments: undefined,
    });
    expect(result).toMatchObject({
      exitCode: 1,
      report: {
        processes: [{ pid: children[1].pid, classification: 'node script under a temp root' }],
        staleHooks: [
          {
            pid: children[0].pid,
            classification: 'removed Reasonbook plugin folder',
            path: path.dirname(slot),
          },
        ],
        unavailable: [],
      },
    });
    expect(result.stdout).not.toContain(path.basename(temporaryEntry));
  } finally {
    for (const child of children) child.stdin.end();
    await Promise.all(exited);
  }
});

it('exits two for an unreadable root or process table without exposing the failure inputs', () => {
  const missing = path.join(fixture, 'missing-private-root');
  const unavailable = run([], [], { roots: [missing] });
  expect(unavailable).toMatchObject({ exitCode: 2, report: { unavailable: ['temp root 1'] } });
  expect(unavailable.stdout).not.toContain(missing);

  const broken = run([], ['--stale-hooks'], {
    readProcessTable: () => {
      throw new Error('private argv from ps');
    },
  });
  expect(broken).toMatchObject({ exitCode: 2, report: { unavailable: ['process table'] } });
  expect(broken.stdout).not.toContain('private argv');

  const unavailableArgv = run(['401 node /private/worker.js'], ['--stale-hooks'], {
    readArguments: () => {
      throw new Error('private argv unavailable');
    },
  });
  expect(unavailableArgv).toMatchObject({
    exitCode: 2,
    report: { staleHooks: [], unavailable: ['process arguments'] },
  });
  expect(unavailableArgv.stdout).not.toMatch(/private|worker/);
});

it('passes the failure receipt and code through the CLI without performing an unknown operation', () => {
  const cli = path.resolve(__dirname, '../../scripts/close-leftovers.js');
  const result = spawnSync(process.execPath, [cli, '--invalid-private-argument'], {
    encoding: 'utf8',
  });
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toEqual({ unavailable: ['arguments'] });
  expect(result.stdout + result.stderr).not.toContain('invalid-private-argument');
});
