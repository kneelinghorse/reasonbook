// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Owns the worker's native HOME, which Jest's test process.env cannot change.
// ABOUTME: Checks sentinel residue after test hooks and after the last file hook has run.
import type { EnvironmentContext, JestEnvironmentConfig } from '@jest/environment';
import type { Circus } from '@jest/types';
import { TestEnvironment } from 'jest-environment-node';
import path from 'path';
import { HOME_RESIDUE_CHECK } from './helpers/home-guard';
import { createHomeSentinel, verifyHomeSentinel } from './helpers/jest-run-directory';

export default class JestHomeEnvironment extends TestEnvironment {
  constructor(config: JestEnvironmentConfig, context: EnvironmentContext) {
    const run = process.env.JEST_RECORD_RUN_DIR;
    const runIdentity = process.env.JEST_RECORD_RUN_IDENTITY;
    if (!run || !path.isAbsolute(run) || !runIdentity) {
      throw new Error('Jest home guard has no owned run directory');
    }
    const home = path.join(run, `home-${process.pid}`);
    const existing = process.env.HOME === home ? process.env.JEST_RECORD_HOME_IDENTITY : undefined;
    process.env.JEST_RECORD_HOME_IDENTITY = existing
      ? verifyHomeSentinel(home, runIdentity, existing)
      : createHomeSentinel(home, runIdentity);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    super(config, context);
  }

  handleTestEvent(event: Circus.Event, state: Circus.State): void {
    if (event.name !== 'test_done' && event.name !== 'run_finish') return;
    try {
      const check = this.global[HOME_RESIDUE_CHECK] as (() => void) | undefined;
      if (!check) throw new Error('Jest home guard did not register its residue check');
      check();
    } catch (error) {
      if (event.name === 'test_done') event.test.errors.push(error);
      else state.unhandledErrors.push(error);
    }
  }
}
