import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import test, { after, before } from 'node:test';

import { cleanup, createHarness, repo, runOk, startFixtureProcess } from './helpers.mjs';

const headless = process.env.DSH_TEST_HEADLESS === '1';
let fixture;
let harness;
let child;
let rl;
let nextId = 1;
const pending = new Map();
let stderrText = '';

function rpc(method, params) {
  const id = nextId++;
  const message = { jsonrpc: '2.0', id, method, params };
  child.stdin.write(JSON.stringify(message) + '\n');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP ${method} timed out\nstderr:\n${stderrText}`));
    }, 60000);
    pending.set(id, { resolve, reject, timer });
  });
}

async function tool(name, args = {}) {
  const response = await rpc('tools/call', { name, arguments: args });
  assert.ok(response.result, `tool ${name} returned a result`);
  const text = response.result.content?.[0]?.text;
  assert.ok(typeof text === 'string', `tool ${name} returned text`);
  if (response.result.isError) throw new Error(`${name} failed: ${text}`);
  return text;
}

before(async () => {
  fixture = await startFixtureProcess();
  harness = await createHarness();
  const args = ['start'];
  if (headless) args.push('--headless');
  // Start the bridge (and Edge) up front so MCP only has to attach.
  runOk(args, harness.env, { timeout: 120000 });
  child = spawn(process.execPath, [path.join(repo, 'app', 'mcp.mjs')], {
    cwd: repo,
    env: harness.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stderr.on('data', (chunk) => {
    stderrText += chunk.toString();
  });
  rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id === undefined) return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message);
  });
});

after(async () => {
  try {
    child?.stdin.end();
  } catch {
    /* ignore */
  }
  try {
    child?.kill();
  } catch {
    /* ignore */
  }
  if (harness) await cleanup(harness);
  if (fixture) await fixture.close();
});

test('MCP initialize, tools/list and a snapshot→click round trip', { timeout: 180000 }, async () => {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0.0' },
  });
  assert.equal(init.result.serverInfo.name, 'dshedge');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const list = await rpc('tools/list', {});
  const names = list.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('browser_snapshot'));
  assert.ok(names.includes('browser_click'));
  assert.ok(names.includes('browser_tabs'));
  assert.ok(names.includes('browser_dialog'));
  const typeTool = list.result.tools.find((tool) => tool.name === 'browser_type');
  assert.ok(typeTool.inputSchema.properties.force, 'type exposes the lease override');
  const dialogResult = await tool('browser_dialog', {});
  assert.match(dialogResult, /"dialog": null/);

  const nav = await tool('browser_navigate', { url: `${fixture.base}/basic` });
  assert.match(nav, /Basic Fixture|"url"/);

  const snapshot = await tool('browser_snapshot', { boxes: true });
  assert.match(snapshot, /\[uid=e\d+\]/);
  const buttonLine = snapshot.split('\n').find((line) => /button "Click me"/.test(line));
  assert.ok(buttonLine, `button line present:\n${snapshot.slice(0, 800)}`);
  const uid = /\[uid=(e\d+)\]/.exec(buttonLine)[1];

  const clicked = await tool('browser_click', { uid });
  assert.match(clicked, /"ok": true/);
  const text = await tool('browser_evaluate', { expression: "document.querySelector('#out').textContent" });
  assert.equal(text, 'clicked');

  const tabs = await tool('browser_tabs', { action: 'list' });
  assert.match(tabs, /http:\/\/127\.0\.0\.1:\d+\/basic/);
});
