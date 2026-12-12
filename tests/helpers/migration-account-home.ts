// SPDX-License-Identifier: Apache-2.0
// ABOUTME: A preload for disposable migration processes whose account lookup must stay in scratch.
// ABOUTME: Shell HOME, temporary directories and configuration remain independently selectable.

export function migrationAccountHomePreload(home: string): string {
  return `{
    const accountOs = require('node:os');
    const userInfo = accountOs.userInfo;
    accountOs.userInfo = (options) => ({ ...userInfo(options), homedir: ${JSON.stringify(home)} });
  }`;
}
