// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Writes and reads the private snapshot descriptor one tuning experiment is scored on.
// ABOUTME: The descriptor holds record text, so it never enters this checkout or the real config.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { assertOutsideConfig, canonical } = require('./recall-quality-paths');
const { captureStores } = require('./recall-quality-snapshot');
const { sha } = require('./retrieval-quality-fixture');

const checkout = path.resolve(__dirname, '..');

function readSnapshot(file) {
  const bytes = fs.readFileSync(file);
  let snapshot;
  try {
    snapshot = JSON.parse(bytes);
  } catch {
    throw new Error('The private snapshot descriptor is not valid JSON');
  }
  if (
    !snapshot ||
    typeof snapshot.measuredAt !== 'string' ||
    !Number.isFinite(Date.parse(snapshot.measuredAt)) ||
    !Array.isArray(snapshot.stores) ||
    !snapshot.stores.length ||
    !Array.isArray(snapshot.skipped) ||
    snapshot.registered !== snapshot.stores.length + snapshot.skipped.length
  )
    throw new Error('The private snapshot descriptor has inconsistent store counts');
  const ids = snapshot.stores.map((store) => store?.projectId);
  if (
    ids.some((id) => typeof id !== 'string' || !id) ||
    new Set(ids).size !== ids.length ||
    snapshot.stores.some(
      (store) => store.corpus?.projectId !== store.projectId || typeof store.name !== 'string'
    )
  )
    throw new Error('The private snapshot descriptor has inconsistent store identities');
  return {
    ...snapshot,
    descriptorSha256: sha(bytes),
    storeSetHash: sha(JSON.stringify([...ids].sort())),
  };
}

/** The hashes a later cohort is cleaned against: every decision text and learning content here. */
function rowHashes(snapshot) {
  return [
    ...new Set(
      snapshot.stores.flatMap(({ corpus }) => [
        ...corpus.decisions.map(({ decision_text }) => sha(decision_text ?? '')),
        ...corpus.learnings.map(({ content }) => sha(content ?? '')),
      ])
    ),
  ];
}

/**
 * Stage the stores once and write the private descriptor every later run reads. It holds record
 * text, so it is refused inside this checkout and inside the real config directory.
 */
async function captureSnapshot({ file, registry, storeFiles, build, scratch }) {
  const target = assertOutsideConfig(file);
  const inside = path.relative(canonical(checkout), target);
  if (inside !== '..' && !inside.startsWith('..' + path.sep) && !path.isAbsolute(inside))
    throw new Error('A snapshot descriptor holds record text and stays outside this checkout');
  if (fs.existsSync(target)) throw new Error('The snapshot descriptor already exists');
  const compat = require(path.join(build.root, 'dist/intelligence/legacy-compat'));
  const configRoot = compat.resolveConfigDirectory(process.env, os.homedir(), { quiet: true });
  const staged = path.join(scratch, 'staged');
  fs.mkdirSync(staged);
  const snapshot = await captureStores({
    ...(storeFiles ? { storeFiles } : { registry }),
    scratch: staged,
    configRoot,
    resolveRecordPaths: compat.resolveRecordPaths,
  });
  if (!snapshot.stores.length) throw new Error('No store could be staged');
  const descriptor = {
    measuredAt: new Date().toISOString(),
    source: storeFiles ? 'listed' : 'registry',
    registered: snapshot.registered,
    stores: snapshot.stores.map(({ projectId, name, hasVectors, corpus }) => ({
      projectId,
      name,
      hasVectors,
      corpus,
    })),
    skipped: snapshot.skipped,
  };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(descriptor), { flag: 'wx', mode: 0o600 });
  return {
    measuredAt: descriptor.measuredAt,
    source: descriptor.source,
    descriptorSha256: sha(fs.readFileSync(target)),
    registered: descriptor.registered,
    staged: descriptor.stores.length,
    skipped: descriptor.skipped.length,
  };
}

module.exports = { captureSnapshot, readSnapshot, rowHashes };
