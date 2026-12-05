#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Reports temporary leftovers, stale Reasonbook plugin processes and npm token counts for release closeout.
// ABOUTME: Reads only, attributes only validated artifacts, and keeps unidentified paths and arguments out of JSON.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const BRANDED_PREFIXES = ['rbook-', 'reasonbook-', 'cmos-'];
const RUN_FOLDER = /^rbook-jest-run-([1-9]\d*)-[a-zA-Z0-9]+$/;
const NODE = /^(?:node|nodejs|node-?\d+(?:\.\d+)*)$/;
const PRELOAD_FLAGS = ['-r', '--require', '--import'];
// Use the on-disk Reasonbook cache layout and the entry basenames recognized by runtime-identity.ts.
const PLUGIN_ENTRY =
  /^(?:reasonbook|cmos)\/(?:reasonbook|cmos)(?:-chat)?\/\d+\.\d+\.\d+(?:[-+][\w.-]+)?\/(?:dist\/(?:index|bin|cli)\.js|(?:hooks|server)\/(?:run|install-worker|installing-server|disabled-server)\.mjs)$/;

function readProcessTable() {
  return execFileSync('ps', ['-ww', '-axo', 'pid=,comm='], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
}

function tableRows(table) {
  return table.split('\n').flatMap((line) => {
    const match = /^\s*([1-9]\d*)\s+(.+?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), program: match[2] }] : [];
  });
}

function readArguments(pids) {
  if (!pids.length) return new Map();
  if (process.platform === 'darwin') {
    const output = execFileSync(
      'python3',
      ['-I', '-S', path.join(__dirname, 'close-leftovers-darwin-argv.py'), ...pids.map(String)],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 16 * 1024 * 1024,
        timeout: 15000,
      }
    );
    return new Map(JSON.parse(output));
  }
  if (process.platform !== 'linux') throw new Error('Process argument vectors are unavailable');
  return new Map(
    pids.flatMap((pid) => {
      try {
        const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        return raw.endsWith('\0') ? [[pid, raw.slice(0, -1).split('\0')]] : [];
      } catch (error) {
        if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) return [];
        throw error;
      }
    })
  );
}

function normalizedAbsolute(word) {
  return path.isAbsolute(word) && path.normalize(word) === word && !/\p{Cc}/u.test(word);
}

function isNodeProgram(program) {
  return (
    NODE.test(path.basename(program)) && (!program.includes('/') || normalizedAbsolute(program))
  );
}

// Classify actual argv slots. ps supplies candidate PIDs but joins the arguments with spaces,
// making a script followed by a word indistinguishable from one script path with a space.
function nodeEntries([program, ...words]) {
  if (!program || !isNodeProgram(program)) return [];
  const entries = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (PRELOAD_FLAGS.includes(word)) {
      const target = words[++index];
      if (!target || target.startsWith('-')) return [];
      entries.push(target);
    } else if (/^--(?:require|import)=.+$/.test(word)) {
      entries.push(word.slice(word.indexOf('=') + 1));
    } else if (word === '--') {
      if (words[index + 1]) entries.push(words[index + 1]);
      return entries;
    } else if (/^(?:-[ep]|--(?:eval|print))(?:=|$)/.test(word)) {
      return entries;
    } else if (!word.startsWith('-')) {
      entries.push(word);
      return entries;
    } else if (!/^--(?:no-warnings|enable-source-maps|preserve-symlinks(?:-main)?)$/.test(word)) {
      return [];
    }
  }
  return entries;
}

function stalePlugin(pathname, cacheRoots) {
  if (!pathname || !normalizedAbsolute(pathname)) return undefined;
  const cache = cacheRoots.find((root) => pathname.startsWith(`${root}/`));
  if (!cache) return undefined;
  if (!PLUGIN_ENTRY.test(pathname.slice(cache.length + 1))) return undefined;
  const folder = path.dirname(pathname);
  // Match the migration guard's missing-cache condition after identifying the actual
  // launcher. A missing individual entry does not qualify while its directory still exists.
  try {
    fs.statSync(folder);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return folder;
    throw error;
  }
  return undefined;
}

function prefixesFrom(text) {
  const prefixes = [];
  for (const call of text.matchAll(/\bmkdtemp(?:Sync)?\s*\(/g)) {
    let depth = 1;
    let lastLiteral;
    const afterCall = call.index + call[0].length;
    const tail = text.slice(afterCall, afterCall + 600);
    // Work with ordinary quoted and template literals, ignoring parentheses inside them.
    for (const token of tail.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1|[()]/g)) {
      if (token[1]) lastLiteral = token[2];
      else if (token[0] === '(') depth++;
      else if (--depth === 0) {
        if (lastLiteral) prefixes.push(path.basename(lastLiteral.split('${')[0]));
        break;
      }
    }
  }
  for (const match of text.matchAll(
    /\bmktemp[ \t]+-d[ \t]+[^\r\n;]{0,150}?([a-zA-Z0-9._-]+\.)X{3,}/g
  )) {
    prefixes.push(match[1]);
  }
  return prefixes.filter((prefix) => /^[A-Za-z0-9][A-Za-z0-9._-]{2,79}[._-]$/.test(prefix));
}

function trackedPrefixes(checkout) {
  const files = execFileSync(
    'git',
    ['ls-files', '-z', '--', '*.ts', '*.js', '*.mjs', '*.cjs', '*.sh'],
    {
      cwd: checkout,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  )
    .split('\0')
    .filter(Boolean);
  const prefixes = new Set([...BRANDED_PREFIXES, 'rbook-jest-run-']);
  for (const relative of files) {
    const file = path.join(checkout, relative);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    for (const prefix of prefixesFrom(fs.readFileSync(file, 'utf8'))) prefixes.add(prefix);
  }
  return [...prefixes].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

function validatedOwner(folder, name, checkout) {
  const match = RUN_FOLDER.exec(name);
  const uid = process.getuid?.();
  if (!match || !checkout || uid === undefined) return undefined;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid > 0x7fffffff) return undefined;
  const marker = path.join(folder, 'owner.json');
  try {
    const directory = fs.lstatSync(folder);
    if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0)
      return undefined;
    const fd = fs.openSync(
      marker,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
    try {
      const stat = fs.fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.uid !== uid ||
        (stat.mode & 0o077) !== 0 ||
        (stat.mode & 0o400) === 0 ||
        stat.nlink !== 1
      )
        return undefined;
      const buffer = Buffer.alloc(4097);
      const size = fs.readSync(fd, buffer);
      if (size > 4096) return undefined;
      const owner = JSON.parse(buffer.toString('utf8', 0, size));
      if (
        owner?.checkout === checkout &&
        owner.pid === pid &&
        Number.isSafeInteger(owner.startedAt) &&
        owner.startedAt > 0 &&
        owner.startedAt <= Date.now()
      )
        return pid;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // An unvalidated marker leaves this as a prefix match. Its contents never go in the report.
  }
  return undefined;
}

function entriesUnder(root, slot, prefixes, checkout, pids) {
  const productState = `reasonbook-migration-locks-${process.getuid?.() ?? os.userInfo().username}`;
  const findings = [];
  for (const entry of fs
    .readdirSync(root, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory() && entry.name === productState) {
      findings.push({
        root: slot,
        classification: 'product state',
        prefix: 'reasonbook-migration-locks-',
      });
      continue;
    }
    const prefix = prefixes.find((candidate) => entry.name.startsWith(candidate));
    if (!prefix) continue;
    const location = path.join(root, entry.name);
    const ownerPid = validatedOwner(location, entry.name, checkout);
    if (ownerPid === undefined) {
      findings.push({ root: slot, classification: 'prefix match, owner unknown', prefix });
    } else {
      const ownerState = !pids ? 'unknown' : pids.has(ownerPid) ? 'pid present' : 'pid absent';
      findings.push({
        root: slot,
        classification: 'verified run folder',
        path: location,
        ownerPid,
        ownerState,
      });
    }
  }
  return findings;
}

function countNpmTokens(home) {
  let fd;
  try {
    fd = fs.openSync(path.join(home, '.npmrc'), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Unsupported npmrc');
    const buffer = fs.readFileSync(fd, 'utf8');
    return (buffer.match(/^[\t ]*(?:\/\/[^\s=]+\/:)?_authToken[\t ]*=/gm) ?? []).length;
  } finally {
    fs.closeSync(fd);
  }
}

function main(args, options = {}) {
  const { write = (chunk) => process.stdout.write(chunk) } = options;
  const send = (report, code) => {
    write(`${JSON.stringify(report, null, 2)}\n`);
    return code;
  };
  const staleOnly = args.length === 1 && args[0] === '--stale-hooks';
  if (args.length && !staleOnly) return send({ unavailable: ['arguments'] }, 2);

  const {
    home = os.homedir(),
    readProcessTable: readTable = readProcessTable,
    readArguments: readArgv = readArguments,
  } = options;
  const cacheRoots = ['.codex', '.claude'].map((app) => path.join(home, app, 'plugins/cache'));
  const staleHooks = [];
  const unavailable = [];
  function inspect(label, read) {
    try {
      return read();
    } catch {
      if (!unavailable.includes(label)) unavailable.push(label);
      return undefined;
    }
  }

  const rows = inspect('process table', () => tableRows(readTable()));
  const pids = rows && new Set(rows.map(({ pid }) => pid));
  const candidates = (rows ?? []).filter(({ program }) => isNodeProgram(program));
  const vectors = inspect('process arguments', () => readArgv(candidates.map(({ pid }) => pid)));
  const launchers = candidates.flatMap(({ pid }) => {
    const argv = vectors?.get(pid);
    return argv ? [{ pid, entries: nodeEntries(argv) }] : [];
  });
  for (const { pid, entries } of launchers) {
    const removed = new Set();
    for (const entry of entries) {
      const folder = inspect('plugin cache', () => stalePlugin(entry, cacheRoots));
      if (folder) removed.add(folder);
    }
    for (const folder of removed)
      staleHooks.push({ pid, classification: 'removed Reasonbook plugin folder', path: folder });
  }
  if (staleOnly)
    return send(
      { staleHooks, unavailable },
      unavailable.length ? 2 : Number(staleHooks.length > 0)
    );

  const {
    checkout = path.resolve(__dirname, '..'),
    roots = process.platform === 'darwin' ? [os.tmpdir(), '/private/tmp'] : [os.tmpdir()],
  } = options;
  const canonicalCheckout = inspect('tracked prefixes', () => fs.realpathSync(checkout));
  const prefixes =
    canonicalCheckout && inspect('tracked prefixes', () => trackedPrefixes(canonicalCheckout));
  const canonicalRoots = new Set();
  const aliases = new Set();
  const tempEntries = [];
  for (const [index, root] of roots.entries()) {
    const slot = index + 1;
    inspect(`temp root ${slot}`, () => {
      const canonical = fs.realpathSync(root);
      aliases.add(path.resolve(root));
      if (canonicalRoots.has(canonical)) return;
      canonicalRoots.add(canonical);
      tempEntries.push(
        ...entriesUnder(canonical, slot, prefixes ?? BRANDED_PREFIXES, canonicalCheckout, pids)
      );
    });
  }
  inspect('temp root alias', () => {
    if (fs.existsSync('/tmp') && canonicalRoots.has(fs.realpathSync('/tmp'))) aliases.add('/tmp');
  });
  const processRoots = [...aliases, ...canonicalRoots];
  const processes = launchers
    .filter(({ entries }) =>
      entries.some(
        (entry) =>
          normalizedAbsolute(entry) && processRoots.some((root) => entry.startsWith(`${root}/`))
      )
    )
    .map(({ pid }) => ({ pid, classification: 'node script under a temp root' }));
  const npmAuthTokenLines = inspect('npm configuration', () => countNpmTokens(home)) ?? null;
  return send(
    { tempEntries, processes, staleHooks, npmAuthTokenLines, unavailable },
    unavailable.length
      ? 2
      : Number(tempEntries.length + processes.length + staleHooks.length + npmAuthTokenLines > 0)
  );
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main };
