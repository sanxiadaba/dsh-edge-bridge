import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';

import { cleanup, createHarness, runCli, runOk, startFixtureProcess } from './helpers.mjs';

const headless = process.env.DSH_TEST_HEADLESS === '1';
let fixture;
let harness;

before(async () => {
  fixture = await startFixtureProcess();
  harness = await createHarness();
  const args = ['start', `${fixture.base}/basic`];
  if (headless) args.push('--headless');
  runOk(args, harness.env, { timeout: 120000 });
});

after(async () => {
  if (harness) await cleanup(harness);
  if (fixture) await fixture.close();
});

test('sessions get independent active tabs and tab leases', { timeout: 120000 }, () => {
  const t1 = runOk(['new', `${fixture.base}/page2`, '--session', 'alpha'], harness.env).json.tab;
  const t2 = runOk(['new', `${fixture.base}/basic`, '--session', 'beta'], harness.env).json.tab;
  assert.ok(t1 && t2 && t1 !== t2);

  const tabs = runOk(['tabs'], harness.env).json.tabs;
  assert.equal(tabs.find((t) => t.id === t1)?.owner, 'alpha');
  assert.equal(tabs.find((t) => t.id === t2)?.owner, 'beta');

  runOk(['open', `${fixture.base}/page2`, '--tab', t1, '--session', 'alpha'], harness.env);
  runOk(['open', `${fixture.base}/basic`, '--tab', t2, '--session', 'beta'], harness.env);

  // A different session cannot drive the tab without an explicit override.
  const busy = runCli(['click', '#btn', '--tab', t2, '--session', 'alpha'], harness.env, { timeout: 30000 });
  assert.notEqual(busy.code, 0);
  assert.match(busy.stderr, /owned by session "beta"/);
  runOk(['click', '#btn', '--tab', t2, '--session', 'alpha', '--force'], harness.env);

  // Each session remembers its own selected tab. Alpha activates beta's tab
  // with --force, so this is not a no-op on an already-selected tab.
  runOk(['activate', t2, '--session', 'alpha', '--force'], harness.env);
  assert.equal(runOk(['tabs', '--session', 'alpha'], harness.env).json.tabs.find((t) => t.id === t2)?.active, true);
  assert.equal(runOk(['tabs', '--session', 'beta'], harness.env).json.tabs.find((t) => t.id === t2)?.active, true);

  runOk(['close', t1, '--session', 'alpha'], harness.env);
  assert.ok(!runOk(['tabs'], harness.env).json.tabs.some((t) => t.id === t1));
});
