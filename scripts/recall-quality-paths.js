// SPDX-License-Identifier: Apache-2.0
// ABOUTME: Keeps measurement write destinations outside real Reasonbook config roots.
// ABOUTME: Resolves aliases through the nearest existing filesystem ancestor.

const fs = require('fs');
const os = require('os');
const path = require('path');

function canonical(file) {
  file = path.resolve(file);
  try {
    return fs.realpathSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const parent = path.dirname(file);
    return path.join(canonical(parent), path.basename(file));
  }
}

function assertOutsideConfig(file, env = process.env, home = os.homedir()) {
  const real = canonical(file);
  // Protect both default product folders, including an in-progress config migration,
  // and any explicit override. The measurement's actual registry read uses the product resolver.
  const config = path.join(home, '.config');
  const protectedRoots = [
    config,
    path.join(config, 'rbook'),
    path.join(config, 'cmos-mcp'),
    env.RBOOK_CONFIG_DIR,
    env.CMOS_CONFIG_DIR,
  ];
  for (const root of protectedRoots.filter((value) => value !== undefined).map(canonical)) {
    const relative = path.relative(root, real);
    if (
      relative === '' ||
      (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
    )
      throw new Error('Recall measurement writes must stay outside the real config directory');
  }
  return real;
}

module.exports = { assertOutsideConfig, canonical };
