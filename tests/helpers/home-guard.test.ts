// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Checks that the homedir guard can retarget a worker without stacking wrappers.
// ABOUTME: The fixture accessor names the original home while homedir stays guarded.
import os from 'os';
import fs from 'fs';
import path from 'path';
import {
  fixtureReadHome,
  installHomeGuard,
  restoreHomeGuard,
  watchHomeResidue,
} from './home-guard';

it('uses one patch per worker and keeps the read accessor independent of the active HOME', () => {
  const original = path.join(os.tmpdir(), 'original-home');
  const first = path.join(os.tmpdir(), 'sentinel-first');
  const second = path.join(os.tmpdir(), 'sentinel-next');
  const workerOs = { homedir: () => original, userInfo: os.userInfo };
  const unguarded = workerOs.homedir;
  const unguardedAccount = workerOs.userInfo;
  installHomeGuard(workerOs, first);
  const patched = workerOs.homedir;
  const patchedAccount = workerOs.userInfo;
  expect(workerOs.homedir()).toBe(first);
  expect(workerOs.userInfo().homedir).toBe(first);
  installHomeGuard(workerOs, second);
  expect(workerOs.homedir).toBe(patched);
  expect(workerOs.userInfo).toBe(patchedAccount);
  expect(workerOs.homedir()).toBe(second);
  expect(workerOs.userInfo({ encoding: 'buffer' }).homedir).toEqual(Buffer.from(second));
  expect(fixtureReadHome({ HOME: second, JEST_RECORD_FIXTURE_HOME: original })).toBe(original);
  expect(workerOs.homedir()).toBe(second);
  expect(() => fixtureReadHome({ HOME: second })).toThrow('Jest fixture read home is unavailable');
  restoreHomeGuard(workerOs, first);
  expect(workerOs.homedir).toBe(patched);
  restoreHomeGuard(workerOs, second);
  expect(workerOs.homedir).toBe(unguarded);
  expect(workerOs.userInfo).toBe(unguardedAccount);
});

it('reports and unlinks a sentinel symlink without inspecting or changing its target', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'home-guard-link-'));
  try {
    const home = path.join(root, 'sentinel');
    const target = path.join(root, 'fixture-config');
    fs.mkdirSync(home, { mode: 0o700 });
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'config'), 'fixture data');
    fs.symlinkSync(target, path.join(home, '.config'), 'dir');
    expect(watchHomeResidue(home)).toThrow('Jest home guard found writes at .config.');
    expect(fs.readdirSync(home)).toEqual([]);
    expect(fs.readFileSync(path.join(target, 'config'), 'utf8')).toBe('fixture data');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each(['sentinel', 'run'])(
  'preserves a stand-in home when its guarded %s path is replaced',
  (part) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'home-guard-replacement-'));
    try {
      const run = path.join(root, 'run');
      const home = path.join(run, 'home');
      fs.mkdirSync(run, { mode: 0o700 });
      fs.mkdirSync(home, { mode: 0o700 });
      const replacement = path.join(root, 'replacement');
      const standIn = part === 'sentinel' ? replacement : path.join(replacement, 'home');
      const config = path.join(standIn, '.config', 'rbook');
      fs.mkdirSync(config, { recursive: true });
      const credentials = path.join(config, 'credentials.json');
      const npmrc = path.join(standIn, '.npmrc');
      fs.writeFileSync(credentials, 'stand-in credentials');
      fs.writeFileSync(npmrc, 'stand-in npm configuration');
      const check = watchHomeResidue(home);
      const replaced = part === 'sentinel' ? home : run;
      fs.renameSync(replaced, `${replaced}-original`);
      fs.symlinkSync(replacement, replaced, 'dir');

      expect(check).toThrow('Jest home guard cannot verify');
      expect(fs.readFileSync(credentials, 'utf8')).toBe('stand-in credentials');
      expect(fs.readFileSync(npmrc, 'utf8')).toBe('stand-in npm configuration');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
);
