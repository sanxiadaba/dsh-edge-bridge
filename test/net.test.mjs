import assert from 'node:assert/strict';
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

test('network routes fulfill and abort requests', { timeout: 120000 }, () => {
  runOk(
    ['route', 'add', '*api/data*', '--status', '201', '--body', '{"value":"mocked"}', '--content-type', 'application/json'],
    harness.env,
  );
  openPage(harness.env, `${fixture.base}/console`);
  runOk(['wait', '--fn', "document.querySelector('#api').textContent === 'mocked'"], harness.env);
  const entries = runOk(['net', '--filter', '/api/data'], harness.env).json.entries;
  const hit = entries.find((entry) => entry.url.includes('/api/data'));
  assert.equal(hit.status, 201);
  assert.equal(runOk(['route', 'list'], harness.env).json.routes.length, 1);

  runOk(['route', 'clear'], harness.env);
  assert.equal(runOk(['route', 'list'], harness.env).json.routes.length, 0);

  runOk(['route', 'add', '*api/data*', '--abort'], harness.env);
  openPage(harness.env, `${fixture.base}/console`);
  const result = evalJs(harness.env, "fetch('/api/data').then(() => 'ok').catch(() => 'blocked')");
  assert.equal(result.value, 'blocked');
  runOk(['route', 'clear'], harness.env);
});
