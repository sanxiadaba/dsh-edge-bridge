import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, before } from 'node:test';

import { cleanup, createHarness, evalJs, openPage, runOk, startFixtureProcess } from './helpers.mjs';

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

test('state save/load round-trips cookies and localStorage', { timeout: 120000 }, () => {
  openPage(harness.env, `${fixture.base}/basic`);
  runOk(['cookies', '--set', 'persist=yes', '--url', fixture.base], harness.env);
  runOk(['storage', '--set', 'alpha=beta'], harness.env);
  const file = path.join(harness.temp, 'exports', 'auth-state.json');
  runOk(['state', 'save', file], harness.env);
  assert.ok(fs.existsSync(file));

  runOk(['cookies', '--clear'], harness.env);
  runOk(['storage', '--clear'], harness.env);
  assert.ok(!runOk(['cookies', '--url', fixture.base], harness.env).json.cookies.some((c) => c.name === 'persist'));
  assert.notEqual(evalJs(harness.env, "localStorage.getItem('alpha')").value, 'beta');

  runOk(['state', 'load', file], harness.env);
  const cookies = runOk(['cookies', '--url', fixture.base], harness.env).json.cookies;
  assert.equal(cookies.find((c) => c.name === 'persist')?.value, 'yes');
  assert.equal(evalJs(harness.env, "localStorage.getItem('alpha')").value, 'beta');
});
