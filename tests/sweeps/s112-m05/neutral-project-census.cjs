// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Replays the public-test name census on a revision or the tracked working tree.
// ABOUTME: Counts UTF-8 physical lines and records exact text hashes for retained comments.

const { spawnSync, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const [repo, rev] = process.argv.slice(2);
const git = (...args) =>
  execFileSync('git', ['-C', repo, ...args], { maxBuffer: 128 * 1024 * 1024 });
const tracked = rev
  ? git('ls-tree', '-rz', rev, '--', 'tests')
      .toString()
      .split('\x00')
      .filter(Boolean)
      .map((entry) => {
        const [, oid, file] = /^(?:[0-7]+) blob ([0-9a-f]+)\t(.+)$/.exec(entry);
        return { file, oid };
      })
  : git('ls-files', '-z', '--', 'tests')
      .toString()
      .split('\x00')
      .filter(Boolean)
      .map((file) => ({ file }));
const files = tracked.filter(({ file }) => !file.startsWith('tests/sweeps/'));
function oldContents() {
  if (!rev) return [];
  const keys = files.map(({ oid }) => oid);
  const batch = spawnSync('git', ['-C', repo, 'cat-file', '--batch'], {
    input: keys.join('\n') + '\n',
    maxBuffer: 128 * 1024 * 1024,
  });
  if (batch.status !== 0) throw new Error(batch.stderr.toString());
  let offset = 0;
  return keys.map((key) => {
    const eol = batch.stdout.indexOf(10, offset);
    const [oid, type, length] = batch.stdout.subarray(offset, eol).toString().split(' ');
    if (oid !== key || type !== 'blob' || !/^\d+$/.test(length))
      throw new Error('bad batch entry ' + oid);
    const value = batch.stdout.subarray(eol + 1, eol + 1 + Number(length));
    offset = eol + 2 + Number(length);
    return value;
  });
}
const old = oldContents();
const U = /stage1|(?<![a-z])oods|meridian|derekn\.com|rbook:\/\/derek\//i;
const OTHER =
  /stage1|(?<![a-z])oods|meridian|derekn\.com|rbook:\/\/derek\/(?:cmos-dashboard|tracelab)/i;
const EDGE =
  /(?:rbook:\/\/derek\/(?:forge|dashboard|rbook-dashbord)|cmos:\/\/derek\/forge)(?![a-z0-9-])/i;
const OUT =
  /synthesis[ -]?workbench|shopify-forge|deepsearch|system\.systems|kneelinghorse\.com|aquex\.ai|aquex mcp/i;
const COMMENT = /^\s*(?:\/\/|\/\*|\*|#)/;
const lines = [];
const excluded = [];
for (let i = 0; i < files.length; i++) {
  const { file } = files[i];
  const bytes = rev ? old[i] : fs.readFileSync(path.join(repo, file));
  const text = bytes.toString('utf8');
  if (bytes.includes(0) || Buffer.from(text).compare(bytes)) {
    excluded.push(file);
    continue;
  }
  for (const [index, line] of text.split('\n').entries()) {
    const union = U.test(line),
      other = OTHER.test(line),
      edge = EDGE.test(line),
      outside = OUT.test(line);
    if (!(union || edge || outside)) continue;
    lines.push({
      file,
      line: index + 1,
      text: line,
      union,
      other,
      edge,
      outside,
      comment: COMMENT.test(line),
      hash: createHash('sha256').update(line).digest('hex'),
    });
  }
}
const relevant = lines.filter((row) => row.other || row.edge);
const changes = relevant.filter((row) => !row.comment);
const left = relevant.filter((row) => row.comment);
const stats = (items) => ({
  lines: items.length,
  files: new Set(items.map(({ file }) => file)).size,
});
console.log(
  JSON.stringify(
    {
      rev: rev || 'worktree',
      trackedOutsideSweep: files.length,
      validText: files.length - excluded.length,
      excluded,
      count: {
        p793u: stats(lines.filter((row) => row.union)),
        p793uOther: stats(lines.filter((row) => row.other)),
        p793uOwnerOnly: stats(lines.filter((row) => row.union && !row.other)),
        namedEdges: stats(lines.filter((row) => row.edge)),
        matching: stats(relevant),
        change: stats(changes),
        comments: stats(left),
        ownerOnlyRetained: stats(lines.filter((row) => row.union && !row.other && !row.edge)),
        operationalOutside: stats(lines.filter((row) => row.outside && !row.other && !row.edge)),
      },
      lines,
    },
    null,
    2
  )
);
