// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Redirects home lookups once per Jest worker and detects default config and npm writes.
// ABOUTME: Only the two curated read fixtures use the original home's path.
import fs from 'fs';
import type os from 'os';
import path from 'path';
import { verifyHomeSentinel, verifyPrivateDirectory } from './jest-run-directory';

export const HOME_RESIDUE_CHECK = Symbol.for('rbook.tests.home-guard');
const identity = Symbol.for('rbook.tests.home-guard.os');
type WorkerOs = Pick<typeof os, 'homedir' | 'userInfo'> & {
  [identity]?: { homedir: typeof os.homedir; userInfo: typeof os.userInfo; home: string };
};
type GuardGlobal = typeof globalThis & { [HOME_RESIDUE_CHECK]?: () => void };

export function installHomeGuard(workerOs: WorkerOs, home: string): void {
  const existing = workerOs[identity];
  if (existing) {
    existing.home = home;
    return;
  }
  const state = { homedir: workerOs.homedir, userInfo: workerOs.userInfo, home };
  workerOs[identity] = state;
  workerOs.homedir = () => state.home;
  workerOs.userInfo = ((options?: os.UserInfoOptions) => {
    const account = options ? state.userInfo(options) : state.userInfo();
    return {
      ...account,
      homedir: Buffer.isBuffer(account.homedir) ? Buffer.from(state.home) : state.home,
    };
  }) as typeof os.userInfo;
}

export function restoreHomeGuard(workerOs: WorkerOs, expectedHome?: string): void {
  const state = workerOs[identity];
  if (!state || (expectedHome !== undefined && state.home !== expectedHome)) return;
  workerOs.homedir = state.homedir;
  workerOs.userInfo = state.userInfo;
  delete workerOs[identity];
}

export function fixtureReadHome(env = process.env): string {
  const home = env.JEST_RECORD_FIXTURE_HOME;
  if (!home || !path.isAbsolute(home)) throw new Error('Jest fixture read home is unavailable');
  return home;
}

function residue(file: string): string[] {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) return [file];
  const children = fs.readdirSync(file);
  return children.length
    ? children.sort().flatMap((name) => residue(path.join(file, name)))
    : [file];
}

export function watchHomeResidue(
  home: string,
  expectedRun?: string,
  expectedHome?: string
): () => void {
  const run = path.dirname(home);
  const runIdentity = verifyPrivateDirectory(run, expectedRun);
  const homeIdentity =
    expectedHome === undefined
      ? verifyPrivateDirectory(home)
      : verifyHomeSentinel(home, runIdentity, expectedHome);
  const files = ['.config', '.npmrc'].map((name) => path.join(home, name));
  return () => {
    verifyHomeSentinel(home, runIdentity, homeIdentity);
    const unexpected = files.flatMap(residue);
    if (!unexpected.length) return;
    for (const file of files) {
      verifyHomeSentinel(home, runIdentity, homeIdentity);
      fs.rmSync(file, { recursive: true, force: true });
    }
    throw new Error(
      `Jest home guard found writes at ${unexpected.map((file) => path.relative(home, file)).join(', ')}. Give the test its own scratch HOME or config folder.`
    );
  };
}

export function registerHomeResidueCheck(check: () => void): void {
  (globalThis as GuardGlobal)[HOME_RESIDUE_CHECK] = check;
}
