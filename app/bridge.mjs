// DSH Edge bridge: long-lived local daemon that launches/attaches Edge over CDP
// and exposes a small JSON API on 127.0.0.1.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { Cdp, CdpError } from './cdp.mjs';
import { PageSession } from './page.mjs';
import { VERSION } from './version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
const DATA_DIR = process.env.DSH_EDGE_DATA || path.join(HOME, '.dsh', 'browser');
const PROFILE_DIR = path.join(DATA_DIR, 'edge-profile');
const DAILY_PROFILE = path.join(DATA_DIR, 'edge-daily');
const SHOTS_DIR = path.join(DATA_DIR, 'screenshots');
const DOWNLOADS_DIR = path.join(DATA_DIR, 'downloads');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'bridge.log');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const LIVE_CDP_PORT = Number(process.env.DSH_EDGE_LIVE_CDP_PORT || 9449);

const BRIDGE_PORT = Number(process.env.DSH_EDGE_BRIDGE_PORT || 9333);
const CDP_PORT = Number(process.env.DSH_EDGE_CDP_PORT || 9334);
const CDP_ORIGIN = `http://127.0.0.1:${CDP_PORT}`;
const stateToken = crypto.randomBytes(24).toString('hex');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isInternalTargetUrl(url) {
  return /^(edge|chrome|devtools|chrome-extension|extension):/i.test(String(url || ''));
}

for (const dir of [DATA_DIR, PROFILE_DIR, SHOTS_DIR, DOWNLOADS_DIR, LOG_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

try {
  if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 5 * 1024 * 1024) {
    fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  }
} catch {
  /* ignore */
}
let logBytes = 0;
try {
  logBytes = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE).size : 0;
} catch {
  /* ignore */
}

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args
    .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ')}`;
  try {
    process.stdout.write(line + '\n');
  } catch {
    /* ignore */
  }
  try {
    fs.appendFileSync(LOG_FILE, line + '\n');
    logBytes += Buffer.byteLength(line) + 1;
    if (logBytes > 5 * 1024 * 1024) {
      try {
        fs.unlinkSync(`${LOG_FILE}.1`);
      } catch {
        /* no previous file */
      }
      fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
      logBytes = 0;
    }
  } catch {
    /* ignore */
  }
}

async function fetchJson(url, timeout = 3000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function findEdge() {
  const candidates = [
    process.env.DSH_EDGE_PATH,
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe', '/ve'],
      { encoding: 'utf8', windowsHide: true },
    );
    const match = out.match(/REG_SZ\s+(.+?)\s*$/m);
    if (match) {
      const found = match[1].trim().replace(/^"|"$/g, '');
      if (fs.existsSync(found)) return found;
    }
  } catch {
    /* ignore */
  }
  throw new Error('Microsoft Edge (msedge.exe) not found. Set DSH_EDGE_PATH to its full path.');
}

async function cdpVersion(port = CDP_PORT) {
  try {
    return await fetchJson(`http://127.0.0.1:${port}/json/version`, 1500);
  } catch {
    return null;
  }
}

function killProcessesUsingProfile(profileDir = PROFILE_DIR) {
  const needle = profileDir.replace(/'/g, "''");
  const find =
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | ` +
    `Where-Object { $_.CommandLine -and $_.CommandLine.ToLower().Contains('${needle}'.ToLower()) }`;
  const script =
    `${find} | ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue } | ` +
    'ForEach-Object { $_.CloseMainWindow() | Out-Null }; ' +
    'Start-Sleep -Seconds 2; ' +
    `${find} | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 20000,
    });
  } catch {
    /* ignore */
  }
}

function edgeProcessesUsingProfile(profileDir = PROFILE_DIR) {
  try {
    const script =
      'Get-CimInstance Win32_Process -Filter "Name=\'msedge.exe\'" | Select-Object -ExpandProperty CommandLine';
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    return out
      .split(/\r?\n/)
      .filter((line) => line.toLowerCase().includes(profileDir.toLowerCase()))
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function ensureEdge({
  headless = false,
  url,
  profileDir = PROFILE_DIR,
  cdpPort = CDP_PORT,
  restore = false,
  killOthers = false,
} = {}) {
  const existing = await cdpVersion(cdpPort);
  if (existing) return existing;

  if (killOthers) {
    killProcessesUsingProfile(profileDir);
    await sleep(2500);
  }

  const edge = findEdge();
  const args = [
    `--remote-debugging-port=${cdpPort}`,
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--noerrdialogs',
    '--disable-session-crashed-bubble',
    ...(profileDir === DAILY_PROFILE ? [] : ['--disable-blink-features=AutomationControlled', '--disable-sync']),
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=msEdgeFirstRunExperience,CalculateNativeWinOcclusion,msEdgeSleepingTabs,msEdgeTabPreloading',
    '--start-maximized',
    '--window-size=1600,1000',
    ...(restore ? ['--restore-last-session'] : []),
    ...(headless ? ['--headless=new', '--hide-scrollbars'] : []),
    url || 'about:blank',
  ];

  log('launching Edge', edge, args.join(' '));
  const child = spawn(edge, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();

  const deadline = Date.now() + 35000;
  while (Date.now() < deadline) {
    await sleep(300);
    const version = await cdpVersion(cdpPort);
    if (version) {
      log(`${profileDir === PROFILE_DIR ? 'Edge' : 'Edge (daily)'} CDP ready`, version.Browser);
      return version;
    }
  }

  const busy = edgeProcessesUsingProfile(profileDir);
  if (busy.length) {
    throw new Error(
      `Edge is already running with the profile (${profileDir}) but without the CDP port. ` +
        'Close that Edge window, then retry.',
    );
  }
  throw new Error(
    `Edge did not expose CDP on http://127.0.0.1:${cdpPort} within 35s. Try "dshedge stop --all" then "dshedge start", ` +
      `or check ${LOG_FILE}.`,
  );
}

class Browser {
  constructor({
    profileDir = PROFILE_DIR,
    cdpPort = CDP_PORT,
    label = 'automation',
    restore = false,
    killOthers = false,
  } = {}) {
    this.profileDir = profileDir;
    this.cdpPort = cdpPort;
    this.cdpOrigin = `http://127.0.0.1:${cdpPort}`;
    this.label = label;
    this.restore = restore;
    this.killOthers = killOthers;
    this.pages = new Map();
    this.browserCdp = null;
    this.activeId = null;
    this.sessions = new Map();
    this.owners = new Map();
    this.recentTargets = [];
    this.downloads = [];
    this.edgeInfo = null;
    this.headless = false;
    this.ensurePromise = null;
    this.attachPromises = new Map();
  }

  async ensure({ headless } = {}) {
    if (headless !== undefined) this.headless = Boolean(headless);
    if (this.browserCdp?.connected) return this.edgeInfo;
    if (this.ensurePromise) return this.ensurePromise;
    this.ensurePromise = this.#ensureOnce().finally(() => {
      this.ensurePromise = null;
    });
    return this.ensurePromise;
  }

  async #ensureOnce() {
    const version = await ensureEdge({
      headless: this.headless,
      profileDir: this.profileDir,
      cdpPort: this.cdpPort,
      restore: this.restore,
      killOthers: this.killOthers,
    });
    this.edgeInfo = version;
    const cdp = new Cdp(version.webSocketDebuggerUrl, { label: 'browser', timeout: 30000 });
    try {
      await cdp.connect();
      cdp.on('protocolError', (err) => log(`browser protocol error: ${err.message}`));
      this.browserCdp = cdp;
      cdp.on('*', (method, params) => this.#onBrowserEvent(method, params));
      cdp.on('close', () => {
        if (this.browserCdp === cdp) this.browserCdp = null;
      });
      await cdp.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
      // Never redirect the user's daily downloads into the bridge's private folder.
      if (this.profileDir === PROFILE_DIR) {
        await cdp
          .send('Browser.setDownloadBehavior', {
            behavior: 'allow',
            downloadPath: DOWNLOADS_DIR,
            eventsEnabled: true,
          })
          .catch(() => {});
      }
      return this.edgeInfo;
    } catch (err) {
      cdp.close();
      if (this.browserCdp === cdp) this.browserCdp = null;
      throw err;
    }
  }

  #onBrowserEvent(method, params) {
    if (method === 'Target.targetDestroyed') {
      const page = this.pages.get(params.targetId);
      if (page) {
        page.dispose();
        this.pages.delete(params.targetId);
      }
      for (const session of this.sessions.values()) {
        if (session.activeId === params.targetId) session.activeId = null;
      }
      this.owners.delete(params.targetId);
    } else if (method === 'Target.targetCreated') {
      const info = params.targetInfo || {};
      if (info.type === 'page' && info.targetId && info.url && !isInternalTargetUrl(info.url)) {
        this.recentTargets.push({
          id: info.targetId,
          url: info.url,
          title: info.title || '',
          openerId: info.openerId || null,
          at: Date.now(),
        });
        if (this.recentTargets.length > 100) this.recentTargets.shift();
      }
    } else if (method === 'Browser.downloadWillBegin') {
      this.downloads.push({
        guid: params.guid,
        url: params.url,
        suggestedFilename: params.suggestedFilename,
        at: Date.now(),
        state: 'started',
      });
      if (this.downloads.length > 500) this.downloads.shift();
    } else if (method === 'Browser.downloadProgress') {
      const item = this.downloads.find((d) => d.guid === params.guid);
      if (item) {
        item.state = params.state;
        item.receivedBytes = params.receivedBytes;
        item.totalBytes = params.totalBytes;
      }
    }
  }

  async listTargets({ ensure = true } = {}) {
    if (ensure) await this.ensure();
    try {
      return await fetchJson(`${this.cdpOrigin}/json/list`, 5000);
    } catch (err) {
      if (!ensure) throw new Error(`cannot list Edge targets: ${err.message}`);
      // A failed listing can be a transient hiccup on a busy machine. Only
      // reset when the browser socket is also dead; resetting a live browser
      // would orphan every attached page and every element ref with it.
      if (await this.#browserAlive()) {
        await sleep(300);
        return await fetchJson(`${this.cdpOrigin}/json/list`, 5000).catch((err2) => {
          throw new Error(`cannot list Edge targets: ${err2.message}`);
        });
      }
      log(`Edge is gone (${err.message}); reconnecting`);
      this.reset();
      await this.ensure();
      try {
        return await fetchJson(`${this.cdpOrigin}/json/list`, 5000);
      } catch (err2) {
        throw new Error(`cannot list Edge targets: ${err2.message}`);
      }
    }
  }

  session(id = 'default') {
    const key = String(id || 'default');
    let entry = this.sessions.get(key);
    if (!entry) {
      entry = { id: key, activeId: null, lastSeen: Date.now() };
      this.sessions.set(key, entry);
    }
    entry.lastSeen = Date.now();
    return entry;
  }

  activeFor(id = 'default') {
    return this.session(id).activeId;
  }

  setActive(id, targetId) {
    this.session(id).activeId = targetId;
  }

  newTargetsSince(timestamp) {
    return this.recentTargets.filter((target) => target.at >= timestamp);
  }

  // Tabs created or first mutated by a session acquire an owner. A different
  // session gets a clear TAB_BUSY instead of silently driving someone else's
  // tab; `force` is the explicit override.
  assertOwner(targetId, session = 'default', force = false) {
    const key = String(session || 'default');
    const owner = this.owners.get(targetId);
    if (!owner) {
      this.owners.set(targetId, key);
      return;
    }
    if (owner !== key && !force) {
      const err = new Error(`tab ${targetId} is owned by session "${owner}"; pass force to override`);
      err.code = 'TAB_BUSY';
      throw err;
    }
  }

  async #browserAlive() {
    if (!this.browserCdp?.connected) return false;
    try {
      await this.browserCdp.send('Browser.getVersion', {}, { timeout: 1500 });
      return true;
    } catch {
      return false;
    }
  }

  reset() {
    const cdp = this.browserCdp;
    this.browserCdp = null;
    this.edgeInfo = null;
    this.ensurePromise = null;
    for (const page of this.pages.values()) {
      try {
        page.dispose();
      } catch {
        /* ignore */
      }
    }
    this.pages.clear();
    this.attachPromises.clear();
    for (const session of this.sessions.values()) session.activeId = null;
    this.owners.clear();
    try {
      cdp?.close();
    } catch {
      /* ignore */
    }
  }

  async list({ ensure = true, session = 'default' } = {}) {
    const targets = (await this.listTargets({ ensure })).filter((t) => t.type === 'page');
    const activeId = this.activeFor(session);
    return targets.map((t, index) => ({
      index,
      id: t.id,
      url: t.url,
      title: t.title,
      active: t.id === activeId,
      attached: this.pages.has(t.id),
      owner: this.owners.get(t.id) || null,
    }));
  }

  async attach(targetId) {
    const existing = this.pages.get(targetId);
    if (existing?.connected) return existing;
    if (this.attachPromises.has(targetId)) return this.attachPromises.get(targetId);
    const promise = this.#attachOnce(targetId).finally(() => {
      this.attachPromises.delete(targetId);
    });
    this.attachPromises.set(targetId, promise);
    return promise;
  }

  async #attachOnce(targetId) {
    const targets = await this.listTargets();
    const target = targets.find((t) => t.id === targetId);
    if (!target) throw new Error(`tab not found: ${targetId}`);
    if (!target.webSocketDebuggerUrl) throw new Error(`tab has no debugger URL: ${targetId} (${target.url})`);

    const cdp = new Cdp(target.webSocketDebuggerUrl, { label: `tab:${targetId}`, timeout: 30000 });
    cdp.on('protocolError', (err) => log(`tab protocol error: ${err.message}`));
    const page = new PageSession({ target, cdp, log });
    page.live = this.label === 'live';
    page.defaultScreenshotPath = () =>
      path.join(SHOTS_DIR, `shot-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
    cdp.on('close', () => {
      page.connected = false;
      if (this.pages.get(targetId) === page) this.pages.delete(targetId);
    });
    try {
      await cdp.connect();
      await page.enable();
    } catch (err) {
      cdp.close();
      throw err;
    }
    this.pages.set(targetId, page);
    page.browser = this;
    return page;
  }

  async resolve(ref, opts = {}) {
    const target = await this.targetFor(ref, opts);
    return this.attach(target.id);
  }

  // One resolver for every command that names a tab: close, activate, detach,
  // navigation and the page routes all go through this. The rules are:
  // exact id, then a 4+ char id prefix, then a numeric index, then a unique
  // URL/title substring.
  async targetFor(ref, { targets, create = true, session = 'default' } = {}) {
    const sessionId = String(session || 'default');
    const list = (targets || (await this.listTargets())).filter((t) => t.type === 'page');
    const activeId = this.activeFor(sessionId);
    if (activeId && !list.some((t) => t.id === activeId)) this.setActive(sessionId, null);
    if (!list.length) {
      if (!create) throw new Error('no page targets are available');
      const id = await this.newTab('about:blank', { active: true, session: sessionId });
      const fresh = (await this.listTargets()).filter((t) => t.type === 'page');
      const created = fresh.find((t) => t.id === id);
      if (!created) throw new Error('created a tab but it did not appear in the target list');
      return created;
    }

    const isDefault = ref === undefined || ref === null || ref === '' || ref === 'active';
    if (isDefault) {
      const active = list.find((t) => t.id === this.activeFor(sessionId));
      const navigable = list.filter((t) => !isInternalTargetUrl(t.url));
      const target = active || navigable[0] || list[0];
      if (!this.activeFor(sessionId)) this.setActive(sessionId, target.id);
      return target;
    }

    const raw = String(ref);
    const lower = raw.toLowerCase();
    const exact = list.find((t) => t.id.toLowerCase() === lower);
    if (exact) return exact;

    if (/^[0-9a-f]{4,32}$/i.test(raw)) {
      const hits = list.filter((t) => t.id.toLowerCase().startsWith(lower));
      if (hits.length === 1) return hits[0];
      if (hits.length > 1) {
        throw new Error(`ambiguous tab id prefix: ${ref} matches ${hits.length} tabs`);
      }
    }

    if (/^\d+$/.test(raw)) {
      const index = Number(raw);
      if (Number.isInteger(index) && index >= 0 && index < list.length) return list[index];
    }

    const hits = list.filter((t) => (t.url || '').includes(raw) || (t.title || '').includes(raw));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      throw new Error(`ambiguous tab match: ${ref} matches ${hits.length} tabs; use an id or index`);
    }
    const available = list.map((t, i) => `${i}:${t.title || t.url}`).join(' | ');
    throw new Error(`tab not found: ${ref}. Available: ${available}`);
  }

  async newTab(url = 'about:blank', { active = true, wait = true, session = 'default' } = {}) {
    await this.ensure();
    const sessionId = String(session || 'default');
    const { targetId } = await this.browserCdp.send('Target.createTarget', { url });
    if (active) {
      this.setActive(sessionId, targetId);
      await this.browserCdp.send('Target.activateTarget', { targetId }).catch(() => {});
    }
    this.owners.set(targetId, sessionId);
    for (let i = 0; i < 60; i++) {
      const targets = await this.listTargets();
      if (targets.some((t) => t.id === targetId)) break;
      await sleep(100);
    }
    const page = await this.attach(targetId);
    if (wait) await page.waitForDocument({ url, timeout: 20000 });
    return targetId;
  }

  async activate(ref, { session = 'default', force = false } = {}) {
    const sessionId = String(session || 'default');
    const page = await this.resolve(ref, { session: sessionId });
    this.assertOwner(page.id, sessionId, force);
    this.setActive(sessionId, page.id);
    this.owners.set(page.id, sessionId);
    await this.browserCdp.send('Target.activateTarget', { targetId: page.id });
    await page.cdp.send('Page.bringToFront').catch(() => {});
    return { ok: true, tab: page.id };
  }

  async close(ref, { session = 'default', force = false } = {}) {
    await this.ensure();
    const sessionId = String(session || 'default');
    if ((ref === undefined || ref === null || ref === '' || ref === 'active') && !this.activeFor(sessionId)) {
      throw new Error('no active tab is known; pass an explicit tab id, url substring or index');
    }
    const target = await this.targetFor(ref, { create: false, session: sessionId });
    this.assertOwner(target.id, sessionId, force);
    const id = target.id;
    const page = this.pages.get(id);
    if (page) page.dispose();
    this.pages.delete(id);
    try {
      await this.browserCdp.send('Target.closeTarget', { targetId: id });
    } finally {
      for (const entry of this.sessions.values()) {
        if (entry.activeId === id) entry.activeId = null;
      }
      this.owners.delete(id);
    }
    return { ok: true, closed: id };
  }

  async detach(ref, { session = 'default', force = false } = {}) {
    const page = await this.resolve(ref, { session });
    this.assertOwner(page.id, session, force);
    page.dispose();
    this.pages.delete(page.id);
    for (const entry of this.sessions.values()) {
      if (entry.activeId === page.id) entry.activeId = null;
    }
    return { ok: true, tab: page.id };
  }

  async navigate(ref, url, opts) {
    const page = await this.resolve(ref);
    return page.navigate(url, opts);
  }

  async window(ref) {
    const page = await this.resolve(ref);
    const { windowId, bounds } = await this.browserCdp.send('Browser.getWindowForTarget', { targetId: page.id });
    return { tab: page.id, windowId, bounds };
  }

  async setWindow(ref, { action, left, top, width, height } = {}) {
    const page = await this.resolve(ref);
    const { windowId } = await this.browserCdp.send('Browser.getWindowForTarget', { targetId: page.id });
    let bounds;
    if (action === 'maximize') bounds = { windowState: 'maximized' };
    else if (action === 'minimize') bounds = { windowState: 'minimized' };
    else if (action === 'fullscreen') bounds = { windowState: 'fullscreen' };
    else if (action === undefined || action === 'normal') {
      for (const [name, value] of Object.entries({ left, top, width, height })) {
        if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
          throw new Error(`window ${name} must be a non-negative number`);
        }
      }
      // Edge ignores width/height when they are sent together with windowState.
      await this.browserCdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      const geo = {};
      if (Number.isFinite(left)) geo.left = left;
      if (Number.isFinite(top)) geo.top = top;
      if (Number.isFinite(width)) geo.width = width;
      if (Number.isFinite(height)) geo.height = height;
      let after = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (Object.keys(geo).length) {
          await this.browserCdp.send('Browser.setWindowBounds', { windowId, bounds: geo });
        }
        await sleep(200);
        after = await this.browserCdp.send('Browser.getWindowBounds', { windowId }).catch(() => null);
        if (!Number.isFinite(width) || after?.bounds?.width === width) break;
      }
      return { tab: page.id, windowId, bounds: after?.bounds || { windowState: 'normal' } };
    } else {
      throw new Error(`unknown window action: ${action} (use maximize, minimize, fullscreen, normal)`);
    }
    await this.browserCdp.send('Browser.setWindowBounds', { windowId, bounds });
    await sleep(150);
    const after = await this.browserCdp.send('Browser.getWindowBounds', { windowId }).catch(() => null);
    return { tab: page.id, windowId, bounds: after?.bounds || bounds };
  }

  async closeBrowser() {
    if (!this.browserCdp?.connected) return;
    await this.browserCdp.send('Browser.close', {}, { timeout: 3000 }).catch(() => {});
    this.browserCdp = null;
    this.pages.clear();
    for (const session of this.sessions.values()) session.activeId = null;
    this.owners.clear();
  }
}

const browser = new Browser();
const liveBrowser = new Browser({
  profileDir: DAILY_PROFILE,
  cdpPort: LIVE_CDP_PORT,
  label: 'live',
  restore: true,
  killOthers: true,
});

async function resolvePage(body, { create = false } = {}) {
  const opts = { session: body.session, create };
  if (body.live) return liveBrowser.resolve(body.tab, opts);
  return browser.resolve(body.tab, opts);
}

// Every acting command reports what changed since the previous state. That
// turns "ok" into something an agent can verify without another round trip.
async function actWithChange(page, body, fn) {
  const session = String(body.session || 'default');
  if (page.browser) {
    page.browser.assertOwner(page.id, session, Boolean(body.force));
    page.browser.setActive(session, page.id);
  }
  const since = Date.now();
  const settleMs = Number.isFinite(Number(body.settle)) ? Math.max(0, Number(body.settle)) : 300;
  const snapMax = body.includeSnapshot ? parseCount(body.maxNodes, 4000, 'maxNodes') : null;
  const snapDepth =
    body.includeSnapshot && body.depth !== undefined ? parseCount(body.depth, Infinity, 'depth') : Infinity;
  const tabsBefore = page.browser
    ? await page.browser.list({ ensure: false, session }).catch(() => [])
    : [];
  const before = await page.captureState();
  const result = await fn();
  await page.settle(settleMs);
  const after = await page.captureState();
  const changed = {};
  for (const key of ['url', 'title', 'generation', 'dialog']) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed[key] = after[key];
  }
  const beforeIds = new Set(tabsBefore.map((tab) => tab.id));
  const tabsAfter = page.browser
    ? await page.browser.list({ ensure: false, session }).catch(() => [])
    : [];
  const newTabs = tabsAfter.filter((tab) => !beforeIds.has(tab.id));
  if (!newTabs.length) {
    newTabs.push(...(page.browser?.newTargetsSince(since) || []));
  }
  if (newTabs.length) changed.newTabs = newTabs;
  const out = { ok: true, ...result, changed, settled: settleMs };
  if (body.includeSnapshot) {
    out.snapshot = await page.snapshot({
      maxNodes: snapMax,
      depth: snapDepth,
      boxes: Boolean(body.boxes),
    });
  }
  return out;
}

function parseCount(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' && typeof value !== 'string') {
    throw new Error(`${name} must be a non-negative integer`);
  }
  if (typeof value === 'string' && !value.trim()) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    req.setEncoding('utf8');
    let body = '';
    let size = 0;
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (failed) return;
      size += Buffer.byteLength(chunk);
      if (size > 8 * 1024 * 1024) {
        const err = new Error('request body too large (8 MB limit)');
        err.code = 'BODY_TOO_LARGE';
        fail(err);
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (failed) return;
      if (!body) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', (err) => fail(err));
  });
}

function sendJson(res, status, payload) {
  const data = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(data);
}

function tokenMatches(header, expected) {
  const supplied = Buffer.from(String(header || ''));
  const wanted = Buffer.from(String(expected || ''));
  return supplied.length === wanted.length && crypto.timingSafeEqual(supplied, wanted);
}

function hardenAcl(file) {
  if (process.platform !== 'win32') return;
  try {
    const user = process.env.USERNAME;
    if (!user) return;
    execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000,
    });
  } catch {
    /* ACL tightening is best-effort; the file already lives under the user profile */
  }
}

const routes = {
  '/ensure': async (body) => {
    const version = await browser.ensure({ headless: body.headless });
    if (body.url) {
      const page = await browser.resolve();
      await page.navigate(body.url, { wait: body.wait !== false, timeout: Number(body.timeout || 45000) });
    }
    return {
      ok: true,
      browser: version.Browser,
      userAgent: version['User-Agent'],
      profile: PROFILE_DIR,
      cdpPort: CDP_PORT,
      tabs: await browser.list(),
    };
  },

  '/live/status': async () => {
    const version = await cdpVersion(LIVE_CDP_PORT).catch(() => null);
    const connected = Boolean(version || liveBrowser.browserCdp?.connected);
    let tabs = [];
    if (connected) tabs = await liveBrowser.list({ ensure: false }).catch(() => []);
    return {
      ok: true,
      connected,
      profile: DAILY_PROFILE,
      cdpPort: LIVE_CDP_PORT,
      clients: connected
        ? [
            {
              browser: 'real',
              short: 'real',
              version: version?.Browser || liveBrowser.edgeInfo?.Browser || '',
              lastSeen: Date.now(),
              connected: true,
              tabs: tabs.length,
              attached: liveBrowser.pages.size,
              active: true,
            },
          ]
        : [],
      tabs,
    };
  },

  '/live/ensure': async () => {
    await liveBrowser.ensure();
    const tabs = await liveBrowser.list();
    return { ok: true, connected: true, profile: DAILY_PROFILE, cdpPort: LIVE_CDP_PORT, tabs };
  },

  '/live/restart': async () => {
    const before = await cdpVersion(LIVE_CDP_PORT).catch(() => null);
    killProcessesUsingProfile(DAILY_PROFILE);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (!(await cdpVersion(LIVE_CDP_PORT).catch(() => null))) break;
      await sleep(250);
    }
    if (await cdpVersion(LIVE_CDP_PORT).catch(() => null)) {
      throw new Error('daily Edge still owns its CDP port after the stop attempt; close it and retry');
    }
    liveBrowser.reset();
    const version = await liveBrowser.ensure();
    if (before?.webSocketDebuggerUrl && version?.webSocketDebuggerUrl === before.webSocketDebuggerUrl) {
      throw new Error('daily Edge did not restart (same debugger endpoint)');
    }
    const tabs = await liveBrowser.list();
    return { ok: true, connected: true, restarted: true, profile: DAILY_PROFILE, cdpPort: LIVE_CDP_PORT, tabs };
  },

  '/tabs': async (body) => {
    if (!body.live) return { ok: true, tabs: await browser.list({ session: body.session }) };
    const version = await cdpVersion(LIVE_CDP_PORT);
    if (!version) return { ok: true, connected: false, tabs: [] };
    return { ok: true, connected: true, tabs: await liveBrowser.list({ ensure: false, session: body.session }) };
  },

  '/tabs/new': async (body) => {
    const wait = body.wait !== false;
    if (body.live) {
      const id = await liveBrowser.newTab(body.url || 'about:blank', {
        active: body.active !== false,
        wait,
        session: body.session,
      });
      return { ok: true, tab: id, tabs: await liveBrowser.list({ session: body.session }) };
    }
    const id = await browser.newTab(body.url || 'about:blank', {
      active: body.active !== false,
      wait,
      session: body.session,
    });
    return { ok: true, tab: id, tabs: await browser.list({ session: body.session }) };
  },

  '/tabs/activate': async (body) => {
    if (body.live) {
      return {
        ...(await liveBrowser.activate(body.tab, { session: body.session, force: Boolean(body.force) })),
        tabs: await liveBrowser.list({ session: body.session }),
      };
    }
    const result = await browser.activate(body.tab, { session: body.session, force: Boolean(body.force) });
    return { ...result, tabs: await browser.list({ session: body.session }) };
  },

  '/tabs/close': async (body) => {
    if (body.live) {
      const result = await liveBrowser.close(body.tab, { session: body.session, force: Boolean(body.force) });
      return { ...result, tabs: await liveBrowser.list({ session: body.session }) };
    }
    const result = await browser.close(body.tab, { session: body.session, force: Boolean(body.force) });
    return { ...result, tabs: await browser.list({ session: body.session }) };
  },

  '/tabs/detach': async (body) => {
    const target = body.live ? liveBrowser : browser;
    return await target.detach(body.tab, { session: body.session, force: Boolean(body.force) });
  },

  '/navigate': async (body) => {
    if (!body.url) throw new Error('navigate needs url');
    const page = await resolvePage(body, { create: true });
    return await actWithChange(page, body, () => page.navigate(body.url, body));
  },

  '/history': async (body) => {
    const page = await resolvePage(body);
    return { ok: true, tab: page.id, ...(await page.history()) };
  },

  '/back': async (body) => {
    const page = await resolvePage(body);
    return await actWithChange(page, body, () => page.back({ wait: body.wait !== false, timeout: Number(body.timeout || 30000) }));
  },

  '/forward': async (body) => {
    const page = await resolvePage(body);
    return await actWithChange(page, body, () => page.forward({ wait: body.wait !== false, timeout: Number(body.timeout || 30000) }));
  },

  '/reload': async (body) => {
    const page = await resolvePage(body);
    return await actWithChange(page, body, () =>
      page.reload({
        ignoreCache: body.ignoreCache === true,
        wait: body.wait !== false,
        timeout: Number(body.timeout || 30000),
      }),
    );
  },

  '/window': async (body) => {
    const target = body.live ? liveBrowser : browser;
    if (!target.browserCdp?.connected) await target.ensure();
    if (!body.action) return { ok: true, ...(await target.window(body.tab)) };
    const num = (value) => (value === undefined || value === null ? undefined : Number(value));
    const result = await target.setWindow(body.tab, {
      action: body.action,
      left: num(body.left),
      top: num(body.top),
      width: num(body.width),
      height: num(body.height),
    });
    return { ok: true, ...result };
  },

  '/frames': async (body) => {
    const page = await resolvePage(body);
    return { ok: true, tab: page.id, frames: await page.frames() };
  },

  '/eval': async (body) => {
    if (!body.expression) throw new Error('eval needs expression');
    const page = await resolvePage(body);
    const value = await page.evaluate(body.expression, body);
    return { ok: true, tab: page.id, value, type: typeof value };
  },

  '/screenshot': async (body) => {
    const page = await resolvePage(body);
    await page.cdp.send('Page.bringToFront').catch(() => {});
    return await page.screenshot(body);
  },

  '/click': async (body) => {
    const page = await resolvePage(body);
    return await actWithChange(page, body, () => page.click(body));
  },

  '/hover': async (body) => {
    const page = await resolvePage(body);
    return await actWithChange(page, body, () => page.hover(body));
  },

  '/type': async (body) => {
    const page = await resolvePage(body);
    return await actWithChange(page, body, () => page.type(body));
  },

  '/press': async (body) => {
    const page = await resolvePage(body);
    return await actWithChange(page, body, () => page.press(body.keys ?? body.key));
  },

  '/scroll': async (body) => {
    const page = await resolvePage(body);
    return await actWithChange(page, body, () => page.scroll(body));
  },

  '/wait': async (body) => {
    const page = await resolvePage(body);
    return await page.waitFor(body);
  },

  '/html': async (body) => {
    const page = await resolvePage(body);
    return await page.getHtml(body);
  },

  '/text': async (body) => {
    const page = await resolvePage(body);
    return await page.getText(body);
  },

  '/snapshot': async (body) => {
    const page = await resolvePage(body);
    return await page.snapshot({
      maxNodes: parseCount(body.maxNodes, 4000, 'maxNodes'),
      depth: body.depth === undefined ? Infinity : parseCount(body.depth, Infinity, 'depth'),
      boxes: Boolean(body.boxes),
      find: body.find,
      frame: body.frame,
    });
  },

  '/console': async (body) => {
    const page = await resolvePage(body);
    let entries = page.console.slice();
    if (body.level) entries = entries.filter((e) => e.level === body.level);
    if (body.filter) entries = entries.filter((e) => e.text.includes(body.filter));
    if (body.clear) page.console.length = 0;
    return { ok: true, tab: page.id, entries, count: entries.length };
  },

  '/network': async (body) => {
    const page = await resolvePage(body);
    let entries = [...page.network.values()];
    if (body.filter) entries = entries.filter((e) => (e.url || '').includes(body.filter));
    if (body.failedOnly) entries = entries.filter((e) => e.failed || (e.status && e.status >= 400));
    if (body.clear) page.network.clear();
    return { ok: true, tab: page.id, entries, count: entries.length };
  },

  '/network/body': async (body) => {
    const page = await resolvePage(body);
    if (!body.requestId) throw new Error('network/body needs requestId');
    const res = await page.cdp.send('Network.getResponseBody', { requestId: body.requestId }, { timeout: 30000 });
    return { ok: true, tab: page.id, body: res.body, base64Encoded: res.base64Encoded };
  },

  '/route': async (body) => {
    const page = await resolvePage(body);
    const action = body.action || 'list';
    if (action === 'list') return { ok: true, tab: page.id, routes: page.routes, enabled: page.fetchEnabled };
    if (action === 'clear') return await page.setRoutes([]);
    if (action === 'add') {
      const route = body.route || {};
      if (!route.pattern) throw new Error('route add needs a pattern');
      const next = page.routes.filter((existing) => existing.pattern !== route.pattern);
      next.push(route);
      return await page.setRoutes(next);
    }
    throw new Error(`unknown route action: ${action}`);
  },

  '/cookies': async (body) => {
    const page = await resolvePage(body);
    const action = body.action || 'get';
    if (action === 'get') return await page.getCookies(body.urls);
    if (action === 'set') {
      const cookie = body.cookie || {};
      if (!cookie.name) throw new Error('cookies set needs cookie.name');
      if (cookie.url === undefined && cookie.domain === undefined) cookie.url = page.url;
      return await page.setCookie(cookie);
    }
    if (action === 'clear') {
      if (body.live && body.force !== true) {
        throw new Error('refusing to clear all daily-profile cookies without force:true');
      }
      return await page.clearCookies();
    }
    throw new Error(`unknown cookies action: ${action}`);
  },

  '/storage': async (body) => {
    const page = await resolvePage(body);
    const action = body.action || 'get';
    if (body.live && (action === 'clear' || action === 'remove') && body.force !== true) {
      throw new Error(`refusing to ${action} storage on the daily profile without force:true`);
    }
    const value = await page.storage(body);
    return { ok: true, tab: page.id, value };
  },

  '/state': async (body) => {
    const page = await resolvePage(body);
    const action = body.action || 'save';
    if (action === 'save') return await page.exportState();
    if (action === 'load') return await page.importState(body.state);
    throw new Error(`unknown state action: ${action}`);
  },

  '/upload': async (body) => {
    const page = await resolvePage(body);
    return await actWithChange(page, body, () => page.upload(body));
  },

  '/pdf': async (body) => {
    const page = await resolvePage(body);
    return await page.pdf(body);
  },

  '/dialog': async (body) => {
    const page = await resolvePage(body);
    if (body.policy) page.setDialogPolicy(body.policy);
    return await page.dialog(body);
  },

  '/dialog/policy': async (body) => {
    const page = await resolvePage(body);
    return page.setDialogPolicy(body.policy);
  },

  '/emulate': async (body) => {
    const page = await resolvePage(body);
    return await page.emulate(body);
  },

  '/devtools': async (body) => {
    const page = await resolvePage(body);
    return { ok: true, tab: page.id, url: page.devtoolsUrl(body.live ? liveBrowser.cdpOrigin : browser.cdpOrigin) };
  },

  '/downloads': async (body) => {
    const target = body.live ? liveBrowser : browser;
    return {
      ok: true,
      directory: body.live ? null : DOWNLOADS_DIR,
      managed: !body.live,
      downloads: target.downloads,
    };
  },

  '/cdp': async (body) => {
    if (!body.method) throw new Error('cdp needs method');
    if (body.tab === 'browser') {
      const target = body.live ? liveBrowser : browser;
      if (!target.browserCdp?.connected) await target.ensure();
      const result = await target.browserCdp.send(body.method, body.params || {}, {
        timeout: body.timeout ?? 60000,
        sessionId: body.sessionId,
      });
      return { ok: true, result };
    }
    const page = await resolvePage(body);
    const result = await page.cdp.send(body.method, body.params || {}, {
      timeout: body.timeout ?? 60000,
      sessionId: body.sessionId,
    });
    return { ok: true, result };
  },
};

function httpStatusFor(err) {
  if (err instanceof CdpError) {
    if (err.code === 'TIMEOUT') return 504;
    if (err.code === 'NOT_CONNECTED' || err.code === 'CLOSED') return 502;
    return 502;
  }
  if (err.code === 'BODY_TOO_LARGE') return 413;
  if (/not found/i.test(err.message)) return 404;
  if (/ambiguous/i.test(err.message)) return 409;
  return 400;
}

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://127.0.0.1:${BRIDGE_PORT}`);
  } catch {
    sendJson(res, 400, { ok: false, error: { message: 'invalid request target' } });
    return;
  }

  // DNS rebinding: a page can resolve its own hostname to 127.0.0.1, but it
  // cannot make the Host header look like this daemon.
  const hostHeader = String(req.headers.host || '').toLowerCase();
  const hostName = hostHeader.replace(/:\d+$/, '');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostName)) {
    sendJson(res, 403, { ok: false, error: { message: 'invalid Host header' } });
    return;
  }

  if (url.pathname === '/health') {
    const edgeVersion = await cdpVersion(CDP_PORT).catch(() => null);
    const liveVersion = await cdpVersion(LIVE_CDP_PORT).catch(() => null);
    sendJson(res, 200, {
      ok: true,
      app: 'dsh-edge-bridge',
      version: VERSION,
      cdpPort: CDP_PORT,
      edgeConnected: Boolean(edgeVersion),
      edge: edgeVersion?.Browser || null,
      live: {
        connected: Boolean(liveVersion),
        port: LIVE_CDP_PORT,
      },
    });
    return;
  }

  const token = stateToken;
  if (!tokenMatches(req.headers['x-dsh-token'], token)) {
    sendJson(res, 401, { ok: false, error: { message: 'invalid or missing x-dsh-token' } });
    return;
  }

  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: { message: 'method not allowed; use POST' } });
    return;
  }

  let body;
  try {
    body = req.method === 'POST' ? await readBody(req) : {};
  } catch (err) {
    sendJson(res, httpStatusFor(err), { ok: false, error: { message: err.message, code: err.code } });
    return;
  }

  try {
    if (url.pathname === '/shutdown') {
      const closeEdge = Boolean(body.closeEdge);
      sendJson(res, 200, { ok: true, closing: true, closeEdge });
      setTimeout(async () => {
        try {
          if (closeEdge) await browser.closeBrowser();
        } catch {
          /* ignore */
        }
        try {
          const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
          if (s.pid === process.pid) fs.unlinkSync(STATE_FILE);
        } catch {
          /* ignore */
        }
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 1500);
      }, 100);
      return;
    }

    const handler = routes[url.pathname];
    if (!handler) {
      sendJson(res, 404, { ok: false, error: { message: `unknown endpoint: ${url.pathname}` } });
      return;
    }
    const result = await handler(body);
    sendJson(res, 200, result);
  } catch (err) {
    const status = httpStatusFor(err);
    if (status >= 500) log('request failed', url.pathname, err.message);
    sendJson(res, status, {
      ok: false,
      error: {
        message: err.message,
        code: err.code,
        data: err.data,
      },
    });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    log(`bridge port ${BRIDGE_PORT} already in use`);
    process.exit(2);
  }
  log('server error', err.message);
  process.exit(1);
});

server.listen(BRIDGE_PORT, '127.0.0.1', () => {
  const state = {
    app: 'dsh-edge-bridge',
    version: VERSION,
    pid: process.pid,
    port: BRIDGE_PORT,
    cdpPort: CDP_PORT,
    token: stateToken,
    profile: PROFILE_DIR,
    startedAt: new Date().toISOString(),
  };
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  hardenAcl(STATE_FILE);
  log(`bridge listening on http://127.0.0.1:${BRIDGE_PORT} (cdp ${CDP_PORT}, profile ${PROFILE_DIR})`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log(`received ${signal}, exiting`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000);
  });
}

process.on('unhandledRejection', (err) => {
  log('unhandled rejection', err?.stack || err?.message || String(err));
});
