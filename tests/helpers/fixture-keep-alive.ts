// SPDX-License-Identifier: Apache-2.0
// ABOUTME: JavaScript prelude for child fixtures that have to hold a process or resource open.
// ABOUTME: A fixture exits on parent loss, or when its maximum lifetime expires.

import { spawnSync } from 'child_process';
import { setTimeout as sleep } from 'timers/promises';

export const FIXTURE_PARENT_PID_ENV = 'RBOOK_TEST_PARENT_PID';

/** For a file prepared before its spawner runs, the spawner passes its PID in the environment. */
export function fixtureKeepAlive(parentPid?: number): string {
  const expected = parentPid ?? `Number(process.env.${FIXTURE_PARENT_PID_ENV})`;
  return `{
    const expectedParent = ${expected};
    if (!Number.isSafeInteger(expectedParent) || expectedParent < 1) {
      throw new Error('Expected the fixture spawner to supply its PID');
    }
    const leaveIfOrphaned = () => {
      if (process.ppid !== expectedParent) process.exit(0);
    };
    leaveIfOrphaned();
    setInterval(leaveIfOrphaned, 250);
    setTimeout(() => process.exit(0), 5 * 60 * 1000);
  }\n`;
}

export interface FixtureProcess {
  pid: number;
  commandEnd: string;
}

/** A recycled PID only counts if its command still identifies it as the scratch fixture. */
export function hasFixtureCommand({ pid, commandEnd }: FixtureProcess): boolean {
  const command = spawnSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], {
    encoding: 'utf8',
  });
  if (command.error || command.stderr || ![0, 1].includes(command.status ?? -1)) {
    throw new Error(
      `cannot inspect fixture PID ${pid}: ${command.error || command.stderr || command.status}`
    );
  }
  return command.stdout.trimEnd().endsWith(` ${commandEnd}`);
}

/** Return any fixtures that still match their recorded process identity at the deadline. */
export async function waitForFixtureExit(targets: FixtureProcess[]): Promise<FixtureProcess[]> {
  const deadline = Date.now() + 3_000;
  let remaining = targets.filter(hasFixtureCommand);
  while (remaining.length && Date.now() < deadline) {
    await sleep(25);
    remaining = remaining.filter(hasFixtureCommand);
  }
  return remaining;
}
