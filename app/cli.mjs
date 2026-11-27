#!/usr/bin/env node
// dshedge — command line for the DSH Edge bridge.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { VERSION } from './version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(__dirname, 'bridge.mjs');
const HOME = os.homedir();
const DATA_DIR = process.env.DSH_EDGE_DATA || path.join(HOME, '.dsh', 'browser');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const DEFAULT_PORT = Number(process.env.DSH_EDGE_BRIDGE_PORT || 9333);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BOOL_FLAGS = new Set([
  'json',
  'full',
  'clear',
  'headless',
  'edge',
  'all',
  'open',
  'accept',
  'dismiss',
  'reset',
  'mobile',
  'http-only',
  'secure',
  'no-wait',
  'failed-only',
  'help',
  'force',
  'submit',
  'inner',
  'landscape',
  'no-await',
  'offline',
  'hard',
  'maximize',
  'minimize',
  'fullscreen',
  'normal',
  'live',
  'boxes',
  'include-snapshot',
  'abort',
]);

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      pos.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    let name;
    let value;
    if (eq !== -1) {
      name = arg.slice(2, eq);
      value = arg.slice(eq + 1);
    } else {
      name = arg.slice(2);
      const next = argv[i + 1];
      if (!BOOL_FLAGS.has(name) && next !== undefined && !next.startsWith('--')) {
        value = next;
        i++;
      } else {
        value = true;
      }
    }
    if (Object.prototype.hasOwnProperty.call(flags, name)) {
      // `--file` may legitimately repeat; every other scalar flag is last-wins
      // so a typo cannot silently produce an array that breaks downstream code.
      if (name === 'file') {
        flags[name] = Array.isArray(flags[name]) ? [...flags[name], value] : [flags[name], value];
      } else {
        flags[name] = value;
      }
    } else {
      flags[name] = value;
    }
  }
  return { flags, pos };
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function clampTimeout(value, fallback) {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n)) throw new Error(`invalid timeout: ${value}`);
  return Math.min(Math.max(1, Math.trunc(n)), 2 ** 31 - 1);
}

function intFlag(value, name, { min = 0 } = {}) {
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new Error(`${name} must be an integer >= ${min}`);
  }
  if (typeof value === 'string' && !value.trim()) {
    throw new Error(`${name} must be an integer >= ${min}`);
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be an integer >= ${min}`);
  return n;
}

async function health(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.ok && data.app === 'dsh-edge-bridge' ? data : null;
  } catch {
    return null;
  }
}

async function ensureBridge() {
  const state = readState();
  if (state?.port) {
    const healthInfo = await health(state.port);
    if (healthInfo) {
      if (healthInfo.version && healthInfo.version !== VERSION) {
        process.stderr.write(
          `warning: bridge is ${healthInfo.version}, CLI is ${VERSION}; run "dshedge stop" then retry\n`,
        );
      }
      return state;
    }
  }

  const child = spawn(process.execPath, [BRIDGE, '--serve'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.unref();

  const started = Date.now();
  const deadline = started + 15000;
  let checkedPort = false;
  while (Date.now() < deadline) {
    await sleep(150);
    const fresh = readState();
    if (fresh?.port && (await health(fresh.port))) return fresh;
    if (!checkedPort && Date.now() - started > 3000) {
      checkedPort = true;
      let pidAlive = false;
      if (fresh?.pid) {
        try {
          process.kill(fresh.pid, 0);
          pidAlive = pidIsBridge(fresh.pid);
        } catch {
          pidAlive = false;
        }
      }
      if (!pidAlive && (await portInUse(DEFAULT_PORT))) {
        throw new Error(`bridge port ${DEFAULT_PORT} is already in use by another process`);
      }
    }
  }
  throw new Error(
    `bridge did not start on port ${DEFAULT_PORT}. Check ${path.join(DATA_DIR, 'logs', 'bridge.log')} ` +
      'or run "dshedge status".',
  );
}

function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: Number(port) });
    const done = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(500);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  });
}

async function rawCall(state, pathname, body = {}, timeout = 180000) {
  const res = await fetch(`http://127.0.0.1:${state.port}${pathname}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-dsh-token': state.token,
      'x-dsh-bridge': '1',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(clampTimeout(timeout, 180000)),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data?.error?.message || `HTTP ${res.status}`);
  }
  return data;
}

async function call(pathname, body = {}, flags = {}) {
  // `--session` routes the tab; `--cdp-session` is the raw CDP flat session.
  if (flags.session) body.session = String(flags.session);
  if (flags.live && pathname !== '/ensure' && pathname !== '/shutdown') {
    body.live = true;
  }
  const state = await ensureBridge();
  return rawCall(state, pathname, body, Number(flags.timeout || 180000) + 5000);
}

function emit(flags, data, human) {
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }
  if (human) human(data);
}

function clip(text, n) {
  const s = String(text ?? '');
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function fmtTime(at) {
  if (!at) return '';
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(
    d.getSeconds(),
  ).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function printTabs(tabs) {
  if (!tabs.length) {
    process.stdout.write('(no tabs)\n');
    return;
  }
  for (const t of tabs) {
    const mark = `${t.active ? '*' : ' '}${t.attached ? '+' : ' '}`;
    const id = String(t.id).includes(':') ? t.id : String(t.id).slice(0, 8);
    const owner = t.owner ? ` [${t.owner}]` : '';
    process.stdout.write(`${mark} ${t.index}  ${id}  ${clip(t.title || '(untitled)', 60)}  ${clip(t.url, 110)}${owner}\n`);
  }
}

function openPath(target) {
  try {
    spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' }).unref();
  } catch (err) {
    process.stderr.write(`warning: could not open ${target}: ${err.message}\n`);
  }
}

function openUrl(url) {
  try {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch (err) {
    process.stderr.write(`warning: could not open ${url}: ${err.message}\n`);
  }
}

function killAutomationEdge() {
  const profile = path.join(DATA_DIR, 'edge-profile');
  const needle = profile.replace(/'/g, "''");
  const script =
    `$needle='${needle}'; ` +
    'Get-CimInstance Win32_Process -Filter "Name=\'msedge.exe\'" | ' +
    'Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains($needle.ToLower()) } | ' +
    'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }';
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      windowsHide: true,
      timeout: 15000,
    });
  } catch {
    /* ignore */
  }
}

function pidIsBridge(pid) {
  const script =
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; ` +
    `if ($p -and $p.CommandLine -and $p.CommandLine.ToLower().Contains('bridge.mjs')) { exit 0 } else { exit 1 }`;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 10000,
    });
    return true;
  } catch {
    return false;
  }
}

const help = `dshedge — control the user's Microsoft Edge over CDP

USAGE
  dshedge <command> [args] [--flags]

LIFECYCLE
  start [url] [--headless]       Start the bridge and Edge (idempotent)
  stop [--edge|--all]            Stop the bridge; --edge also closes Edge
  status                         Show bridge, Edge and tab state
  version                        Print the CLI version
  profile [--open]               Print the automation profile path
  tabs                           List tabs (index, id, title, url, owner)
  new <url>                      Open a new tab
  close [tab] [--force]          Close a tab (--force overrides a session lease)
  activate <tab>                 Select a tab for this session
  detach <tab>                   Detach CDP without closing the tab

LIVE — your daily Edge profile, full CDP (no extension)
  live ensure                    Ensure daily Edge is running with CDP; restart if needed
  live restart                   Restart only the daily Edge profile
  live status                    Show daily Edge CDP status and tabs
  live tabs                      List tabs in your daily Edge
  live eval "<js>"               Any page command works with live mode
  live click "<sel>"             First command attaches to the daily tab
  live shot [path]               Screenshot the daily tab (brings it to front)
  live open <url>                Navigate the real active tab

PAGE
  open <url>                     Navigate the active tab (alias: goto, navigate)
  back | forward                 Go back/forward in tab history
  reload [--hard]                Reload the active tab (--hard bypasses cache)
  history                        Show the active tab's navigation history
  window [--maximize|--minimize|--normal|--fullscreen]
         [--width px --height px --left px --top px]
                                 Get or set the browser window bounds
  frames                         List frames (main document + iframes)
  eval <js> | --file <path>      Evaluate JavaScript, print the value
                                 --frame <id|url> evaluates inside an iframe
  text [selector]                Visible text of the page or element
  html [selector]                HTML of the page or element
  snapshot [--depth n] [--max-nodes n] [--boxes] [--find s]
                                 Accessibility tree with [uid=eN] refs
  shot [path] [--full] [--format png|jpeg] [--quality n] [--selector sel]
                                 Screenshot (default: ~/.dsh/browser/screenshots)
  pdf [path]                     Save the page as PDF
  devtools [tab] [--open]        URL of the DevTools frontend for a tab

INPUT
  click <selector> | --uid eN [--force] [--include-snapshot]
                                 Real mouse click (also --x/--y)
  type <selector> <text> | --uid eN <text>
                                 Focus and type (--clear, --submit, --delay)
  press <keys>                   Key combo, e.g. "Control+a", "Enter", "Shift+Tab"
  hover <selector> | --uid eN    Move the mouse to an element
  scroll [--dy 600]              Wheel scroll (also --selector/--uid)
  wait <selector> | --fn <js>    Wait until an element or predicate is truthy
  upload <selector> <file...>    Set files on a file input

DEBUG
  console [--clear] [--level]    Captured console/exception/log entries
  net [--clear] [--filter]       Captured network requests
  body <requestId>               Response body of a captured request
  route add|list|clear           Fulfill or abort matching requests (glob)
  state save|load <file>         Cookies + localStorage for the current origin
  cdp <Method> [json]            Raw CDP command (--tab browser for browser domain)
  cookies [--clear|--set name=value] [--domain d] [--url u] [--force]
                                 --force is required to clear daily cookies
  storage [--area session] [--get k|--set k=v|--remove k|--clear]
  dialog [--accept|--dismiss]    Handle a pending JavaScript dialog
  dialog-policy <policy>         accept | dismiss | manual (default: dismiss)
  emulate [--offline] [--latency ms] [--width px --height px] [--reset]
  downloads                      List downloads

COMMON FLAGS
  --tab <id|8-char-id|url-substring|index|active>  Target tab
  --uid <eN>                                   Element ref from snapshot
  --session <id>                               Session for tab routing and leases
  --cdp-session <id>                           Raw CDP flat session (cdp command)
  --frame <id|url-substring>                   iframe for eval/text/html/wait
  --json                                       Machine-readable output
  --timeout <ms>                               Request timeout
  --force                                      Override actionability or a tab lease

MCP
  dshedge-mcp                   MCP stdio server (12 browser tools)

EXAMPLES
  dshedge start https://example.com
  dshedge snapshot --boxes
  dshedge click --uid e3
  dshedge type --uid e5 "hello" --clear
  dshedge eval "document.title"
  dshedge route add "*api/*" --status 200 --body '{"ok":true}'
  dshedge state save C:\\temp\\auth.json
  dshedge cdp Runtime.evaluate '{"expression":"1+1"}' --tab browser
`;

async function main() {
  const argv = process.argv.slice(2);
  const { flags, pos } = parseArgs(argv);
  let cmd = (pos.shift() || 'help').toLowerCase();

  if (cmd === 'live') {
    const sub = (pos.shift() || '').toLowerCase();
    if (!sub) throw new Error('live needs a subcommand: ensure, status, tabs, eval, click, ...');
    if (sub === 'install' || sub === 'ensure' || sub === 'auto-install') {
      cmd = 'live-ensure';
    } else if (sub === 'restart') {
      cmd = 'live-restart';
    } else if (sub === 'status') {
      cmd = 'live-status';
    } else {
      flags.live = true;
      cmd = sub;
    }
  }

  if (cmd === 'help' || flags.help) {
    process.stdout.write(help);
    return;
  }

  switch (cmd) {
    case 'start':
    case 'ensure': {
      const data = await call('/ensure', { headless: Boolean(flags.headless) }, flags);
      if (pos[0]) await call('/navigate', { url: pos[0], wait: true, timeout: Number(flags.timeout || 45000) }, flags);
      emit(flags, data, (d) => {
        process.stdout.write(`Edge ${d.browser} ready\nprofile: ${d.profile}\ncdp: http://127.0.0.1:${d.cdpPort}\n`);
        printTabs(d.tabs);
      });
      return;
    }

    case 'stop':
    case 'shutdown': {
      const state = readState();
      const closeEdge = Boolean(flags.edge || flags.all);
      if (!state?.port) {
        // Even with no state file, --all should still close the automation Edge.
        if (closeEdge) killAutomationEdge();
        if (flags.json) process.stdout.write(JSON.stringify({ ok: true, stopped: false, reason: 'not running' }) + '\n');
        else process.stdout.write('bridge is not running\n');
        return;
      }
      try {
        const data = await rawCall(state, '/shutdown', { closeEdge }, 5000);
        for (let i = 0; i < 30; i++) {
          if (!(await health(state.port))) break;
          await sleep(100);
        }
        if (closeEdge) {
          killAutomationEdge();
          await sleep(1200);
        }
        if (flags.json) {
          process.stdout.write(JSON.stringify({ ok: true, stopped: true, closeEdge: Boolean(data.closeEdge) }) + '\n');
        } else {
          process.stdout.write(data.closeEdge ? 'bridge stopped, Edge closed\n' : 'bridge stopped\n');
        }
      } catch {
        if (closeEdge) killAutomationEdge();
        // If the port still answers with this pid, the daemon is alive even
        // though /shutdown failed; don't declare it stale.
        const live = await health(state.port);
        if (live?.pid === state.pid) {
          try {
            process.kill(state.pid);
            if (flags.json) process.stdout.write(JSON.stringify({ ok: true, stopped: true, killed: true }) + '\n');
            else process.stdout.write('bridge process killed\n');
          } catch {
            if (flags.json) process.stdout.write(JSON.stringify({ ok: true, stopped: true, killed: false }) + '\n');
            else process.stdout.write('bridge was not running\n');
          }
          return;
        }
        if (!Number.isInteger(Number(state.pid)) || !pidIsBridge(state.pid)) {
          if (flags.json) process.stdout.write(JSON.stringify({ ok: true, stopped: false, reason: 'stale state' }) + '\n');
          else process.stdout.write('bridge is not running (stale state)\n');
          return;
        }
        try {
          process.kill(state.pid);
          if (flags.json) process.stdout.write(JSON.stringify({ ok: true, stopped: true, killed: true }) + '\n');
          else process.stdout.write('bridge process killed\n');
        } catch {
          if (flags.json) process.stdout.write(JSON.stringify({ ok: true, stopped: true, killed: false }) + '\n');
          else process.stdout.write('bridge was not running\n');
        }
      }
      return;
    }

    case 'status': {
      const state = readState();
      const h = state?.port ? await health(state.port) : null;
      const safeState = state ? { ...state, token: state.token ? '[redacted]' : undefined } : null;
      const data = { running: Boolean(h), state: safeState, health: h };
      emit(flags, data, (d) => {
        if (!d.running) {
          process.stdout.write('bridge: stopped\n');
          process.stdout.write(`profile: ${path.join(DATA_DIR, 'edge-profile')}\n`);
          return;
        }
        process.stdout.write(
          `bridge: running pid=${d.state?.pid ?? '?'} http=127.0.0.1:${d.state.port} cdp=127.0.0.1:${d.health.cdpPort}\n`,
        );
        process.stdout.write(`automation edge: ${d.health.edge || 'not connected'}\n`);
        process.stdout.write(`automation profile: ${d.state?.profile || d.health.profile || path.join(DATA_DIR, 'edge-profile')}\n`);
        process.stdout.write(`edge connected: ${d.health.edgeConnected ? 'yes' : 'no'}\n`);
        const live = d.health.live;
        if (live) {
          process.stdout.write(
            `live: ${live.connected ? 'connected' : 'disconnected'}  cdp=127.0.0.1:${live.port}  profile=${path.join(DATA_DIR, 'edge-daily')}\n`,
          );
          if (!live.connected) process.stdout.write('  run: dshedge live ensure\n');
        }
      });
      return;
    }

    case 'live-status': {
      const data = await call('/live/status', {}, flags);
      emit(flags, data, (d) => {
        if (!d.connected) {
          process.stdout.write('daily Edge: not connected (no CDP on the live port)\n');
          process.stdout.write('run: dshedge live ensure\n');
          return;
        }
        process.stdout.write(`daily Edge: connected  cdp=127.0.0.1:${d.cdpPort}  tabs=${d.tabs.length}\n`);
        for (const tab of d.tabs) {
          process.stdout.write(`${tab.active ? '*' : ' '} ${tab.index}  ${String(tab.id).slice(0, 8)}  ${clip(tab.title || '', 60)}  ${clip(tab.url, 100)}\n`);
        }
      });
      return;
    }

    case 'live-ensure': {
      if (!flags.json) process.stdout.write('ensuring the daily Edge profile has CDP...\n');
      const data = await call('/live/ensure', {}, flags);
      const tabs = await call('/tabs', { live: true }, flags);
      emit(flags, { ...data, tabs: tabs.tabs }, (d) => {
        process.stdout.write(`daily Edge: connected  profile=${d.profile}  cdp=127.0.0.1:${d.cdpPort}\n`);
        printTabs(d.tabs);
      });
      return;
    }

    case 'live-restart': {
      if (!flags.json) process.stdout.write('restarting the daily Edge profile...\n');
      const data = await call('/live/restart', {}, flags);
      const tabs = await call('/tabs', { live: true }, flags);
      emit(flags, { ...data, tabs: tabs.tabs }, (d) => {
        process.stdout.write(`daily Edge: restarted  profile=${d.profile}  cdp=127.0.0.1:${d.cdpPort}\n`);
        printTabs(d.tabs);
      });
      return;
    }

    case 'detach': {
      const data = await call('/tabs/detach', {
        tab: pos[0] ?? flags.tab,
        force: Boolean(flags.force),
      }, flags);
      emit(flags, data, (d) => process.stdout.write(`detached ${d.tab}\n`));
      return;
    }

    case 'tabs': {
      const data = await call('/tabs', {}, flags);
      emit(flags, data, (d) => printTabs(d.tabs));
      return;
    }

    case 'new': {
      const data = await call('/tabs/new', { url: pos[0] || 'about:blank', wait: !flags['no-wait'] }, flags);
      emit(flags, data, (d) => {
        process.stdout.write(`opened ${d.tab}\n`);
        printTabs(d.tabs);
      });
      return;
    }

    case 'close': {
      const data = await call('/tabs/close', { tab: pos[0] ?? flags.tab, force: Boolean(flags.force) }, flags);
      emit(flags, data, (d) => {
        process.stdout.write(`closed ${d.closed}\n`);
        printTabs(d.tabs);
      });
      return;
    }

    case 'activate':
    case 'use': {
      if (!pos[0] && !flags.tab) throw new Error('activate needs a tab');
      const data = await call('/tabs/activate', {
        tab: pos[0] ?? flags.tab,
        force: Boolean(flags.force),
      }, flags);
      emit(flags, data, () => process.stdout.write('activated\n'));
      return;
    }

    case 'open':
    case 'goto':
    case 'navigate': {
      if (!pos[0]) throw new Error('open needs a URL');
      const data = await call('/navigate', {
        tab: flags.tab,
        url: pos[0],
        wait: !flags['no-wait'],
        timeout: Number(flags.timeout || 45000),
      }, flags);
      emit(flags, data, (d) => {
        process.stdout.write(`${d.url}\n`);
        if (d.title) process.stdout.write(`${d.title}\n`);
      });
      return;
    }

    case 'history': {
      const data = await call('/history', {}, flags);
      emit(flags, data, (d) => {
        for (const e of d.entries) {
          process.stdout.write(`${e.index === d.currentIndex ? '*' : ' '} ${e.index}  ${clip(e.title || '', 60)}  ${clip(e.url, 120)}\n`);
        }
      });
      return;
    }

    case 'back':
    case 'forward':
    case 'reload': {
      const pathname = `/${cmd}`;
      const body = { tab: flags.tab, wait: !flags['no-wait'], timeout: Number(flags.timeout || 30000) };
      if (cmd === 'reload') body.ignoreCache = Boolean(flags.hard);
      const data = await call(pathname, body, flags);
      emit(flags, data, (d) => {
        process.stdout.write(`${d.url}\n`);
        if (d.title) process.stdout.write(`${d.title}\n`);
      });
      return;
    }

    case 'window': {
      let action;
      if (flags.maximize) action = 'maximize';
      else if (flags.minimize) action = 'minimize';
      else if (flags.fullscreen) action = 'fullscreen';
      else if (flags.normal || flags.width || flags.height || flags.left || flags.top) action = 'normal';
      if (['maximize', 'minimize', 'fullscreen'].includes(action) && (flags.width || flags.height || flags.left || flags.top)) {
        throw new Error('window state flags (--maximize/--minimize/--fullscreen) cannot be combined with bounds');
      }
      const body = { tab: flags.tab, action };
      for (const key of ['width', 'height', 'left', 'top']) {
        if (flags[key] !== undefined) {
          const n = Number(flags[key]);
          if (!Number.isFinite(n) || n < 0) throw new Error(`--${key} must be a non-negative number`);
          body[key] = n;
        }
      }
      const data = await call('/window', body, flags);
      emit(flags, data, (d) => {
        const b = d.bounds || {};
        process.stdout.write(
          `window ${d.windowId}  state=${b.windowState || '?'}  ${b.width ?? '?'}x${b.height ?? '?'}  at ${b.left ?? '?'},${b.top ?? '?'}\n`,
        );
      });
      return;
    }

    case 'frames': {
      const data = await call('/frames', {}, flags);
      emit(flags, data, (d) => {
        for (const f of d.frames) {
          process.stdout.write(`${'  '.repeat(f.depth)}${String(f.id).slice(0, 8)}  ${clip(f.name || '', 40)}  ${clip(f.url, 110)}\n`);
        }
      });
      return;
    }

    case 'eval':
    case 'js': {
      let expression = pos.join(' ');
      if (flags.file) expression = fs.readFileSync(flags.file === '-' ? 0 : flags.file, 'utf8');
      if (!expression) throw new Error('eval needs an expression or --file');
      const data = await call('/eval', {
        tab: flags.tab,
        expression,
        awaitPromise: !flags['no-await'],
        returnByValue: true,
        frame: flags.frame,
        timeout: Number(flags.timeout || 120000),
      }, flags);
      emit(flags, data, (d) => {
        if (typeof d.value === 'string') process.stdout.write(d.value + '\n');
        else if (d.value === undefined) process.stdout.write('undefined\n');
        else process.stdout.write(JSON.stringify(d.value, null, 2) + '\n');
      });
      return;
    }

    case 'shot':
    case 'screenshot': {
      const file = pos[0] || flags.path;
      const data = await call('/screenshot', {
        tab: flags.tab,
        file: file ? path.resolve(file) : undefined,
        fullPage: Boolean(flags.full),
        selector: flags.selector,
        format: flags.format || 'png',
        quality: flags.quality ? Number(flags.quality) : undefined,
      }, flags);
      emit(flags, data, (d) => {
        process.stdout.write(`${d.path}\n${d.width || '?'}x${d.height || '?'} ${d.bytes} bytes\n`);
        if (d.warning) process.stdout.write(`warning: ${d.warning}\n`);
        if (flags.open) openPath(d.path);
      });
      return;
    }

    case 'click': {
      const data = await call('/click', {
        tab: flags.tab,
        selector: pos[0] || flags.selector,
        uid: flags.uid,
        x: flags.x !== undefined ? Number(flags.x) : undefined,
        y: flags.y !== undefined ? Number(flags.y) : undefined,
        button: flags.button || 'left',
        count: flags.count === undefined ? 1 : Number(flags.count),
        force: Boolean(flags.force),
        includeSnapshot: Boolean(flags['include-snapshot']),
      }, flags);
      emit(flags, data, (d) => {
        if (d.forced && !d.element) {
          process.stdout.write(d.dialogPending ? 'clicked (forced); a JavaScript dialog is open\n' : 'clicked (forced, actionability skipped)\n');
        } else {
          process.stdout.write(`clicked ${d.element ? `${d.element.tag} "${clip(d.element.text, 60)}"` : `${d.x},${d.y}`}\n`);
        }
        if (d.changed && Object.keys(d.changed).length) process.stdout.write(`changed: ${JSON.stringify(d.changed)}\n`);
        if (d.dialogPending) process.stdout.write('a JavaScript dialog is open; handle it with "dshedge dialog"\n');
      });
      return;
    }

    case 'type': {
      const selector = flags.selector ?? pos[0];
      let text = flags.text ?? (flags.selector || flags.uid ? pos.join(' ') : pos.slice(1).join(' '));
      if (typeof text !== 'string') text = String(text ?? '');
      if (!selector && !flags.uid) throw new Error('type needs a selector or --uid, or --selector with --text');
      const data = await call('/type', {
        tab: flags.tab,
        selector,
        uid: flags.uid,
        text,
        clear: Boolean(flags.clear),
        submit: Boolean(flags.submit),
        delay: flags.delay ? Number(flags.delay) : 0,
        force: Boolean(flags.force),
        includeSnapshot: Boolean(flags['include-snapshot']),
      }, flags);
      emit(flags, data, (d) => {
        process.stdout.write(`typed ${d.length} characters\n`);
        if (d.changed && Object.keys(d.changed).length) process.stdout.write(`changed: ${JSON.stringify(d.changed)}\n`);
      });
      return;
    }

    case 'press':
    case 'key': {
      const keys = pos.length ? (pos.length === 1 ? pos[0] : pos) : flags.keys;
      if (!keys) throw new Error('press needs a key combo, e.g. "Control+a" or "Enter"');
      const data = await call('/press', { tab: flags.tab, keys }, flags);
      emit(flags, data, () => process.stdout.write('pressed\n'));
      return;
    }

    case 'hover': {
      if (!pos[0] && !flags.selector && !flags.uid && flags.x === undefined && flags.y === undefined) {
        throw new Error('hover needs a selector, uid or --x/--y');
      }
      const data = await call('/hover', {
        tab: flags.tab,
        selector: pos[0] || flags.selector,
        uid: flags.uid,
        force: Boolean(flags.force),
        x: flags.x !== undefined ? Number(flags.x) : undefined,
        y: flags.y !== undefined ? Number(flags.y) : undefined,
      }, flags);
      emit(flags, data, () => process.stdout.write('hovered\n'));
      return;
    }

    case 'scroll': {
      const data = await call('/scroll', {
        tab: flags.tab,
        selector: flags.selector,
        uid: flags.uid,
        force: Boolean(flags.force),
        x: flags.x !== undefined ? Number(flags.x) : undefined,
        y: flags.y !== undefined ? Number(flags.y) : undefined,
        deltaX: Number(flags.dx || 0),
        deltaY: flags.dy === undefined ? 600 : Number(flags.dy),
      }, flags);
      emit(flags, data, (d) => process.stdout.write(`scrolled ${d.deltaX},${d.deltaY}\n`));
      return;
    }

    case 'wait': {
      const selector = pos[0] || flags.selector;
      const fn = flags.fn;
      if (!selector && !fn) throw new Error('wait needs a selector or --fn');
      const waitTimeout = Number(flags.timeout || 20000);
      const data = await call('/wait', {
        tab: flags.tab,
        selector,
        fn,
        frame: flags.frame,
        timeout: waitTimeout,
      }, { ...flags, timeout: waitTimeout + 5000 });
      emit(flags, data, () => process.stdout.write('ready\n'));
      return;
    }

    case 'text': {
      const data = await call('/text', { tab: flags.tab, selector: pos[0] || flags.selector, frame: flags.frame }, flags);
      emit(flags, data, (d) => {
        process.stdout.write(d.text + '\n');
        if (d.truncated) process.stderr.write(`warning: text truncated to ${d.returned} of ${d.length} chars\n`);
      });
      return;
    }

    case 'html': {
      const data = await call('/html', {
        tab: flags.tab,
        selector: pos[0] || flags.selector,
        outer: !flags.inner,
        frame: flags.frame,
      }, flags);
      emit(flags, data, (d) => {
        process.stdout.write(d.html + '\n');
        if (d.truncated) process.stderr.write(`warning: html truncated to ${d.returned} of ${d.length} chars\n`);
      });
      return;
    }

    case 'snapshot':
    case 'snap': {
      const data = await call('/snapshot', {
        tab: flags.tab,
        maxNodes: flags['max-nodes'] !== undefined ? intFlag(flags['max-nodes'], '--max-nodes') : undefined,
        depth: flags.depth !== undefined ? intFlag(flags.depth, '--depth') : undefined,
        boxes: Boolean(flags.boxes),
        find: flags.find,
        frame: flags.frame,
      }, flags);
      emit(flags, data, (d) => {
        process.stdout.write(`${d.title || ''} — ${d.url}\n${d.text}\n`);
        if (d.truncated) {
          process.stderr.write(`warning: snapshot truncated to ${d.nodes} of ${d.totalNodes} nodes (use --max-nodes)\n`);
        }
      });
      return;
    }

    case 'console':
    case 'logs': {
      const data = await call('/console', {
        tab: flags.tab,
        clear: Boolean(flags.clear),
        level: flags.level,
        filter: flags.filter,
      }, flags);
      emit(flags, data, (d) => {
        for (const e of d.entries) {
          process.stdout.write(`[${fmtTime(e.at)}] ${String(e.level).toUpperCase().padEnd(9)} ${e.text}\n`);
        }
        process.stdout.write(`(${d.count} entries)\n`);
      });
      return;
    }

    case 'net':
    case 'network': {
      const data = await call('/network', {
        tab: flags.tab,
        clear: Boolean(flags.clear),
        filter: flags.filter,
        failedOnly: Boolean(flags['failed-only']),
      }, flags);
      emit(flags, data, (d) => {
        for (const e of d.entries) {
          const status = e.failed ? 'ERR' : e.status || '---';
          const size = e.encodedDataLength !== undefined ? `${Math.round(e.encodedDataLength / 1024)}k` : '';
          process.stdout.write(
            `${String(status).padEnd(4)} ${String(e.method || '').padEnd(6)} ${String(e.resourceType || '').padEnd(10)} ${size.padEnd(6)} ${clip(e.url, 120)}  ${e.requestId}\n`,
          );
        }
        process.stdout.write(`(${d.count} requests)\n`);
      });
      return;
    }

    case 'body': {
      if (!pos[0]) throw new Error('body needs a requestId');
      const data = await call('/network/body', { tab: flags.tab, requestId: pos[0] }, flags);
      emit(flags, data, (d) => {
        process.stdout.write(d.body + '\n');
        if (d.base64Encoded) process.stdout.write('(base64 encoded)\n');
      });
      return;
    }

    case 'route': {
      const action = (pos[0] || 'list').toLowerCase();
      const route = {};
      if (action === 'add') {
        const pattern = pos[1] || flags.pattern;
        if (!pattern) throw new Error('route add needs a pattern, e.g. "*api/data*"');
        route.pattern = pattern;
        route.status = flags.status !== undefined ? Number(flags.status) : 200;
        route.contentType = flags['content-type'] || 'application/json';
        route.abort = Boolean(flags.abort);
        if (flags['body-file']) route.body = fs.readFileSync(flags['body-file'], 'utf8');
        else if (flags.body !== undefined) route.body = String(flags.body);
        if (flags.headers) route.headers = JSON.parse(String(flags.headers));
      }
      const data = await call('/route', { tab: flags.tab, action, route }, flags);
      emit(flags, data, (d) => {
        const list = d.routes || [];
        for (const item of list) {
          process.stdout.write(
            `${item.abort ? 'abort' : `status=${item.status || 200}`}  ${item.pattern}  ${item.contentType || ''}\n`,
          );
        }
        process.stdout.write(`(${list.length} routes, interception ${d.enabled ? 'on' : 'off'})\n`);
      });
      return;
    }

    case 'cookies': {
      const body = { tab: flags.tab, action: 'get', urls: flags.url ? [flags.url] : undefined, force: Boolean(flags.force) };
      if (flags.clear) body.action = 'clear';
      else if (flags.set) {
        const raw = String(flags.set);
        const eq = raw.indexOf('=');
        if (eq === -1) throw new Error('--set needs name=value');
        body.action = 'set';
        body.cookie = {
          name: raw.slice(0, eq),
          value: raw.slice(eq + 1),
          domain: flags.domain,
          url: flags.url,
          path: flags.path,
          secure: Boolean(flags.secure),
          httpOnly: Boolean(flags['http-only']),
          sameSite: flags['same-site'],
        };
      }
      const data = await call('/cookies', body, flags);
      emit(flags, data, (d) => {
        if (d.cookies) {
          for (const c of d.cookies) process.stdout.write(`${c.domain}${c.path} ${c.name}=${clip(c.value, 80)}\n`);
          process.stdout.write(`(${d.cookies.length} cookies)\n`);
        } else {
          process.stdout.write('ok\n');
        }
      });
      return;
    }

    case 'storage': {
      let action = 'get';
      if (flags.clear) action = 'clear';
      else if (flags.remove) action = 'remove';
      else if (flags.set) action = 'set';
      let key;
      let value;
      if (action === 'set') {
        const raw = String(flags.set);
        const eq = raw.indexOf('=');
        if (eq === -1) throw new Error('--set needs key=value');
        key = raw.slice(0, eq);
        value = raw.slice(eq + 1);
      } else {
        key = flags.get ?? flags.remove;
      }
      const data = await call('/storage', {
        tab: flags.tab,
        area: flags.area || 'local',
        action,
        key,
        value,
        force: Boolean(flags.force),
      }, flags);
      emit(flags, data, (d) => {
        if (['set', 'remove', 'clear'].includes(action)) process.stdout.write('ok\n');
        else if (typeof d.value === 'string') process.stdout.write(d.value + '\n');
        else process.stdout.write(JSON.stringify(d.value, null, 2) + '\n');
      });
      return;
    }

    case 'state': {
      const action = (pos[0] || 'save').toLowerCase();
      const file = pos[1] || flags.file;
      if (!file) throw new Error('state needs a file path, e.g. "dshedge state save auth.json"');
      const resolved = path.resolve(file);
      if (path.resolve(resolved) === path.resolve(STATE_FILE)) {
        throw new Error('refusing to overwrite the bridge state file; choose another path');
      }
      if (action === 'save') {
        const data = await call('/state', { tab: flags.tab, action: 'save' }, flags);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, JSON.stringify(data, null, 2));
        emit(flags, { ok: true, path: resolved, cookies: data.cookies.length, localStorage: Object.keys(data.localStorage).length }, (d) => {
          process.stdout.write(`${d.path}\n${d.cookies} cookies, ${d.localStorage} localStorage keys\n`);
        });
        return;
      }
      if (action === 'load') {
        if (!fs.existsSync(resolved)) throw new Error(`state file not found: ${resolved}`);
        const state = JSON.parse(fs.readFileSync(resolved, 'utf8'));
        const data = await call('/state', { tab: flags.tab, action: 'load', state }, flags);
        emit(flags, data, (d) => process.stdout.write(`loaded ${d.cookies} cookies, ${d.localStorage} localStorage keys\n`));
        return;
      }
      throw new Error('state needs save or load');
    }

    case 'upload': {
      if (!pos[0]) throw new Error('upload needs a selector');
      const files = flags.file ? (Array.isArray(flags.file) ? flags.file : [flags.file]) : pos.slice(1);
      if (!files.length) throw new Error('upload needs at least one file');
      const data = await call('/upload', { tab: flags.tab, selector: pos[0], files: files.map((f) => path.resolve(f)) }, flags);
      emit(flags, data, (d) => process.stdout.write(`uploaded ${d.files.length} file(s)\n`));
      return;
    }

    case 'pdf': {
      const file = pos[0] || flags.path;
      const data = await call('/pdf', {
        tab: flags.tab,
        file: file ? path.resolve(file) : undefined,
        landscape: Boolean(flags.landscape),
      }, flags);
      emit(flags, data, (d) => process.stdout.write(`${d.path}\n${d.bytes} bytes\n`));
      return;
    }

    case 'dialog': {
      const wantsAction = Boolean(flags.accept || flags.dismiss);
      const data = await call('/dialog', {
        tab: flags.tab,
        accept: wantsAction ? Boolean(flags.accept) : undefined,
        dismiss: flags.dismiss ? true : undefined,
        promptText: flags.text || flags.prompt,
        policy: flags.policy,
      }, flags);
      emit(flags, data, (d) => process.stdout.write(d.dialog ? `${d.dialog.type}: ${d.dialog.message}\n` : 'no dialog\n'));
      return;
    }

    case 'dialog-policy': {
      const policy = pos[0];
      if (!policy) throw new Error('dialog-policy needs accept, dismiss or manual');
      const data = await call('/dialog/policy', { tab: flags.tab, policy }, flags);
      emit(flags, data, (d) => process.stdout.write(`dialog policy: ${d.policy}\n`));
      return;
    }

    case 'emulate': {
      const data = await call('/emulate', {
        tab: flags.tab,
        offline: flags.offline ? true : undefined,
        latency: flags.latency !== undefined ? Number(flags.latency) : undefined,
        downloadKbps: flags.download !== undefined ? Number(flags.download) : undefined,
        uploadKbps: flags.upload !== undefined ? Number(flags.upload) : undefined,
        width: flags.width !== undefined ? Number(flags.width) : undefined,
        height: flags.height !== undefined ? Number(flags.height) : undefined,
        deviceScaleFactor: flags.scale !== undefined ? Number(flags.scale) : undefined,
        mobile: flags.mobile ? true : undefined,
        userAgent: flags.ua,
        reset: Boolean(flags.reset),
      }, flags);
      emit(flags, data, () => process.stdout.write('emulation updated\n'));
      return;
    }

    case 'cdp': {
      if (!pos[0]) throw new Error('cdp needs a method, e.g. Runtime.evaluate');
      let params = {};
      if (pos[1]) params = JSON.parse(pos[1]);
      else if (flags.params) params = JSON.parse(String(flags.params));
      const data = await call('/cdp', {
        tab: flags.tab === 'browser' ? 'browser' : flags.tab,
        method: pos[0],
        params,
        sessionId: flags['cdp-session'],
        timeout: Number(flags.timeout || 120000),
      }, flags);
      emit(flags, data, (d) => process.stdout.write(JSON.stringify(d.result, null, 2) + '\n'));
      return;
    }

    case 'devtools': {
      const data = await call('/devtools', { tab: pos[0] || flags.tab }, flags);
      emit(flags, data, (d) => {
        process.stdout.write(d.url + '\n');
        if (flags.open) openUrl(d.url);
      });
      return;
    }

    case 'downloads': {
      const data = await call('/downloads', {}, flags);
      emit(flags, data, (d) => {
        for (const item of d.downloads) {
          process.stdout.write(`${item.state.padEnd(10)} ${clip(item.suggestedFilename, 60)}  ${clip(item.url, 100)}\n`);
        }
        const where = d.managed ? `in ${d.directory}` : '(daily profile, no private download directory)';
        process.stdout.write(`(${d.downloads.length}) ${where}\n`);
      });
      return;
    }

    case 'profile': {
      const st = readState();
      const h = st?.port ? await health(st.port) : null;
      const profile = st?.profile || h?.profile || path.join(DATA_DIR, 'edge-profile');
      emit(flags, { profile, exists: fs.existsSync(profile) }, (d) => {
        process.stdout.write(d.profile + '\n');
        if (flags.open) openPath(d.profile);
      });
      return;
    }

    case 'version': {
      process.stdout.write(`dshedge ${VERSION}\n`);
      return;
    }

    default:
      process.stderr.write(`unknown command: ${cmd}\n\n`);
      process.stdout.write(help);
      process.exitCode = 2;
  }
}

main().catch((err) => {
  process.stderr.write(`error: ${err.message}\n`);
  process.exitCode = 1;
});
