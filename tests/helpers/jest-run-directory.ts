// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Creates a private Jest temp root and identifies stale runs of this checkout.
// ABOUTME: Cleanup requires ownership of the run and each of its registered home sentinels.
import fs from 'fs';
import path from 'path';

const prefix = 'rbook-jest-run-';
const runName = /^rbook-jest-run-([1-9]\d*)-[a-zA-Z0-9]+$/;
const minimumAge = 24 * 60 * 60 * 1000;
const markerName = 'owner.json';
const heldName = '.preserve-run';
const sentinelName = /^(home-[1-9]\d*)(?:\.identity)?$/;
const maxMarkerBytes = 4096;

export function createRunDirectory(root: string, checkout: string, now = Date.now()): string {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(root), `${prefix}${process.pid}-`));
  try {
    fs.writeFileSync(
      path.join(directory, markerName),
      JSON.stringify({
        pid: process.pid,
        startedAt: now,
        checkout: fs.realpathSync(checkout),
        identity: verifyPrivateDirectory(directory),
      }),
      { mode: 0o600, flag: 'wx' }
    );
    return directory;
  } catch (error) {
    try {
      fs.rmdirSync(directory);
    } catch {
      // An unmarked, nonempty run is left for the leftovers census.
    }
    throw error;
  }
}

const privateTo = (stat: fs.Stats, uid?: number) =>
  uid === undefined || (stat.uid === uid && (stat.mode & 0o077) === 0);

/** Establish an owned directory's identity or require it to match the identity from setup. */
export function verifyPrivateDirectory(directory: string, expected?: string): string {
  try {
    const stat = fs.lstatSync(directory, { bigint: true });
    const uid = process.getuid?.();
    const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
    if (
      stat.isDirectory() &&
      (uid === undefined || (stat.uid === BigInt(uid) && (stat.mode & 0o077n) === 0n)) &&
      fs.realpathSync(directory) === directory &&
      (expected === undefined || identity === expected)
    ) {
      return identity;
    }
  } catch {
    // An inaccessible directory provides no authority to traverse or remove it.
  }
  throw new Error(`Jest home guard cannot verify its private directory at ${directory}`);
}

/** Keep the expected identity beside the sentinel, outside anything it can be replaced with. */
export function createHomeSentinel(home: string, runIdentity: string): string {
  verifyPrivateDirectory(path.dirname(home), runIdentity);
  fs.mkdirSync(home, { mode: 0o700 });
  const identity = verifyPrivateDirectory(home);
  fs.writeFileSync(`${home}.identity`, JSON.stringify(identity), { mode: 0o600, flag: 'wx' });
  return identity;
}

function preserveRun(run: string, identity: string): void {
  verifyPrivateDirectory(run, identity);
  try {
    fs.writeFileSync(path.join(run, heldName), '', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

export function verifyHomeSentinel(
  home: string,
  runIdentity: string,
  homeIdentity: string
): string {
  const run = path.dirname(home);
  verifyPrivateDirectory(run, runIdentity);
  try {
    return verifyPrivateDirectory(home, homeIdentity);
  } catch (error) {
    preserveRun(run, runIdentity);
    throw error;
  }
}

function verifyRunSentinels(run: string, runIdentity: string, ownerPid: number): void {
  verifyPrivateDirectory(run, runIdentity);
  if (fs.lstatSync(path.join(run, heldName), { throwIfNoEntry: false })) {
    throw new Error(`Jest home guard preserved the run at ${run}`);
  }

  const homes = new Set([`home-${ownerPid}`]);
  // Discover both sides so a missing registration or a missing sentinel keeps the whole run.
  for (const name of fs.readdirSync(run)) {
    const match = sentinelName.exec(name);
    if (match) homes.add(match[1]);
  }

  try {
    for (const name of homes) {
      const home = path.join(run, name);
      const receipt = `${home}.identity`;
      const identity = readMarker(receipt, privateMarker(receipt, process.getuid?.()));
      if (typeof identity !== 'string' || !/^\d+:\d+:\d+$/.test(identity)) {
        throw new Error(`Jest home guard cannot verify ownership of ${home}`);
      }
      verifyPrivateDirectory(home, identity);
    }
  } catch (error) {
    preserveRun(run, runIdentity);
    throw error;
  }
  verifyPrivateDirectory(run, runIdentity);
}

class RunCleanupRefused extends Error {}

export function removeOwnedRun(
  directory: string,
  identity: string,
  pid: number,
  verifyOwner?: (claimed: string) => void
): void {
  const verify = (run: string) => {
    try {
      verifyRunSentinels(run, identity, pid);
      verifyOwner?.(run);
    } catch (error) {
      throw new RunCleanupRefused((error as Error).message);
    }
  };
  verify(directory);

  // Workers know the published run path. Claim the tree into a fresh private directory
  // and recheck it there before allowing any recursive deletion.
  const staging = fs.mkdtempSync(path.join(path.dirname(directory), 'rbook-jest-reclaim-'));
  const claimed = path.join(staging, path.basename(directory));
  try {
    fs.renameSync(directory, claimed);
  } catch (error) {
    fs.rmdirSync(staging);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw new RunCleanupRefused(`Jest home guard could not claim the run at ${directory}`);
  }
  // A refused tree stays at its private claimed path for manual disposition.
  verify(claimed);
  fs.rmSync(claimed, { recursive: true, force: true });
  fs.rmdirSync(staging);
}

function unchanged(a: fs.Stats, b: fs.Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.uid === b.uid &&
    a.mode === b.mode &&
    a.nlink === b.nlink &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

function privateMarker(marker: string, uid?: number): fs.Stats {
  const stat = fs.lstatSync(marker);
  if (
    !stat.isFile() ||
    !privateTo(stat, uid) ||
    stat.nlink !== 1 ||
    (stat.mode & 0o400) === 0 ||
    stat.size > maxMarkerBytes
  ) {
    throw new Error('Jest home guard cannot verify the ownership marker');
  }
  return stat;
}

function readMarker(marker: string, expected: fs.Stats): unknown {
  const fd = fs.openSync(
    marker,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  );
  try {
    if (!unchanged(expected, fs.fstatSync(fd))) return null;
    const buffer = Buffer.alloc(expected.size + 1);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return bytes === expected.size ? JSON.parse(buffer.subarray(0, bytes).toString()) : null;
  } finally {
    fs.closeSync(fd);
  }
}

function definitelyDead(pid: number, probe: (pid: number) => void): boolean {
  try {
    probe(pid);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function staleCandidate(
  directory: string,
  pid: number,
  uid: number,
  checkout: string,
  now: number,
  probe: (pid: number) => void
): { readonly identity: string; readonly marker: fs.Stats } | undefined {
  const marker = path.join(directory, markerName);
  try {
    const dirInfo = fs.lstatSync(directory);
    if (!dirInfo.isDirectory() || !privateTo(dirInfo, uid)) return undefined;
    const markInfo = privateMarker(marker, uid);
    const owner = readMarker(marker, markInfo) as {
      pid?: unknown;
      checkout?: unknown;
      startedAt?: unknown;
      identity?: unknown;
    } | null;
    if (
      !owner ||
      owner.pid !== pid ||
      owner.checkout !== checkout ||
      typeof owner.startedAt !== 'number' ||
      !Number.isSafeInteger(owner.startedAt) ||
      owner.startedAt <= 0 ||
      now - owner.startedAt <= minimumAge ||
      typeof owner.identity !== 'string' ||
      owner.identity !== verifyPrivateDirectory(directory) ||
      !definitelyDead(pid, probe)
    ) {
      return undefined;
    }
    if (unchanged(markInfo, fs.lstatSync(marker)) && unchanged(dirInfo, fs.lstatSync(directory))) {
      return { identity: owner.identity, marker: markInfo };
    }
  } catch {
    // Disappearing paths, unreadable markers and malformed data each withhold deletion authority.
  }
  return undefined;
}

export function sweepStaleRunDirectories(
  root: string,
  checkout: string,
  now = Date.now(),
  probe: (pid: number) => void = (pid) => process.kill(pid, 0)
): void {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const canonicalCheckout = fs.realpathSync(checkout);
  const canonicalRoot = fs.realpathSync(root);
  for (const name of fs.readdirSync(canonicalRoot)) {
    const match = runName.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    // kill(2) interprets values outside the signed PID range differently from exact PIDs.
    if (!Number.isSafeInteger(pid) || pid > 0x7fffffff) continue;
    const directory = path.join(canonicalRoot, name);
    const accepted = staleCandidate(directory, pid, uid, canonicalCheckout, now, probe);
    if (!accepted) continue;
    try {
      removeOwnedRun(directory, accepted.identity, pid, (candidate) => {
        if (!unchanged(accepted.marker, fs.lstatSync(path.join(candidate, markerName)))) {
          throw new Error(`Jest home guard cannot verify the owner marker at ${candidate}`);
        }
      });
    } catch (error) {
      if (!(error instanceof RunCleanupRefused)) throw error;
    }
  }
}
