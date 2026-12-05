// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Exercises what Jest may remove from a shared temp root after a run is interrupted.
// ABOUTME: Retains every candidate whose ownership, identity, age or liveness is uncertain.
import fs from 'fs';
import os from 'os';
import path from 'path';
import globalSetup from '../jest-global-setup';
import globalTeardown from '../jest-global-teardown';
import { UPLOAD_SOURCE_CACHE_ENV } from './upload-server-source';
import {
  createHomeSentinel,
  createRunDirectory,
  sweepStaleRunDirectories,
  verifyPrivateDirectory,
} from './jest-run-directory';

const day = 24 * 60 * 60 * 1000;
let root: string;
let checkout: string;
let now: number;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-guard-')));
  checkout = path.join(root, 'checkout');
  fs.mkdirSync(checkout);
  now = Date.now();
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function owner(
  pid: number,
  fields: Record<string, unknown> = {},
  name = `rbook-jest-run-${pid}-fixture`
): string {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { mode: 0o700 });
  const identity = verifyPrivateDirectory(directory);
  createHomeSentinel(path.join(directory, `home-${pid}`), identity);
  fs.writeFileSync(
    path.join(directory, 'owner.json'),
    JSON.stringify({ pid, startedAt: now - day - 1, checkout, identity, ...fields }),
    { mode: 0o600 }
  );
  return directory;
}

it('marks a newly created folder with a private owner file and canonical checkout', () => {
  const alias = path.join(root, 'alias');
  fs.symlinkSync(checkout, alias);
  const directory = createRunDirectory(root, alias, now);
  expect(path.basename(directory)).toMatch(
    new RegExp(`^rbook-jest-run-${process.pid}-[a-z0-9]+$`, 'i')
  );
  const marker = path.join(directory, 'owner.json');
  expect(JSON.parse(fs.readFileSync(marker, 'utf8'))).toEqual({
    pid: process.pid,
    checkout,
    startedAt: now,
    identity: verifyPrivateDirectory(directory),
  });
  expect(fs.lstatSync(directory).mode & 0o777).toBe(0o700);
  expect(fs.lstatSync(marker).mode & 0o777).toBe(0o600);
});

it('removes only a private same-checkout run older than a day whose owner is definitely gone', () => {
  const removed = owner(100);
  const retained = [
    owner(101),
    owner(102), // permission denied probing owner
    owner(103), // unknown probe error
    owner(104, { startedAt: now - day }),
    owner(105, { startedAt: 'not a timestamp' }),
    owner(106, { pid: 100 }),
    owner(107, { checkout: '/another/checkout' }),
    owner(108),
    owner(109),
    owner(110),
    owner(111),
    owner(112),
    owner(113),
    owner(114, {}, 'rbook-jest-run-114-invalid suffix'),
    owner(115),
    owner(119),
  ];
  const marker = (index: number) => path.join(retained[index], 'owner.json');
  fs.chmodSync(marker(7), 0o644);
  fs.chmodSync(retained[8], 0o755);
  fs.chmodSync(marker(9), 0o000);
  fs.unlinkSync(marker(10));
  fs.symlinkSync(marker(11), marker(10));
  fs.writeFileSync(marker(11), '{');
  fs.unlinkSync(marker(12));
  fs.writeFileSync(path.join(retained[13], 'other'), 'keep');
  fs.renameSync(retained[14], path.join(root, 'elsewhere'));
  fs.symlinkSync(path.join(root, 'elsewhere'), retained[14]);
  fs.linkSync(marker(15), path.join(root, 'linked-marker'));

  sweepStaleRunDirectories(root, checkout, now, (pid) => {
    if (pid === 101) return;
    throw Object.assign(new Error('probe'), {
      code: pid === 102 ? 'EPERM' : pid === 103 ? 'EIO' : 'ESRCH',
    });
  });
  expect(fs.existsSync(removed)).toBe(false);
  for (const directory of retained) {
    expect(fs.existsSync(directory)).toBe(true);
  }
});

it('keeps an apparent candidate when the directory or marker belongs to another UID', () => {
  const directory = owner(116);
  const marker = path.join(directory, 'owner.json');
  const lstat = fs.lstatSync.bind(fs);
  for (const foreign of [directory, marker]) {
    const substitute = jest.spyOn(fs, 'lstatSync').mockImplementation((file, options) => {
      const details = lstat(file, options);
      if (file === foreign && details) details.uid++;
      return details;
    });
    try {
      const probe = jest.fn();
      sweepStaleRunDirectories(root, checkout, now, probe);
      expect(probe).not.toHaveBeenCalled();
      expect(fs.existsSync(directory)).toBe(true);
    } finally {
      substitute.mockRestore();
    }
  }
});

it('retains a replacement directory or marker that appears while probing the owner', () => {
  for (const pid of [117, 118]) {
    const directory = owner(pid);
    sweepStaleRunDirectories(root, checkout, now, (ownerPid) => {
      if (ownerPid !== pid) return;
      if (pid === 117) {
        fs.renameSync(directory, path.join(root, 'original-run'));
        owner(pid);
      } else {
        fs.renameSync(path.join(directory, 'owner.json'), path.join(root, 'original-marker'));
        fs.copyFileSync(path.join(root, 'original-marker'), path.join(directory, 'owner.json'));
      }
      throw Object.assign(new Error('probe'), { code: 'ESRCH' });
    });
    expect(fs.existsSync(directory)).toBe(true);
  }
});

it('retains a dead run when a worker home is replaced after the last guard check', () => {
  const directory = owner(120);
  const home = path.join(directory, 'home-121');
  createHomeSentinel(home, verifyPrivateDirectory(directory));
  const original = path.join(root, 'original-home');
  fs.renameSync(home, original);
  fs.mkdirSync(home, { mode: 0o700 });
  const witness = path.join(home, '.npmrc');
  fs.writeFileSync(witness, 'keep the replacement');
  const gone = () => {
    throw Object.assign(new Error('dead'), { code: 'ESRCH' });
  };
  sweepStaleRunDirectories(root, checkout, now, gone);
  expect(fs.existsSync(witness)).toBe(true);
  expect(fs.readFileSync(witness, 'utf8')).toBe('keep the replacement');
  fs.rmSync(home, { recursive: true });
  fs.renameSync(original, home);
  sweepStaleRunDirectories(root, checkout, now, gone);
  expect(fs.existsSync(home)).toBe(true); // The hold persists after the original home returns.
});

it('leaves legacy, transplanted and unregistered sentinels for manual disposition', () => {
  const paths = [owner(122, { identity: undefined }), owner(123), owner(124), owner(125)];
  const moved = path.join(root, 'original-run');
  fs.renameSync(paths[1], moved);
  fs.cpSync(moved, paths[1], { recursive: true });
  fs.mkdirSync(path.join(paths[2], 'home-126'), { mode: 0o700 });
  fs.unlinkSync(path.join(paths[3], 'home-125.identity'));
  sweepStaleRunDirectories(root, checkout, now, () => {
    throw Object.assign(new Error('dead'), { code: 'ESRCH' });
  });
  expect(paths.every(fs.existsSync)).toBe(true);
});

it.each(['run root', 'coordinator home'])(
  'restores the parent environment and preserves a replacement %s during teardown',
  async (part) => {
    const savedEnv = { ...process.env };
    jest
      .spyOn(require('./upload-server-source'), 'prepareUploadServerRunCache')
      .mockImplementation((_, run) => fs.mkdtempSync(path.join(String(run), 'owned-')));
    await globalSetup();
    const run = process.env.JEST_RECORD_RUN_DIR!;
    const replaced = part === 'run root' ? run : process.env.HOME!;
    const original = `${replaced}-original`;
    const cache = process.env[UPLOAD_SOURCE_CACHE_ENV]!;
    const originalCache = part === 'run root' ? path.join(original, path.basename(cache)) : cache;
    try {
      fs.renameSync(replaced, original);
      fs.mkdirSync(replaced, { mode: 0o700 });
      const credentials = path.join(replaced, '.config', 'rbook', 'credentials.json');
      fs.mkdirSync(path.dirname(credentials), { recursive: true });
      fs.writeFileSync(credentials, 'stand-in credentials');
      fs.writeFileSync(path.join(replaced, '.npmrc'), 'stand-in npm config');
      const result = await globalTeardown().catch((error: unknown) => error);
      expect(fs.existsSync(credentials)).toBe(true);
      expect(fs.readFileSync(credentials, 'utf8')).toBe('stand-in credentials');
      expect(fs.readFileSync(path.join(replaced, '.npmrc'), 'utf8')).toBe('stand-in npm config');
      expect(result).toEqual(
        expect.objectContaining({
          message: expect.stringContaining('Jest home guard cannot verify'),
        })
      );
      expect(fs.existsSync(originalCache)).toBe(true);
      expect(process.env.TMPDIR).toBe(savedEnv.TMPDIR);
      expect(process.env.HOME).toBe(savedEnv.HOME);
    } finally {
      fs.rmSync(run, { recursive: true, force: true });
      fs.rmSync(original, { recursive: true, force: true });
      process.env = savedEnv;
    }
  }
);

it.each(['teardown', 'stale sweep'])(
  'retains a sentinel replaced as %s claims the run',
  async (cleanup) => {
    const savedEnv = { ...process.env };
    jest
      .spyOn(require('./upload-server-source'), 'prepareUploadServerRunCache')
      .mockImplementation((_, run) => fs.mkdtempSync(path.join(String(run), 'owned-')));
    await globalSetup();
    const run = process.env.JEST_RECORD_RUN_DIR!;
    const home = process.env.HOME!;
    const rename = fs.renameSync.bind(fs);
    const remove = fs.rmSync.bind(fs);
    let claimed: fs.PathLike | undefined;
    let replaced = false;
    function replaceHome() {
      if (replaced) return;
      replaced = true;
      rename(home, path.join(root, 'original-sentinel'));
      fs.mkdirSync(home, { mode: 0o700 });
      fs.mkdirSync(path.join(home, '.config', 'rbook'), { recursive: true });
      fs.writeFileSync(
        path.join(home, '.config', 'rbook', 'credentials.json'),
        'stand-in credentials'
      );
      fs.writeFileSync(path.join(home, '.npmrc'), 'stand-in npm config');
    }
    const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === run) {
        claimed = to;
        replaceHome();
      }
      rename(from, to);
    });
    const removeSpy = jest.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
      if (file === run) replaceHome();
      remove(file, options);
    });
    let teardownStarted = false;
    try {
      if (cleanup === 'teardown') {
        teardownStarted = true;
        await globalTeardown().catch(() => undefined);
      } else {
        const later = Date.now() + 25 * 60 * 60 * 1000;
        sweepStaleRunDirectories(
          path.dirname(run),
          path.resolve(__dirname, '../..'),
          later,
          (pid) => {
            if (pid === process.pid)
              throw Object.assign(new Error('dead fixture owner'), { code: 'ESRCH' });
          }
        );
      }
      expect(replaced).toBe(true);
      const kept = fs.existsSync(run) ? run : String(claimed);
      const keptHome = path.join(kept, path.basename(home));
      expect(fs.existsSync(path.join(keptHome, '.npmrc'))).toBe(true);
      expect(fs.readFileSync(path.join(keptHome, '.npmrc'), 'utf8')).toBe('stand-in npm config');
      expect(fs.readFileSync(path.join(keptHome, '.config/rbook/credentials.json'), 'utf8')).toBe(
        'stand-in credentials'
      );
    } finally {
      renameSpy.mockRestore();
      removeSpy.mockRestore();
      if (!teardownStarted) await globalTeardown().catch(() => undefined);
      expect(process.env.HOME).toBe(savedEnv.HOME);
      remove(run, { recursive: true, force: true });
      if (claimed) remove(path.dirname(String(claimed)), { recursive: true, force: true });
      process.env = savedEnv;
    }
  }
);
