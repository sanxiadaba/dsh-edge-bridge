// One source of truth for the release version: package.json next to app/.
import fs from 'node:fs';

let version = '2.0.0';
try {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (typeof pkg.version === 'string' && pkg.version) version = pkg.version;
} catch {
  /* standalone copy without package.json */
}

export const VERSION = version;
