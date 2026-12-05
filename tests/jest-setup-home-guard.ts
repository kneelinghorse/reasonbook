// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Reasserts the worker's sentinel in the Jest VM and hooks up its late-write checks.
// ABOUTME: An explicitly scoped HOME within a test remains available to its children.
import { beforeEach, jest } from '@jest/globals';
import path from 'path';
import { installHomeGuard, registerHomeResidueCheck, watchHomeResidue } from './helpers/home-guard';
import { verifyHomeSentinel } from './helpers/jest-run-directory';

const run = process.env.JEST_RECORD_RUN_DIR;
const home = process.env.HOME;
const runIdentity = process.env.JEST_RECORD_RUN_IDENTITY;
const homeIdentity = process.env.JEST_RECORD_HOME_IDENTITY;
if (!run || !runIdentity || !homeIdentity || home !== path.join(run, `home-${process.pid}`)) {
  throw new Error('Jest home guard did not receive the worker sentinel');
}

function restoreSentinel(sentinel: string): void {
  process.env.HOME = sentinel;
  process.env.USERPROFILE = sentinel;
}

installHomeGuard(jest.requireActual('node:os'), home);
beforeEach(() => {
  verifyHomeSentinel(home, runIdentity, homeIdentity);
  restoreSentinel(home);
});
const check = watchHomeResidue(home, runIdentity, homeIdentity);
registerHomeResidueCheck(() => {
  restoreSentinel(home);
  check();
});
