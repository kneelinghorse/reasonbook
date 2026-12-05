// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Second of two probes that observe the Jest runner from forked workers.
// ABOUTME: Reports process identity and waits for the other worker to start.
import { observeWorker } from './worker-observation';

it('observes worker b', observeWorker('b'));
