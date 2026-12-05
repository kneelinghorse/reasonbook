// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Witnesses both Jest workers' PIDs and inherited temp roots.
// ABOUTME: Holds the workers concurrently with a bounded rendezvous in the outer fixture.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setTimeout } from 'timers/promises';

export function observeWorker(name: 'a' | 'b'): () => Promise<void> {
  return async () => {
    const fixture = process.env.JEST_HOME_PROBE_FIXTURE!;
    const report = path.join(fixture, `${name}.json`);
    fs.writeFileSync(
      `${report}.partial`,
      JSON.stringify({ pid: process.pid, temp: os.tmpdir(), home: os.homedir() })
    );
    fs.renameSync(`${report}.partial`, report);
    if (process.env.JEST_HOME_PROBE_PARALLEL !== '1') return;
    const other = path.join(fixture, name === 'a' ? 'b.json' : 'a.json');
    const deadline = Date.now() + 15_000;
    while (!fs.existsSync(other) && Date.now() < deadline) await setTimeout(25);
    expect(fs.existsSync(other)).toBe(true);
    const probe = process.env.JEST_HOME_PROBE_CASE;
    if (probe === 'interrupt') await setTimeout(2000);
    if (probe === 'replace-worker' && name === 'a') {
      const home = os.homedir();
      const preservedHome = path.join(fixture, 'original-worker-home');
      fs.renameSync(home, preservedHome);
      fs.mkdirSync(home, { mode: 0o700 });
      const credentials = path.join(home, '.config', 'rbook', 'credentials.json');
      fs.mkdirSync(path.dirname(credentials), { recursive: true });
      fs.writeFileSync(credentials, 'stand-in credentials');
      fs.writeFileSync(path.join(home, '.npmrc'), 'stand-in npm configuration');
    }
  };
}
