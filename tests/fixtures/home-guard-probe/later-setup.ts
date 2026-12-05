// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Runs the ordinary Jest global setup at an injected later clock.
// ABOUTME: A previous interrupted run's real marker must become old enough to sweep.
import globalSetup from '../../jest-global-setup';

export default async function laterSetup(): Promise<void> {
  const ordinaryNow = Date.now;
  Date.now = () => ordinaryNow() + 25 * 60 * 60 * 1000;
  try {
    await globalSetup();
  } finally {
    Date.now = ordinaryNow;
  }
}
