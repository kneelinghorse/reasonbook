// ABOUTME: Jest globalTeardown removes the run's owned config, source-cache and scratch roots.
// ABOUTME: It checks build identity and restores the parent environment even after a failed test run.

import {
  DIST_MANIFEST_FINGERPRINT_ENV,
  DIST_MANIFEST_PATH,
  distManifestFingerprint,
} from './helpers/dist-manifest-fingerprint';

export default async function globalTeardown(): Promise<void> {
  // s92-m10 (feedback #31): a full run must leave the real build manifest byte-identical. A
  // throwing globalTeardown makes jest exit non-zero, so a test that rewrites it fails the run.
  const before = process.env[DIST_MANIFEST_FINGERPRINT_ENV];
  const handle = globalThis as typeof globalThis & {
    __RBOOK_JEST_RUN_CLEANUP__?: () => Promise<void>;
  };
  try {
    if (before !== undefined && distManifestFingerprint() !== before) {
      throw new Error(
        `${DIST_MANIFEST_PATH} changed during this test run (sha256 ${before} -> ` +
          `${distManifestFingerprint()}). A test rewrote the real build manifest; point it at a ` +
          'temporary directory (scripts/generate-build-manifest.js --dist <dir>).'
      );
    }
  } finally {
    const cleanup = handle.__RBOOK_JEST_RUN_CLEANUP__;
    delete handle.__RBOOK_JEST_RUN_CLEANUP__;
    await cleanup?.();
  }
}
