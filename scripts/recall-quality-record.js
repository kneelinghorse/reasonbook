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

const heading = '### Paired recall quality at close';
const tables = {
  v1: {
    intro:
      'This series measures cite-through from the previous close measurement onward. Cells give later same-session uses / distinct exposures (upper count including unkeyed uses) in digest, prompt and mission-start order. Search R@10 averages per-unit positive recall, with the query count in parentheses. The trend uses shared stores only.',
    header:
      '| Sprint and point | Measured at (UTC) | Stores (measured / registered) | Search R@10 | Claude Code cite-through | Codex cite-through | Report |',
  },
  v2: {
    intro:
      'This series uses the v2 labels (v1 citations, strict plain mentions, evidence links, supersedes links and mission objectives). The unit count is the full-text cell’s. Recall is the release build’s, with its unit count in parentheses. The real-use cell is the citing sentence with its ids blanked, at top five. The old bands are positives 30 to 90 days and over 90 days old when cited, at top ten on the full text. The replay column is the paired difference, release minus baseline, on the real-use cell at the close clock, for positives 30 to 90 days and over 90 days old at that clock, each with its unit count; replay recall itself is not comparable across closes. The guards column names each store or stratum that failed its guard, which is on v1 labels: searchR10 is top ten on the full citing text and searchR5 top five on the citing sentence. “None applied” means no store or stratum had enough units to be guarded.',
    header:
      '| Sprint and point | v2 units | Real-use cell | Cited 30 to 90 days old | Cited over 90 days old | Replay, paired difference | Guards |',
  },
};

/**
 * Add a row to the table whose header is `header`, after that table's last row. Each series
 * writes to its own table: appending at the end of the section would put a row of one series
 * under the other's columns. A table is its header line followed by its rule line, inside §10:
 * the header's words quoted in prose, or the same table in another section, are not it. A missing
 * table is added at the end of §10 with its introduction; with no row, only that is done.
 */
function insertRow(content, { intro, header }, row) {
  const start = content.search(/^## 10\. Measurement$/m);
  const end = content.search(/^## 11\. /m);
  if (start < 0 || end < start) throw new Error('Phase 3 §10 could not be located');
  const rule = `|${' --- |'.repeat(header.split('|').length - 2)}`;
  const found = content.indexOf(`\n${header}\n${rule}\n`, start);
  if (found === -1 || found > end) {
    const section = content.slice(0, end).trimEnd();
    const title = section.indexOf(heading, start) === -1 ? `${heading}\n\n` : '';
    const first = row ? `${row}\n` : '';
    return `${section}\n\n${title}${intro}\n\n${header}\n${rule}\n${first}\n${content.slice(end)}`;
  }
  if (!row) return content;
  // The table is the run of lines that start with "|" from its header on.
  let last = found + 1;
  for (;;) {
    const next = content.indexOf('\n', last) + 1;
    if (next === 0 || next >= content.length || content[next] !== '|') break;
    last = next;
  }
  const lineEnd = content.indexOf('\n', last);
  const cut = lineEnd === -1 ? content.length : lineEnd;
  return `${content.slice(0, cut)}\n${row}${content.slice(cut)}`;
}

const signed = (value) => `${value >= 0 ? '+' : '−'}${Math.abs(value).toFixed(4)}`;

function roadmapRow(report, entry, content, reportLink) {
  const citeThrough = (harness) =>
    ['digest', 'prompt', 'mission']
      .map((surface) => {
        const count = report.use.pooled?.citeThrough[harness][surface];
        return count?.exposed ? `${count.used}/${count.exposed} (${count.upper})` : '—';
      })
      .join(' / ');
  const level = (score) => (score ? `${score.mean.toFixed(4)} (${score.units})` : 'Unavailable');
  const receipt = `[Receipt](${reportLink})`;
  const label = `${entry.sprint} ${entry.point}`;
  const v1 = `| ${label} | ${entry.measuredAt} | ${entry.projects.length} / ${report.registered} | ${level(entry.searchR10.candidate)} | ${citeThrough('claude-code')} | ${citeThrough('codex')} | ${receipt} |`;
  const { cells, oldBands, replay } = report.v2;
  const replayCell = (band) => {
    const { paired } = replay.byAge[band].maskedSentenceTop5;
    return paired ? `${signed(paired.mean)} (${paired.units})` : 'Unavailable';
  };
  // A "|" in a store's name would end the cell.
  const guards = report.guards.failed.length
    ? report.guards.failed.join('; ').replaceAll('|', '\\|')
    : report.guards.guarded
      ? 'None failed'
      : 'None applied';
  const v2 = `| ${label} | ${cells.fullTop10.candidate?.units ?? 0} | ${level(cells.maskedSentenceTop5.candidate)} | ${level(oldBands['30To90Days'].fullTop10.candidate)} | ${level(oldBands.over90Days.fullTop10.candidate)} | ${replayCell('30To90Days')} / ${replayCell('over90Days')} | ${guards} |`;
  return insertRow(insertRow(content, tables.v1, v1), tables.v2, v2);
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

module.exports = { readLedger, recordMeasurement, roadmapRow, insertRow, tables };
