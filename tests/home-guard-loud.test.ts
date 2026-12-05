// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Tests the real Jest setup in-band and in workers with a disposable stand-in operator home.
// ABOUTME: A successful write must still fail its test if it leaves guarded home residue.
import { spawn, spawnSync } from 'child_process';
import { once } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setTimeout } from 'timers/promises';

const checkout = path.resolve(__dirname, '..');
const config = {
  rootDir: checkout,
  preset: 'ts-jest',
  testEnvironment: '<rootDir>/tests/jest-home-environment.ts',
  testTimeout: 30_000,
  roots: ['<rootDir>/tests/fixtures/home-guard-probe'],
  testMatch: ['**/*.probe.ts'],
  globalSetup: '<rootDir>/tests/jest-global-setup.ts',
  globalTeardown: '<rootDir>/tests/jest-global-teardown.ts',
  setupFilesAfterEnv: [
    '<rootDir>/tests/jest-setup-home-guard.ts',
    '<rootDir>/tests/jest-setup-after-env.ts',
    '<rootDir>/tests/jest-setup-network-deny.ts',
  ],
};

function probeArgs(parallelism: string, probeConfig = config) {
  return [
    require.resolve('jest/bin/jest'),
    '--config',
    JSON.stringify(probeConfig),
    parallelism,
    '--coverage=false',
    '--watchman=false',
    '--no-cache',
  ];
}

function probeEnvironment(fixture: string, home: string) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: fixture,
    RBOOK_CONFIG_DIR: path.join(fixture, 'configured'),
    JEST_HOME_PROBE_FIXTURE: fixture,
  };
}

it.each([
  ['in-band', '--runInBand'],
  ['forked', '--maxWorkers=2'],
])(
  'reports credential and npm writes under the sentinel in %s Jest',
  (_, parallelism) => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'home-guard-probe-'));
    const home = fs.mkdtempSync(path.join(fixture, 'operator-home-'));
    try {
      const run = spawnSync(process.execPath, probeArgs(parallelism), {
        cwd: checkout,
        encoding: 'utf8',
        timeout: 120_000,
        env: {
          ...probeEnvironment(fixture, home),
          JEST_HOME_PROBE_CASE: 'afterAll',
          JEST_HOME_PROBE_PARALLEL: parallelism === '--runInBand' ? '0' : '1',
        },
      });
      const output = run.stdout + run.stderr;
      expect(run.error).toBeUndefined();
      expect(run.status).toBe(1);
      expect(
        output.match(/Jest home guard found writes at \.config[/\\]rbook[/\\]credentials\.json/g)
      ).toHaveLength(2);
      expect(output.match(/Jest home guard[^\n]*\.npmrc/g)).toHaveLength(3);
      expect(output).toContain('Tests:       4 failed, 3 passed, 7 total');
      expect(fs.readdirSync(home)).toEqual([]);
      const observations = ['a', 'b'].map((label) =>
        JSON.parse(fs.readFileSync(path.join(fixture, `${label}.json`), 'utf8'))
      );
      const [first, second] = observations;
      if (parallelism === '--runInBand') {
        expect(observations.map(({ pid }) => pid)).toEqual([run.pid, run.pid]);
      } else {
        expect(new Set([run.pid, first.pid, second.pid]).size).toBe(3);
      }
      for (const observation of observations) {
        expect(path.dirname(observation.temp)).toBe(fs.realpathSync(fixture));
        expect(path.basename(observation.temp)).toMatch(new RegExp(`^rbook-jest-run-${run.pid}-`));
        expect(observation.home).toBe(path.join(observation.temp, `home-${observation.pid}`));
        expect(fs.existsSync(observation.temp)).toBe(false);
      }
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  },
  130_000
);

it('sweeps an interrupted forked run when a later global setup sees its dead owner', async () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'home-guard-interrupt-'));
  const home = fs.mkdtempSync(path.join(fixture, 'operator-home-'));
  const env = probeEnvironment(fixture, home);
  const workerFiles = '--testPathPatterns=worker-[ab]';
  const interrupted = spawn(process.execPath, [...probeArgs('--maxWorkers=2'), workerFiles], {
    cwd: checkout,
    env: { ...env, JEST_HOME_PROBE_PARALLEL: '1', JEST_HOME_PROBE_CASE: 'interrupt' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = once(interrupted, 'exit');
  let errors = '';
  interrupted.stderr.on('data', (data: Buffer) => (errors += data.toString()));
  try {
    const reportPaths = ['a.json', 'b.json'].map((name) => path.join(fixture, name));
    const deadline = Date.now() + 45_000;
    while (!reportPaths.every(fs.existsSync)) {
      if (interrupted.exitCode !== null || Date.now() > deadline) {
        throw new Error(`Forked Jest did not start both workers: ${errors}`);
      }
      await setTimeout(25);
    }
    const reports = reportPaths.map((file) => JSON.parse(fs.readFileSync(file, 'utf8')));
    expect(new Set([interrupted.pid, ...reports.map(({ pid }) => pid)]).size).toBe(3);
    const [temp] = new Set(reports.map((report) => report.temp));
    expect(reports.map((report) => report.temp)).toEqual([temp, temp]);
    expect(interrupted.kill('SIGKILL')).toBe(true);
    await expect(exited).resolves.toEqual([null, 'SIGKILL']);
    expect(fs.existsSync(path.join(temp, 'owner.json'))).toBe(true);

    const later = spawnSync(
      process.execPath,
      [
        ...probeArgs('--runInBand', {
          ...config,
          globalSetup: '<rootDir>/tests/fixtures/home-guard-probe/later-setup.ts',
        }),
        workerFiles,
      ],
      { cwd: checkout, env, encoding: 'utf8', timeout: 90_000 }
    );
    expect({
      error: later.error,
      status: later.status,
      output: later.stdout + later.stderr,
    }).toMatchObject({ error: undefined, status: 0 });
    expect(fs.existsSync(temp)).toBe(false);
    expect(fs.readdirSync(home)).toEqual([]);
  } finally {
    if (interrupted.exitCode === null && interrupted.signalCode === null) {
      interrupted.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}, 150_000);

it('preserves a replaced forked home through global teardown and a later stale sweep', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'home-guard-preserved-'));
  const home = fs.mkdtempSync(path.join(fixture, 'operator-home-'));
  const env = probeEnvironment(fixture, home);
  const workerFiles = '--testPathPatterns=worker-[ab]';
  try {
    const replaced = spawnSync(process.execPath, [...probeArgs('--maxWorkers=2'), workerFiles], {
      cwd: checkout,
      encoding: 'utf8',
      timeout: 90_000,
      env: { ...env, JEST_HOME_PROBE_PARALLEL: '1', JEST_HOME_PROBE_CASE: 'replace-worker' },
    });
    expect(replaced.error).toBeUndefined();
    expect(replaced.status).toBe(1);
    expect(replaced.stderr).toContain('Jest home guard preserved the run');
    const report = JSON.parse(fs.readFileSync(path.join(fixture, 'a.json'), 'utf8'));
    expect(report.pid).not.toBe(replaced.pid);
    const verifyFiles = () => {
      expect(fs.readFileSync(path.join(report.home, '.npmrc'), 'utf8')).toBe(
        'stand-in npm configuration'
      );
      expect(
        fs.readFileSync(path.join(report.home, '.config/rbook/credentials.json'), 'utf8')
      ).toBe('stand-in credentials');
    };
    verifyFiles();

    const later = spawnSync(
      process.execPath,
      [
        ...probeArgs('--runInBand', {
          ...config,
          globalSetup: '<rootDir>/tests/fixtures/home-guard-probe/later-setup.ts',
        }),
        workerFiles,
      ],
      { cwd: checkout, env, encoding: 'utf8', timeout: 90_000 }
    );
    expect({
      error: later.error,
      status: later.status,
      output: later.stdout + later.stderr,
    }).toMatchObject({ error: undefined, status: 0 });
    verifyFiles();
    expect(fs.readdirSync(home)).toEqual([]);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}, 190_000);
