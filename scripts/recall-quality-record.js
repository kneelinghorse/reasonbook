// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Publishes one aggregate recall-quality point and its roadmap row under a shared lock.
// ABOUTME: Stages both replacements and restores the previous state when publication fails.

const fs = require('fs');
const path = require('path');
const { ledgerEntry } = require('./recall-quality-report');
const { assertOutsideConfig, canonical } = require('./recall-quality-paths');

const ledgerPath = 'rbook/research/recall-quality-ledger.jsonl';
const roadmapPath = 'rbook/planning/phase-3-master-plan.md';

function readLedger(checkout) {
  const file = path.join(checkout, ledgerPath);
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
}

function roadmapRow(report, entry, content, reportLink) {
  const heading = '### Paired recall quality at close';
  const start = content.search(/^## 10\. Measurement$/m);
  const end = content.search(/^## 11\. /m);
  const table = content.indexOf(heading);
  if (start < 0 || end < start || (table !== -1 && (table < start || table > end)))
    throw new Error('Phase 3 §10 could not be located');
  const intro = [
    heading,
    '',
    'This series measures cite-through from the previous close measurement onward. Cells give later same-session uses / distinct exposures (upper count including unkeyed uses) in digest, prompt and mission-start order. Search R@10 averages per-unit positive recall, with the query count in parentheses. The trend uses shared stores only.',
    '',
    '| Sprint and point | Measured at (UTC) | Stores (measured / registered) | Search R@10 | Claude Code cite-through | Codex cite-through | Report |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    '',
  ].join('\n');
  const citeThrough = (harness) =>
    ['digest', 'prompt', 'mission']
      .map((surface) => {
        const count = report.use.pooled?.citeThrough[harness][surface];
        return count?.exposed ? `${count.used}/${count.exposed} (${count.upper})` : '—';
      })
      .join(' / ');
  const observed = entry.searchR10.candidate;
  const score = observed ? `${observed.mean.toFixed(4)} (${observed.units})` : 'Unavailable';
  const row = `| ${entry.sprint} ${entry.point} | ${entry.measuredAt} | ${entry.projects.length} / ${report.registered} | ${score} | ${citeThrough('claude-code')} | ${citeThrough('codex')} | [Receipt](${reportLink}) |\n\n`;
  return (
    content.slice(0, end).trimEnd() +
    (table === -1 ? `\n\n${intro}` : '\n') +
    row +
    content.slice(end)
  );
}

function recordMeasurement(report, checkout, sprint, point, output, expectedLedger) {
  output = assertOutsideConfig(output);
  const ledgerFile = assertOutsideConfig(path.join(checkout, ledgerPath));
  const roadmapFile = assertOutsideConfig(path.join(checkout, roadmapPath));
  const lockFile = ledgerFile + '.lock';
  if ([ledgerFile, roadmapFile, canonical(lockFile)].includes(output))
    throw new Error('The report must have its own output file');
  let lock;
  try {
    lock = fs.openSync(lockFile, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('Another recall-quality publication holds the ledger lock');
  }
  const temporary = [];
  let outputWritten = false;
  let roadmapWritten = false;
  let restoreRoadmap;
  try {
    const ledger = readLedger(checkout);
    if (ledger.some((row) => row.sprint === sprint && row.point === point))
      throw new Error(`The ${point} for ${sprint} is already recorded`);
    if (JSON.stringify(ledger) !== JSON.stringify(expectedLedger))
      throw new Error(
        'The recall-quality ledger changed while measuring; rerun on the new baseline'
      );
    const entry = ledgerEntry(report, sprint, point);
    const original = fs.readFileSync(roadmapFile, 'utf8');
    const link = path
      .relative(path.dirname(roadmapFile), output)
      .split(path.sep)
      .map(encodeURIComponent)
      .join('/');
    const newRoadmap = roadmapRow(report, entry, original, link);
    const stage = (destination, basename, text) => {
      const dir = fs.mkdtempSync(path.join(path.dirname(destination), '.recall-quality-'));
      temporary.push(dir);
      const file = path.join(dir, basename);
      fs.writeFileSync(file, text);
      return file;
    };
    const roadmapStage = stage(roadmapFile, 'roadmap', newRoadmap);
    restoreRoadmap = stage(roadmapFile, 'original', original);
    const ledgerStage = stage(
      ledgerFile,
      'ledger',
      [...ledger, entry].map((line) => JSON.stringify(line)).join('\n') + '\n'
    );
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const outputStage = stage(output, 'report', JSON.stringify(report, null, 2) + '\n');
    // A hard link publishes the complete report and fails if the destination already exists.
    fs.linkSync(outputStage, output);
    outputWritten = true;
    fs.renameSync(roadmapStage, roadmapFile);
    roadmapWritten = true;
    fs.renameSync(ledgerStage, ledgerFile);
  } catch (error) {
    if (roadmapWritten) fs.renameSync(restoreRoadmap, roadmapFile);
    if (outputWritten) fs.unlinkSync(output);
    throw error;
  } finally {
    for (const dir of temporary) fs.rmSync(dir, { recursive: true, force: true });
    fs.closeSync(lock);
    fs.rmSync(lockFile);
  }
}

module.exports = { readLedger, recordMeasurement };
