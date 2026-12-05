// ABOUTME: Jest globalSetup provisions run-owned config and compiled-source roots before workers.
// ABOUTME: Application fixtures share compiled bytes only; teardown removes these run-owned roots.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { getSetting } from '../src/intelligence/legacy-compat';
import { restoreHomeGuard } from './helpers/home-guard';
import {
  createHomeSentinel,
  createRunDirectory,
  removeOwnedRun,
  sweepStaleRunDirectories,
  verifyPrivateDirectory,
} from './helpers/jest-run-directory';
import { captureRunControls, restoreRunControls, RUN_ENV_KEY } from './helpers/test-env-isolation';
import {
  prepareUploadServerRunCache,
  UPLOAD_SOURCE_CACHE_ENV,
} from './helpers/upload-server-source';

import {
  DIST_MANIFEST_FINGERPRINT_ENV,
  distManifestFingerprint,
} from './helpers/dist-manifest-fingerprint';

const RBOOK_CONFIG_DIR_ENV = 'RBOOK_CONFIG_DIR';

/**
 * s86-m01 — an immutable copy of the run's canonical RBOOK_CONFIG_DIR, used by the
 * root re-assert guard in tests/jest-setup-after-env.ts.
 *
 * It needs its own name because the guard cannot recover the canonical value from
 * any other source. Capturing `process.env.RBOOK_CONFIG_DIR` at module load of
 * jest-setup-after-env.ts does not work: setupFilesAfterEnv is re-required per
 * test FILE while `process` is shared across files under --runInBand, so once any
 * file leaves the var deleted, every later file captures `undefined` and the guard
 * re-asserts nothing. globalSetup/globalTeardown run in the main process and each test file
 * gets a fresh `global`. A second env var reaches workers. No test touches this name,
 * so nothing can clobber it the way RBOOK_CONFIG_DIR itself gets clobbered.
 */
const JEST_RECORD_CONFIG_DIR_CANONICAL = 'JEST_RECORD_CONFIG_DIR_CANONICAL';

/**
 * s86-m01 — default the checkpoint-sync kill switch to 'off' for test runs, but
 * ONLY when the operator has not set it.
 *
 * That conditional is what keeps the mission's own evidence falsifiable:
 * `RBOOK_CHECKPOINT_SYNC=on npm test -- --runInBand` restores real behaviour for a
 * whole run, so a green run with zero "Cannot log after tests are done" can be
 * attributed to the actual fix (stderr writes + the deterministic drain) rather
 * than to the switch having suppressed the code path entirely.
 */
export default async function globalSetup(): Promise<void> {
  const checkout = path.resolve(__dirname, '..');
  const temp = os.tmpdir();
  const fixtureHome = os.homedir();
  const before = { ...process.env };
  const run = createRunDirectory(temp, checkout);
  const runIdentity = verifyPrivateDirectory(run);
  const handle = globalThis as typeof globalThis & {
    __RBOOK_JEST_RUN_CLEANUP__?: () => Promise<void>;
  };

  async function cleanRunDirectory() {
    restoreHomeGuard(os, home);
    try {
      removeOwnedRun(run, runIdentity, process.pid);
    } finally {
      for (const name of restoreKeys) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
    }
  }

  // Native HOME is inherited by in-band children and by each new worker before its VM starts.
  const home = path.join(run, `home-${process.pid}`);
  const restoreKeys = new Set(['HOME', 'USERPROFILE', 'TMPDIR']);
  function rememberChangedKeys() {
    for (const name of new Set([...Object.keys(before), ...Object.keys(process.env)])) {
      if (before[name] !== process.env[name]) restoreKeys.add(name);
    }
  }
  try {
    const homeIdentity = createHomeSentinel(home, runIdentity);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.TMPDIR = run;
    if (process.platform === 'win32') process.env.TEMP = process.env.TMP = run;
    process.env.JEST_RECORD_RUN_DIR = run;
    process.env.JEST_RECORD_RUN_IDENTITY = runIdentity;
    process.env.JEST_RECORD_HOME_IDENTITY = homeIdentity;
    process.env.JEST_RECORD_FIXTURE_HOME = fixtureHome;
    sweepStaleRunDirectories(temp, checkout);

    // s92-m10: teardown fails the run if a test changed the real build manifest.
    process.env[DIST_MANIFEST_FINGERPRINT_ENV] = distManifestFingerprint();
    const runControls = captureRunControls(before);
    process.env[RUN_ENV_KEY] = JSON.stringify(runControls);
    restoreRunControls(process.env, runControls);

    // Owned separately from RBOOK_CONFIG_DIR, even when the operator supplied that directory.
    const sourceCache = prepareUploadServerRunCache(checkout, run);
    const explicitConfigDir = getSetting('CONFIG_DIR');
    if (explicitConfigDir) {
      // An operator-supplied dir wins, but the guard still needs its canonical copy.
      process.env[JEST_RECORD_CONFIG_DIR_CANONICAL] = explicitConfigDir;
    } else {
      const dir = await fs.promises.mkdtemp(path.join(run, 'rbook-jest-'));
      process.env[RBOOK_CONFIG_DIR_ENV] = dir;
      process.env[JEST_RECORD_CONFIG_DIR_CANONICAL] = dir;
    }

    process.env[UPLOAD_SOURCE_CACHE_ENV] = sourceCache;
    rememberChangedKeys();
    handle.__RBOOK_JEST_RUN_CLEANUP__ = cleanRunDirectory;
  } catch (error) {
    // Jest does not guarantee globalTeardown on a setup failure.
    rememberChangedKeys();
    await cleanRunDirectory();
    throw error;
  }
}
