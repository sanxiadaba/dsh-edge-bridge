#!/usr/bin/env node
// Minimal MCP (Model Context Protocol) server over stdio.
//
// It is a thin facade over the local bridge HTTP API: the bridge stays the one
// owner of Edge, while any MCP client (DSH, Claude, Cursor, ...) can discover
// and call browser tools. No dependencies; one JSON-RPC message per line.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { VERSION } from './version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DSH_EDGE_DATA || path.join(os.homedir(), '.dsh', 'browser');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const BRIDGE = path.join(__dirname, 'bridge.mjs');
const SESSION = process.env.DSH_EDGE_SESSION || `mcp-${process.pid}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stderr(...args) {
  process.stderr.write(`[dshedge-mcp] ${args.join(' ')}\n`);
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function health(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.ok && data.app === 'dsh-edge-bridge' ? data : null;
  } catch {
    return null;
  }
}

async function ensureBridge() {
  const state = readState();
  if (state?.port && (await health(state.port))) return state;
  const child = spawn(process.execPath, [BRIDGE, '--serve'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.unref();
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await sleep(150);
    const fresh = readState();
    if (fresh?.port && (await health(fresh.port))) return fresh;
  }
  throw new Error(`bridge did not start; check ${path.join(DATA_DIR, 'logs', 'bridge.log')}`);
}

async function call(pathname, body = {}, timeout = 180000) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await ensureBridge();
    const res = await fetch(`http://127.0.0.1:${state.port}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-token': state.token },
      body: JSON.stringify({ ...body, session: SESSION }),
      signal: AbortSignal.timeout(timeout),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && attempt === 0) continue; // bridge restarted: reread state
    if (!res.ok || data.ok === false) {
      throw new Error(data?.error?.message || `HTTP ${res.status}`);
    }
    return data;
  }
  throw new Error('bridge rejected the token twice');
}

const tabSchema = {
  type: 'string',
  description: 'Tab id, id prefix, index, URL/title substring, or "active". With live:true this is a daily-profile tab.',
};
const liveSchema = {
  type: 'boolean',
  description: 'Operate on the user’s daily Edge profile instead of the automation profile.',
};

const TOOLS = [
  {
    name: 'browser_snapshot',
    description:
      'Return an accessibility-tree snapshot of the page. Every DOM-backed node has a uid such as e12; pass that uid to click/type/hover. Refs are invalid after navigation, so take a new snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: tabSchema,
        depth: { type: 'number', description: 'Maximum tree depth (default: unlimited).' },
        maxNodes: { type: 'number', description: 'Maximum lines to return (default 4000).' },
        boxes: { type: 'boolean', description: 'Include element boxes for actionable nodes.' },
        find: { type: 'string', description: 'Only return lines containing this text.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element by uid from the latest snapshot, or by CSS/text/xpath selector. Returns what changed.',
    inputSchema: {
      type: 'object',
      properties: {
        uid: { type: 'string', description: 'Element uid from browser_snapshot.' },
        selector: { type: 'string', description: 'CSS, text=..., xpath=..., or shadow >>> selector.' },
        tab: tabSchema,
        force: { type: 'boolean', description: 'Skip actionability checks and use element.click().' },
        includeSnapshot: { type: 'boolean', description: 'Attach a fresh snapshot to the result.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_type',
    description: 'Focus a field and insert text. Use clear to replace existing content and submit to press Enter.',
    inputSchema: {
      type: 'object',
      properties: {
        uid: { type: 'string' },
        selector: { type: 'string' },
        text: { type: 'string' },
        tab: tabSchema,
        clear: { type: 'boolean' },
        submit: { type: 'boolean' },
        force: { type: 'boolean', description: 'Override a tab lease held by another session.' },
        includeSnapshot: { type: 'boolean' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_navigate',
    description: 'Navigate the selected tab and return the resulting URL/title plus a change summary.',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string' }, tab: tabSchema, force: { type: 'boolean' }, includeSnapshot: { type: 'boolean' } },
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_tabs',
    description: 'List, open, close or activate tabs in the automation or live profile.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'new', 'close', 'activate'] },
        tab: tabSchema,
        url: { type: 'string' },
        force: { type: 'boolean', description: 'Override a tab lease held by another session.' },
        live: { type: 'boolean', description: 'Target the user’s daily Edge instead of the automation profile.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture the viewport, full page or one element to a PNG/JPEG file and return its path.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string' },
        fullPage: { type: 'boolean' },
        selector: { type: 'string' },
        format: { type: 'string', enum: ['png', 'jpeg'] },
        quality: { type: 'number' },
        tab: tabSchema,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_evaluate',
    description: 'Evaluate JavaScript in the page and return its value. Use for reading data the snapshot does not show.',
    inputSchema: {
      type: 'object',
      properties: { expression: { type: 'string' }, tab: tabSchema, frame: { type: 'string' } },
      required: ['expression'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_wait',
    description: 'Wait until a selector exists or a JavaScript predicate is truthy.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string' },
        fn: { type: 'string' },
        timeout: { type: 'number' },
        tab: tabSchema,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_console',
    description: 'Read captured console, exception and browser log entries for a tab.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: tabSchema,
        clear: { type: 'boolean' },
        level: { type: 'string' },
        filter: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_network',
    description: 'List captured network requests; use browser_network_body for a response body.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: tabSchema,
        filter: { type: 'string' },
        failedOnly: { type: 'boolean' },
        clear: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_network_body',
    description: 'Return the response body for a requestId from browser_network.',
    inputSchema: {
      type: 'object',
      properties: { requestId: { type: 'string' }, tab: tabSchema },
      required: ['requestId'],
      additionalProperties: false,
    },
  },
  {
    name: 'browser_dialog',
    description:
      'Read or answer a pending JavaScript dialog. With neither accept nor dismiss it is read-only; use accept/dismiss to handle it.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: tabSchema,
        accept: { type: 'boolean' },
        dismiss: { type: 'boolean' },
        promptText: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'browser_cdp',
    description: 'Raw Chrome DevTools Protocol escape hatch for anything the other tools do not wrap.',
    inputSchema: {
      type: 'object',
      properties: { method: { type: 'string' }, params: { type: 'object' }, tab: tabSchema },
      required: ['method'],
      additionalProperties: false,
    },
  },
];

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

// Every page-scoped tool can target the daily profile; browser_tabs already
// declares its own live flag.
for (const tool of TOOLS) {
  if (tool.name !== 'browser_tabs') tool.inputSchema.properties.live = liveSchema;
}

async function dispatch(name, args) {
  const base = args.tab ? { tab: args.tab } : {};
  switch (name) {
    case 'browser_snapshot': {
      const data = await call('/snapshot', {
        ...base,
        live: Boolean(args.live),
        depth: args.depth,
        maxNodes: args.maxNodes,
        boxes: args.boxes,
        find: args.find,
      });
      return textResult(`${data.title || ''} — ${data.url}\n(gen ${data.generation}, ${data.nodes}/${data.totalNodes} nodes)\n${data.text}`);
    }
    case 'browser_click':
      return textResult(JSON.stringify(await call('/click', { ...base, ...args, uid: args.uid, selector: args.selector }), null, 2));
    case 'browser_type':
      return textResult(JSON.stringify(await call('/type', { ...base, ...args }), null, 2));
    case 'browser_navigate':
      return textResult(JSON.stringify(await call('/navigate', { ...base, ...args }), null, 2));
    case 'browser_tabs': {
      if (args.action === 'list') {
        const data = await call('/tabs', { live: Boolean(args.live) });
        return textResult(
          data.tabs
            .map((t) => `${t.active ? '*' : ' '} ${t.index}  ${String(t.id).slice(0, 8)}  ${t.title || ''}  ${t.url}`)
            .join('\n') || '(no tabs)',
        );
      }
      if (args.action === 'new') {
        return textResult(JSON.stringify(await call('/tabs/new', { url: args.url || 'about:blank', live: Boolean(args.live), force: Boolean(args.force) }), null, 2));
      }
      if (args.action === 'close') {
        return textResult(JSON.stringify(await call('/tabs/close', { tab: args.tab, live: Boolean(args.live), force: Boolean(args.force) }), null, 2));
      }
      return textResult(JSON.stringify(await call('/tabs/activate', { tab: args.tab, live: Boolean(args.live), force: Boolean(args.force) }), null, 2));
    }
    case 'browser_screenshot': {
      const data = await call('/screenshot', {
        ...base,
        live: Boolean(args.live),
        file: args.file ? path.resolve(args.file) : undefined,
        fullPage: Boolean(args.fullPage),
        selector: args.selector,
        format: args.format || 'png',
        quality: args.quality,
      });
      return textResult(`${data.path}\n${data.width}x${data.height} ${data.bytes} bytes`);
    }
    case 'browser_evaluate': {
      const data = await call('/eval', {
        ...base,
        live: Boolean(args.live),
        expression: args.expression,
        frame: args.frame,
      });
      return textResult(typeof data.value === 'string' ? data.value : JSON.stringify(data.value, null, 2));
    }
    case 'browser_wait':
      return textResult(
        JSON.stringify(
          await call('/wait', {
            ...base,
            live: Boolean(args.live),
            selector: args.selector,
            fn: args.fn,
            timeout: args.timeout,
          }),
          null,
          2,
        ),
      );
    case 'browser_console': {
      const data = await call('/console', {
        ...base,
        live: Boolean(args.live),
        clear: args.clear,
        level: args.level,
        filter: args.filter,
      });
      return textResult(
        data.entries.map((e) => `[${e.level}] ${e.text}`).join('\n') + `\n(${data.count} entries)`,
      );
    }
    case 'browser_network': {
      const data = await call('/network', {
        ...base,
        live: Boolean(args.live),
        filter: args.filter,
        failedOnly: args.failedOnly,
        clear: args.clear,
      });
      return textResult(
        data.entries
          .map((e) => `${e.failed ? 'ERR' : e.status || '---'} ${e.method || ''} ${e.requestId} ${e.url}`)
          .join('\n') + `\n(${data.count} requests)`,
      );
    }
    case 'browser_network_body': {
      const data = await call('/network/body', {
        ...base,
        live: Boolean(args.live),
        requestId: args.requestId,
      });
      return textResult(data.body);
    }
    case 'browser_dialog': {
      const data = await call('/dialog', {
        ...base,
        live: Boolean(args.live),
        accept: args.accept,
        dismiss: args.dismiss,
        promptText: args.promptText,
      });
      return textResult(JSON.stringify(data, null, 2));
    }
    case 'browser_cdp': {
      const data = await call('/cdp', {
        ...base,
        live: Boolean(args.live),
        tab: args.tab === 'browser' ? 'browser' : args.tab,
        method: args.method,
        params: args.params || {},
      });
      return textResult(JSON.stringify(data.result, null, 2));
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    const supported = ['2024-11-05', '2025-03-26', '2025-06-18'];
    const requested = params?.protocolVersion;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: supported.includes(requested) ? requested : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'dshedge', version: VERSION },
        instructions:
          'Controls Microsoft Edge. Start with browser_snapshot; act with the uid it returns. Refs expire on navigation, so snapshot again after browser_navigate.',
      },
    };
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    try {
      const result = await dispatch(params?.name, params?.arguments || {});
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      return { jsonrpc: '2.0', id, result: textResult(`error: ${err.message}`, true) };
    }
  }
  if (id !== undefined) {
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
  }
  return null;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    stderr('ignoring malformed JSON-RPC line');
    return;
  }
  handle(message)
    .then((reply) => {
      if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
    })
    .catch((err) => {
      stderr('handler failed', err?.message || String(err));
      if (message.id !== undefined) {
        process.stdout.write(
          JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: err.message } }) + '\n',
        );
      }
    });
});

rl.on('close', () => process.exit(0));
stderr(`ready; session=${SESSION}; data=${DATA_DIR}`);
