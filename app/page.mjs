// One attached browser tab: navigation, input, screenshots, console and network capture.

import fs from 'node:fs';
import path from 'node:path';

import { ACTIONABLE_ROLES, RefRegistry, formatSnapshotText, renderAxTree, staleRefError } from './snapshot.mjs';

const MAX_CONSOLE = 3000;
const MAX_NETWORK = 3000;
// A page must not be able to make the daemon hold arbitrary strings: one
// console.log or POST body should not cost megabytes per entry.
const MAX_ENTRY_CHARS = 8192;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SHIFTED = {
  1: '!',
  2: '@',
  3: '#',
  4: '$',
  5: '%',
  6: '^',
  7: '&',
  8: '*',
  9: '(',
  0: ')',
  '`': '~',
  '-': '_',
  '=': '+',
  '[': '{',
  ']': '}',
  '\\': '|',
  ';': ':',
  "'": '"',
  ',': '<',
  '.': '>',
  '/': '?',
};

function imageSize(buf) {
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buf[offset + 1];
      const length = buf.readUInt16BE(offset + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5) };
      }
      offset += 2 + length;
    }
  }
  return null;
}

function clampText(value, max = MAX_ENTRY_CHARS) {
  const text = String(value ?? '');
  if (text.length <= max) return { text, truncated: false, total: text.length };
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1; // do not split a surrogate pair
  return { text: text.slice(0, end), truncated: true, total: text.length };
}

function truncateText(value, max) {
  const text = String(value ?? '');
  if (text.length <= max) return { text, total: text.length, returned: text.length, truncated: false };
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), total: text.length, returned: end, truncated: true };
}

function actionError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function globToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`);
}

// Runs in the page against the element resolved from a snapshot uid. Returns
// everything the actionability gate needs: visibility, event reception,
// enabled/editable state and a two-frame stability sample.
const ACTIONABILITY_FN = `async function () {
  const el = this;
  if (!el || el.nodeType !== 1) {
    return { tag: '#text', id: '', cls: '', text: '', x: 0, y: 0, w: 0, h: 0, visible: false, hit: false, disabled: false, editable: false, stable: false };
  }
  const tag = (el.tagName || '').toLowerCase();
  const waitFrame = () =>
    new Promise((resolve) => {
      // requestAnimationFrame never fires in a hidden/background tab, and a
      // frozen waiter would make every uid action look stale. Timers still do.
      if (document.visibilityState === 'hidden') {
        setTimeout(resolve, 50);
      } else {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }
    });
  const rect = () => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  };
  try {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  } catch {
    el.scrollIntoView({ block: 'center', inline: 'center' });
  }
  await waitFrame();
  const r = rect();
  const style = getComputedStyle(el);
  const visible =
    r.w > 0 && r.h > 0 && style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0;
  const x = r.x + r.w / 2;
  const y = r.y + r.h / 2;
  const root = el.getRootNode ? el.getRootNode() : document;
  const top = root && root.elementFromPoint ? root.elementFromPoint(x, y) : document.elementFromPoint(x, y);
  const hit = Boolean(top) && (top === el || el.contains(top) || top.contains(el));
  const disabled = Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true' || Boolean(el.closest('[inert]'));
  const inputType = tag === 'input' ? String(el.type || 'text').toLowerCase() : '';
  const textInput =
    (tag === 'input' &&
      ![
        'checkbox',
        'radio',
        'file',
        'button',
        'submit',
        'reset',
        'range',
        'color',
        'hidden',
        'image',
        'date',
        'time',
        'month',
        'week',
        'datetime-local',
      ].includes(inputType) &&
      !el.readOnly) ||
    (tag === 'textarea' && !el.readOnly);
  const editable = !disabled && (textInput || el.isContentEditable === true);
  const r1 = rect();
  await waitFrame();
  const r2 = rect();
  const stable =
    Math.abs(r1.x - r2.x) < 0.5 &&
    Math.abs(r1.y - r2.y) < 0.5 &&
    Math.abs(r1.w - r2.w) < 0.5 &&
    Math.abs(r1.h - r2.h) < 0.5;
  return {
    tag,
    id: el.id || '',
    cls: typeof el.className === 'string' ? el.className.slice(0, 120) : '',
    text: String(el.innerText || el.value || el.getAttribute('aria-label') || '').slice(0, 160),
    x,
    y,
    w: r.w,
    h: r.h,
    visible,
    hit,
    disabled,
    editable,
    stable,
  };
}`;

const SPECIAL_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Esc: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  Insert: { key: 'Insert', code: 'Insert', vk: 45 },
  F1: { key: 'F1', code: 'F1', vk: 112 },
  F2: { key: 'F2', code: 'F2', vk: 113 },
  F3: { key: 'F3', code: 'F3', vk: 114 },
  F4: { key: 'F4', code: 'F4', vk: 115 },
  F5: { key: 'F5', code: 'F5', vk: 116 },
  F6: { key: 'F6', code: 'F6', vk: 117 },
  F7: { key: 'F7', code: 'F7', vk: 118 },
  F8: { key: 'F8', code: 'F8', vk: 119 },
  F9: { key: 'F9', code: 'F9', vk: 120 },
  F10: { key: 'F10', code: 'F10', vk: 121 },
  F11: { key: 'F11', code: 'F11', vk: 122 },
  F12: { key: 'F12', code: 'F12', vk: 123 },
};

const PUNCT_CODE = {
  '-': 'Minus',
  '=': 'Equal',
  ',': 'Comma',
  '.': 'Period',
  '/': 'Slash',
  ';': 'Semicolon',
  "'": 'Quote',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '\\': 'Backslash',
  '`': 'Backquote',
};

export function formatRemoteObject(arg) {
  if (!arg) return 'undefined';
  if (Object.prototype.hasOwnProperty.call(arg, 'value')) {
    if (typeof arg.value === 'string') return arg.value;
    try {
      return JSON.stringify(arg.value);
    } catch {
      return String(arg.value);
    }
  }
  if (arg.unserializableValue !== undefined) return String(arg.unserializableValue);
  if (arg.preview) {
    if (arg.preview.description) return arg.preview.description;
    const props = (arg.preview.properties || [])
      .map((p) => `${p.name}: ${p.value ?? p.type}`)
      .join(', ');
    if (arg.preview.subtype === 'array') return `[${props}]`;
    return `{${props}}`;
  }
  return arg.description || arg.type || 'unknown';
}

function formatException(details) {
  const desc = details?.exception?.description;
  if (desc) return desc;
  const text = details?.text || 'JavaScript error';
  const where = details?.lineNumber !== undefined ? ` (line ${details.lineNumber + 1}:${(details.columnNumber ?? 0) + 1})` : '';
  return text + where;
}

// Build a page-context expression that evaluates to the selected element.
// Supported selectors: CSS, "text=...", "xpath=...", and shadow roots via ">>>".
export function selectorExpression(selector) {
  const raw = String(selector ?? '').trim();
  if (!raw) return 'null';
  if (raw.startsWith('xpath=')) {
    return `document.evaluate(${JSON.stringify(raw.slice(6))}, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue`;
  }
  if (raw.startsWith('text=')) {
    const text = raw.slice(5);
    return `(() => {
      const t = ${JSON.stringify(text)};
      const els = [...document.querySelectorAll('body *')];
      const label = (e) => {
        const own = (e.innerText || '').trim();
        if (own) return own;
        const labelled = e.labels ? [...e.labels].map((l) => (l.innerText || '').trim()).join(' ') : '';
        return (labelled || e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.getAttribute('title') || e.value || '').trim();
      };
      const exact = els.filter((e) => label(e) === t);
      if (exact.length) return exact[exact.length - 1];
      const partial = els.filter((e) => label(e).includes(t));
      partial.sort((a, b) => (label(a).length - label(b).length));
      return partial[0] || null;
    })()`;
  }
  if (raw.includes('>>>')) {
    const parts = raw.split('>>>').map((s) => s.trim()).filter(Boolean);
    let expr = `document.querySelector(${JSON.stringify(parts[0])})`;
    for (let i = 1; i < parts.length; i++) {
      expr = `(${expr})?.shadowRoot?.querySelector(${JSON.stringify(parts[i])})`;
    }
    return expr;
  }
  return `document.querySelector(${JSON.stringify(raw)})`;
}

function normalizeKey(name, modifiers) {
  const special = SPECIAL_KEYS[name] || SPECIAL_KEYS[name.charAt(0).toUpperCase() + name.slice(1)];
  if (special) return { ...special, text: special.text };

  const char = name;
  if (char.length !== 1) return { key: char, code: '', vk: 0 };
  const shift = Boolean(modifiers & 8);
  const letter = /[a-z]/i.test(char);
  const digit = /[0-9]/.test(char);
  const key = letter && shift ? char.toUpperCase() : char;
  const code = letter ? `Key${char.toUpperCase()}` : digit ? `Digit${char}` : PUNCT_CODE[char] || '';
  const vk = letter ? char.toUpperCase().charCodeAt(0) : digit ? char.charCodeAt(0) : 0;
  const hasCommandModifier = Boolean(modifiers & (1 | 2 | 4));
  const shifted = shift ? SHIFTED[char] : undefined;
  const text = hasCommandModifier ? undefined : shifted ?? key;
  return { key: shifted ?? key, code, vk, text };
}

export class PageSession {
  constructor({ target, cdp, log }) {
    this.id = target.id;
    this.target = target;
    this.cdp = cdp;
    this.log = log || (() => {});
    this.url = target.url || '';
    this.title = target.title || '';
    this.console = [];
    this.network = new Map();
    this.dialogs = [];
    this.pendingDialog = null;
    this.lastDialog = null;
    this.dialogSeq = 0;
    this.dialogPolicy = 'dismiss';
    this.downloads = [];
    this.deviceMetrics = null;
    this.userAgentOverride = null;
    this.frameContexts = new Map();
    this.refs = new RefRegistry();
    this.routes = [];
    this.fetchEnabled = false;
    this.connected = true;
    this.enabled = false;

    this.cdp.on('*', (method, params) => this.#onEvent(method, params));
    this.cdp.on('close', () => {
      this.connected = false;
    });
  }

  async enable() {
    if (this.enabled) return;
    await Promise.all([
      this.cdp.send('Page.enable'),
      this.cdp.send('Runtime.enable'),
      this.cdp.send('Log.enable'),
      this.cdp.send('DOM.enable'),
      this.cdp.send('Accessibility.enable'),
      this.cdp.send('Network.enable', {
        maxTotalBufferSize: 8 * 1024 * 1024,
        maxResourceBufferSize: 4 * 1024 * 1024,
      }),
    ]);
    await this.cdp.send('Page.setLifecycleEventsEnabled', { enabled: true }).catch(() => {});
    this.enabled = true;
  }

  #onEvent(method, params) {
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const text = clampText((params.args || []).map(formatRemoteObject).join(' ')).text;
        this.console.push({
          at: Date.now(),
          level: params.type,
          text,
          url: params.stackTrace?.callFrames?.[0]?.url,
        });
        if (this.console.length > MAX_CONSOLE) this.console.splice(0, this.console.length - MAX_CONSOLE);
        break;
      }
      case 'Runtime.exceptionThrown': {
        const d = params.exceptionDetails || {};
        this.console.push({
          at: Date.now(),
          level: 'exception',
          text: formatException(d),
          url: d.url,
        });
        if (this.console.length > MAX_CONSOLE) this.console.splice(0, this.console.length - MAX_CONSOLE);
        break;
      }
      case 'Log.entryAdded': {
        const e = params.entry || {};
        this.console.push({
          at: Date.now(),
          level: e.level || 'log',
          text: e.text || '',
          url: e.url,
        });
        if (this.console.length > MAX_CONSOLE) this.console.splice(0, this.console.length - MAX_CONSOLE);
        break;
      }
      case 'Network.requestWillBeSent': {
        const req = params.request || {};
        const entry = this.network.get(params.requestId) || { requestId: params.requestId, redirects: 0 };
        entry.url = req.url;
        entry.method = req.method;
        entry.resourceType = params.type;
        entry.at = Date.now();
        entry.requestHeaders = req.headers;
        entry.postData = clampText(req.postData).text;
        if (params.redirectResponse) entry.redirects += 1;
        this.network.set(params.requestId, entry);
        if (this.network.size > MAX_NETWORK) {
          const first = this.network.keys().next().value;
          this.network.delete(first);
        }
        break;
      }
      case 'Network.responseReceived': {
        const entry = this.network.get(params.requestId);
        if (!entry) break;
        const r = params.response || {};
        entry.status = r.status;
        entry.statusText = r.statusText;
        entry.mimeType = r.mimeType;
        entry.responseHeaders = r.headers;
        entry.fromDiskCache = r.fromDiskCache;
        entry.fromServiceWorker = r.fromServiceWorker;
        entry.protocol = r.protocol;
        break;
      }
      case 'Network.loadingFinished': {
        const entry = this.network.get(params.requestId);
        if (!entry) break;
        entry.encodedDataLength = params.encodedDataLength;
        entry.done = true;
        break;
      }
      case 'Network.loadingFailed': {
        const entry = this.network.get(params.requestId);
        if (!entry) break;
        entry.failed = params.errorText;
        entry.done = true;
        break;
      }
      case 'Page.frameNavigated': {
        const frame = params.frame || {};
        if (frame.id) this.frameContexts.delete(frame.id);
        if (!frame.parentId) {
          this.url = frame.url || this.url;
          // frame.name is the window/iframe name, not document.title; refresh
          // lazily when an observation actually needs the title.
          this.title = '';
          // A new top-level document invalidates every element ref.
          this.refs.beginDocument();
        }
        break;
      }
      case 'Page.navigatedWithinDocument': {
        this.url = params.url || this.url;
        break;
      }
      case 'Runtime.executionContextDestroyed': {
        for (const [frameId, contextId] of this.frameContexts) {
          if (contextId === params.executionContextId) this.frameContexts.delete(frameId);
        }
        break;
      }
      case 'Page.javascriptDialogOpening': {
        const dialog = {
          at: Date.now(),
          type: params.type,
          message: params.message,
          defaultPrompt: params.defaultPrompt,
          url: params.url,
        };
        this.dialogs.push(dialog);
        dialog.seq = ++this.dialogSeq;
        this.lastDialog = dialog;
        if (this.dialogs.length > 200) this.dialogs.shift();
        this.pendingDialog = dialog;
        const policy = this.dialogPolicy;
        // A beforeunload dialog must be accepted or every navigation is cancelled.
        const autoAccept = dialog.type === 'beforeunload' ? true : policy === 'accept';
        if (dialog.type === 'beforeunload' || policy === 'accept' || policy === 'dismiss') {
          this.cdp
            .send('Page.handleJavaScriptDialog', {
              accept: autoAccept,
              promptText: dialog.defaultPrompt || '',
            })
            .catch(() => {});
        }
        break;
      }
      case 'Page.javascriptDialogClosed': {
        this.pendingDialog = null;
        break;
      }
      case 'Fetch.requestPaused': {
        this.#handlePaused(params).catch((err) => this.log(`fetch route failed: ${err.message}`));
        break;
      }
      default:
        break;
    }
  }

  assertNoDialog() {
    if (this.pendingDialog) {
      const d = this.pendingDialog;
      throw new Error(
        `a JavaScript ${d.type} dialog is open ("${String(d.message).slice(0, 120)}"); ` +
          'run "dshedge dialog --accept" or "dshedge dialog --dismiss" first',
      );
    }
  }

  async frames() {
    const { frameTree } = await this.cdp.send('Page.getFrameTree');
    const out = [];
    const walk = (node, parentId = null, depth = 0) => {
      if (!node?.frame) return;
      out.push({
        id: node.frame.id,
        parentId,
        depth,
        url: node.frame.url || '',
        name: node.frame.name || '',
        securityOrigin: node.frame.securityOrigin || '',
        mimeType: node.frame.mimeType || '',
      });
      for (const child of node.childFrames || []) walk(child, node.frame.id, depth + 1);
    };
    walk(frameTree);
    return out;
  }

  async resolveFrame(ref) {
    const frames = await this.frames();
    if (!ref) return frames[0];
    const raw = String(ref);
    const lower = raw.toLowerCase();
    const exact = frames.find((f) => f.id === raw);
    if (exact) return exact;
    const idHits = frames.filter((f) => f.id.toLowerCase().startsWith(lower));
    const byId = idHits.length === 1 ? idHits[0] : null;
    if (byId) return byId;
    const hits = frames.filter((f) => (f.url || '').includes(raw) || (f.name || '').includes(raw));
    const hit = hits.length === 1 ? hits[0] : null;
    if (!hit) {
      const available = frames.map((f) => `${f.id.slice(0, 8)}:${f.name || f.url}`).join(' | ');
      throw new Error(`frame not found: ${ref}. Available: ${available}`);
    }
    return hit;
  }

  async evaluate(expression, opts = {}) {
    this.assertNoDialog();
    const params = {
      expression,
      returnByValue: opts.returnByValue !== false,
      awaitPromise: opts.awaitPromise !== false,
      userGesture: true,
      includeCommandLineAPI: true,
      allowUnsafeEvalBlockedByCSP: true,
    };
    if (opts.frame) {
      const frame = await this.resolveFrame(opts.frame);
      let contextId = this.frameContexts.get(frame.id);
      if (!contextId) {
        const world = await this.cdp.send('Page.createIsolatedWorld', {
          frameId: frame.id,
          worldName: 'dsh',
        });
        contextId = world.executionContextId;
        this.frameContexts.set(frame.id, contextId);
      }
      params.contextId = contextId;
    }
    const res = await this.cdp.send('Runtime.evaluate', params, { timeout: opts.timeout ?? 60000 });
    if (res.exceptionDetails) throw new Error(formatException(res.exceptionDetails));
    const r = res.result;
    if (!r) return undefined;
    if (r.type === 'undefined') return undefined;
    if (Object.prototype.hasOwnProperty.call(r, 'value')) return r.value;
    return formatRemoteObject(r);
  }

  async getTitle() {
    return this.evaluate('document.title', { awaitPromise: false });
  }

  async waitForLoad(timeout = 30000) {
    const deadline = Date.now() + timeout;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const state = await this.evaluate('document.readyState', { awaitPromise: false, timeout: 5000 });
        if (state === 'complete') {
          await sleep(120);
          return true;
        }
      } catch (err) {
        lastError = err;
      }
      await sleep(100);
    }
    throw new Error(`navigation did not reach readyState=complete in ${timeout}ms${lastError ? ` (${lastError.message})` : ''}`);
  }

  // A freshly created target starts on about:blank and only later commits the
  // requested URL. Polling readyState on that initial document returns
  // "complete" immediately, so wait for the commit itself instead.
  async waitForDocument({ url, timeout = 20000 } = {}) {
    const deadline = Date.now() + timeout;
    const blankTarget = !url || url === 'about:blank';
    let last = null;
    while (Date.now() < deadline) {
      try {
        const info = await this.evaluate('({ href: location.href, ready: document.readyState })', {
          awaitPromise: false,
          timeout: 5000,
        });
        last = info;
        const hrefOk = blankTarget ? String(info.href || '').startsWith('about:blank') : info.href !== 'about:blank';
        if (hrefOk && info.ready === 'complete') {
          await sleep(80);
          return true;
        }
      } catch (err) {
        last = err;
      }
      await sleep(100);
    }
    const detail = last instanceof Error ? last.message : last ? `${last.href} ${last.ready}` : 'unavailable';
    throw new Error(`new tab did not finish loading ${url || 'about:blank'} in ${timeout}ms (${detail})`);
  }

  async documentInfo() {
    return this.evaluate(
      `({ href: location.href, ready: document.readyState, origin: performance.timeOrigin })`,
      { awaitPromise: false, timeout: 5000 },
    );
  }

  async captureState() {
    let live = null;
    try {
      live = await this.evaluate('({ url: location.href, title: document.title, ready: document.readyState })', {
        awaitPromise: false,
        timeout: 3000,
      });
    } catch {
      /* a dialog or a navigation can make the page temporarily unreadable */
    }
    if (live) {
      this.url = live.url || this.url;
      this.title = live.title ?? '';
    }
    const dialog = this.pendingDialog || this.lastDialog;
    return {
      url: this.url,
      title: this.title,
      ready: live?.ready || null,
      generation: this.refs.generation,
      dialog: dialog ? { type: dialog.type, message: String(dialog.message || '').slice(0, 200), seq: dialog.seq || 0 } : null,
    };
  }

  async settle(ms = 300) {
    await sleep(ms);
  }

  async bringToFront() {
    await this.cdp.send('Page.bringToFront').catch(() => {});
  }

  async refreshLocation() {
    try {
      const live = await this.evaluate('({ url: location.href, title: document.title })', {
        awaitPromise: false,
        timeout: 3000,
      });
      if (live) {
        this.url = live.url || this.url;
        this.title = live.title || '';
      }
    } catch {
      /* the page may be navigating */
    }
  }

  async setRoutes(routes = []) {
    this.routes = Array.isArray(routes) ? routes.slice() : [];
    if (this.routes.length && !this.fetchEnabled) {
      await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      this.fetchEnabled = true;
    } else if (!this.routes.length && this.fetchEnabled) {
      await this.cdp.send('Fetch.disable').catch(() => {});
      this.fetchEnabled = false;
    }
    return { ok: true, tab: this.id, routes: this.routes, enabled: this.fetchEnabled };
  }

  async #handlePaused(params) {
    const url = params.request?.url || '';
    const route = this.routes.find((candidate) => {
      try {
        return globToRegExp(candidate.pattern).test(url);
      } catch {
        return false;
      }
    });
    if (!route) {
      await this.cdp.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
      return;
    }
    if (route.abort) {
      await this.cdp
        .send('Fetch.failRequest', { requestId: params.requestId, errorReason: route.errorReason || 'Aborted' })
        .catch(() => {});
      return;
    }
    const headers = Object.entries(route.headers || { 'content-type': route.contentType || 'application/json' }).map(
      ([name, value]) => ({ name, value: String(value) }),
    );
    const body = Buffer.from(String(route.body ?? ''), 'utf8').toString('base64');
    await this.cdp
      .send('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: Number(route.status) || 200,
        responseHeaders: headers,
        body,
      })
      .catch(() => {});
  }

  async waitForDocumentChange(before, timeout = 30000) {
    if (!before) return this.waitForLoad(timeout);
    const deadline = Date.now() + timeout;
    let last = null;
    while (Date.now() < deadline) {
      try {
        const now = await this.documentInfo();
        last = now;
        const changed = now.origin !== before.origin || now.href !== before.href;
        if (changed && now.ready === 'complete') {
          await sleep(100);
          return true;
        }
      } catch {
        /* execution context can disappear while navigating */
      }
      await sleep(100);
    }
    throw new Error(
      `navigation did not commit/build a new document in ${timeout}ms (last: ${last ? `${last.href} ${last.ready}` : 'unavailable'})`,
    );
  }

  async navigate(url, { wait = true, timeout = 30000, referrer } = {}) {
    this.assertNoDialog();
    const before = wait ? await this.documentInfo().catch(() => null) : null;
    const res = await this.cdp.send('Page.navigate', { url, referrer });
    if (res.errorText) throw new Error(`navigation failed: ${res.errorText}`);
    if (res.isDownload) {
      this.log(`download started from ${url}`);
      return { tab: this.id, url, isDownload: true };
    }
    if (wait) await this.waitForDocumentChange(before, timeout);
    await sleep(50);
    this.url = (await this.evaluate('location.href', { awaitPromise: false }).catch(() => url)) || url;
    this.title = (await this.getTitle().catch(() => '')) || '';
    return { tab: this.id, url: this.url, title: this.title, frameId: res.frameId };
  }

  async history() {
    const h = await this.cdp.send('Page.getNavigationHistory');
    return {
      currentIndex: h.currentIndex,
      entries: (h.entries || []).map((e, index) => ({
        index,
        id: e.id,
        url: e.url,
        title: e.title,
        transitionType: e.transitionType,
      })),
    };
  }

  async goHistory(delta, { wait = true, timeout = 30000 } = {}) {
    this.assertNoDialog();
    const h = await this.cdp.send('Page.getNavigationHistory');
    const index = h.currentIndex + delta;
    const entry = (h.entries || [])[index];
    if (!entry) throw new Error(delta < 0 ? 'no previous history entry' : 'no next history entry');
    const before = wait ? await this.documentInfo().catch(() => null) : null;
    await this.cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id });
    if (wait) {
      try {
        await this.waitForDocumentChange(before, timeout);
      } catch (err) {
        // Same-document history entries (pushState to the same href) change
        // the history index but not timeOrigin; accept that as success.
        const after = await this.cdp.send('Page.getNavigationHistory').catch(() => null);
        if (!after || after.currentIndex !== index) throw err;
        await sleep(150);
      }
    }
    await sleep(50);
    await this.refreshLocation();
    return { tab: this.id, url: this.url, title: this.title, index, entries: h.entries.length };
  }

  async back(opts) {
    return this.goHistory(-1, opts);
  }

  async forward(opts) {
    return this.goHistory(1, opts);
  }

  async reload({ ignoreCache = false, wait = true, timeout = 30000 } = {}) {
    this.assertNoDialog();
    const before = wait ? await this.documentInfo().catch(() => null) : null;
    await this.cdp.send('Page.reload', { ignoreCache });
    if (wait) await this.waitForDocumentChange(before, timeout);
    await sleep(50);
    this.url = (await this.evaluate('location.href', { awaitPromise: false }).catch(() => this.url)) || this.url;
    this.title = (await this.getTitle().catch(() => this.title)) || this.title || '';
    return { tab: this.id, url: this.url, title: this.title, reloaded: true, ignoreCache };
  }

  // Resolve any selector to a DOM node and run the exact same actionability
  // probe used for uid refs. The selector path must not be a bypass.
  async resolveSelectorObject(selector) {
    let evaluated;
    try {
      evaluated = await this.cdp.send('Runtime.evaluate', {
        expression: selectorExpression(selector),
        returnByValue: false,
        userGesture: true,
      });
    } catch (err) {
      throw actionError('SELECTOR_ERROR', `${selector}: ${err.message}`);
    }
    if (evaluated.exceptionDetails) {
      throw actionError('SELECTOR_ERROR', `${selector}: ${formatException(evaluated.exceptionDetails)}`);
    }
    const objectId = evaluated.result?.objectId;
    if (!objectId) throw actionError('NOT_FOUND', `element not found: ${selector}`);
    return objectId;
  }

  async selectorTarget(selector) {
    const objectId = await this.resolveSelectorObject(selector);
    try {
      const info = await this.#callOn(objectId, ACTIONABILITY_FN);
      if (info.exceptionDetails || !info.result?.value) {
        throw actionError('NOT_FOUND', `element not found or detached: ${selector}`);
      }
      return { objectId, info: { ...info.result.value, selector } };
    } catch (err) {
      await this.cdp.send('Runtime.releaseObject', { objectId }).catch(() => {});
      throw err;
    }
  }

  async releaseObject(objectId) {
    if (!objectId) return;
    await this.cdp.send('Runtime.releaseObject', { objectId }, { timeout: 2000 }).catch(() => {});
  }

  async click({ selector, uid, x, y, button = 'left', count = 1, modifiers = 0, force = false } = {}) {
    this.assertNoDialog();
    await this.bringToFront();
    let info = null;
    let objectId = null;
    let release = null;
    if (uid) {
      const resolved = await this.resolveUid(uid);
      objectId = resolved.objectId;
      info = await this.elementInfoByUid(uid);
      this.assertActionable(info, { force });
      if (force) {
        await this.#callOn(objectId, 'function () { this.click(); return true; }');
        return { ok: true, forced: true, tab: this.id, uid, element: info };
      }
      x = info.x;
      y = info.y;
    } else if (selector) {
      if (force) {
        const forcedId = await this.resolveSelectorObject(selector);
        try {
          const res = await this.#callOn(forcedId, 'function () { this.click(); return true; }', 5000).catch((err) => {
            if (err.code === 'TIMEOUT' && this.pendingDialog) return { dialogPending: true };
            throw err;
          });
          if (res.dialogPending) return { ok: true, forced: true, tab: this.id, dialogPending: true };
          if (res.exceptionDetails) {
            throw actionError('ACTION_FAILED', res.exceptionDetails.text || 'forced click failed');
          }
        } finally {
          await this.releaseObject(forcedId);
        }
        return { ok: true, forced: true, tab: this.id };
      }
      const target = await this.selectorTarget(selector);
      objectId = target.objectId;
      release = objectId;
      info = target.info;
      this.assertActionable(info, { force });
      x = info.x;
      y = info.y;
    }
    if (typeof x !== 'number' || typeof y !== 'number') throw new Error('click needs a selector, uid or x/y coordinates');
    if (!Number.isInteger(count) || count < 1) throw new Error('click count must be an integer >= 1');
    try {
      await this.cdp.send(
        'Input.dispatchMouseEvent',
        { type: 'mouseMoved', x, y, button: 'none', modifiers },
        { timeout: 8000 },
      );
      for (let i = 1; i <= count; i++) {
        await this.cdp.send(
          'Input.dispatchMouseEvent',
          { type: 'mousePressed', x, y, button, modifiers, clickCount: i },
          { timeout: 8000 },
        );
        await this.cdp.send(
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', x, y, button, modifiers, clickCount: i },
          { timeout: 8000 },
        );
      }
    } catch (err) {
      if (err.code === 'TIMEOUT' && this.pendingDialog) {
        return { ok: true, tab: this.id, x, y, button, element: info, dialogPending: true };
      }
      throw err;
    } finally {
      await this.releaseObject(release);
    }
    return {
      ok: true,
      tab: this.id,
      x,
      y,
      button,
      ...(uid ? { uid } : {}),
      element: info,
      ...(info?.stable !== undefined
        ? { actionability: { visible: info.visible, stable: info.stable, hit: info.hit, disabled: info.disabled } }
        : {}),
    };
  }

  async #forceType({ selector, uid, text, clear, submit }) {
    let objectId = null;
    let release = null;
    if (uid) {
      objectId = (await this.resolveUid(uid)).objectId;
    } else {
      objectId = await this.resolveSelectorObject(selector);
      release = objectId;
    }
    try {
      const res = await this.#callOnArgs(
        objectId,
        `function (text, clear, submit) {
          const el = this;
          const inputType = (el.type || '').toLowerCase();
          const blocked = ['checkbox', 'radio', 'file', 'button', 'submit', 'reset'].includes(inputType);
          const editable = el.isContentEditable === true || (('value' in el) && !blocked);
          if (!editable) throw new Error('element is not an editable field');
          if (el.isContentEditable) {
            if (clear) el.textContent = '';
            el.textContent = (el.textContent || '') + text;
          } else {
            el.value = clear ? text : String(el.value || '') + text;
          }
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          if (submit && el.form) {
            if (el.form.requestSubmit) el.form.requestSubmit();
            else el.form.submit();
          }
          return true;
        }`,
        [text, Boolean(clear), Boolean(submit)],
      );
      if (res.exceptionDetails) {
        throw actionError('NOT_EDITABLE', res.exceptionDetails.text || 'element is not an editable field');
      }
      return { ok: true, tab: this.id, forced: true, length: text.length, submitted: Boolean(submit) };
    } finally {
      await this.releaseObject(release);
    }
  }

  async hover({ selector, uid, x, y, modifiers = 0, force = false } = {}) {
    this.assertNoDialog();
    await this.bringToFront();
    let info = null;
    let objectId = null;
    if (uid) {
      info = await this.elementInfoByUid(uid);
      this.assertActionable(info, { force });
      x = info.x;
      y = info.y;
    } else if (selector) {
      const target = await this.selectorTarget(selector);
      objectId = target.objectId;
      info = target.info;
      this.assertActionable(info, { force });
      x = info.x;
      y = info.y;
    }
    try {
      if (typeof x !== 'number' || typeof y !== 'number') throw new Error('hover needs a selector, uid or x/y coordinates');
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', modifiers });
      return { ok: true, tab: this.id, x, y, ...(uid ? { uid } : {}), element: info };
    } finally {
      await this.releaseObject(objectId);
    }
  }

  async type({ selector, uid, text = '', clear = false, submit = false, delay = 0, force = false } = {}) {
    this.assertNoDialog();
    if (!selector && !uid) throw new Error('type needs a selector or uid');
    if (force) return await this.#forceType({ selector, uid, text, clear, submit });
    await this.bringToFront();
    let objectId = null;
    if (uid) {
      const resolved = await this.resolveUid(uid);
      const info = await this.elementInfoByUid(uid);
      this.assertActionable(info, { editable: true, force });
      await this.cdp.send('DOM.focus', { backendNodeId: resolved.ref.backendNodeId });
    } else if (selector) {
      const target = await this.selectorTarget(selector);
      objectId = target.objectId;
      this.assertActionable(target.info, { editable: true, force });
      await this.#callOn(objectId, `function () {
        this.focus();
        try { if (this.select) this.select(); } catch { /* number/date inputs reject select() */ }
        return true;
      }`);
    }
    try {
      if (clear) {
        await this.press('Control+a');
        await this.press('Backspace');
      }
      if (delay > 0) {
        for (const ch of text) {
          await this.cdp.send('Input.insertText', { text: ch });
          await sleep(delay);
        }
      } else {
        await this.cdp.send('Input.insertText', { text });
      }
      if (submit) await this.press('Enter');
      return { ok: true, tab: this.id, length: text.length, submitted: Boolean(submit) };
    } finally {
      await this.releaseObject(objectId);
    }
  }

  async press(keys) {
    this.assertNoDialog();
    const list = Array.isArray(keys) ? keys : [keys];
    for (const combo of list) await this.#pressCombo(String(combo));
    return { ok: true, tab: this.id, keys: list };
  }

  async #pressCombo(combo) {
    const parts = combo.split('+').filter((p) => p.length > 0);
    let modifiers = 0;
    while (parts.length > 1) {
      const head = parts[0].toLowerCase();
      if (head === 'alt') modifiers |= 1;
      else if (head === 'ctrl' || head === 'control') modifiers |= 2;
      else if (head === 'meta' || head === 'cmd' || head === 'command' || head === 'win') modifiers |= 4;
      else if (head === 'shift') modifiers |= 8;
      else break;
      parts.shift();
    }
    if (!parts.length) throw new Error(`invalid key combo: ${combo}`);
    if (parts.length !== 1) throw new Error(`invalid key combo: ${combo} (use one key plus modifiers)`);
    const def = normalizeKey(parts[0], modifiers);
    const base = {
      modifiers,
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.vk,
      nativeVirtualKeyCode: def.vk,
    };
    const down = { ...base, type: def.text !== undefined ? 'keyDown' : 'rawKeyDown' };
    if (def.text !== undefined) {
      down.text = def.text;
      down.unmodifiedText = def.text;
    }
    await this.cdp.send('Input.dispatchKeyEvent', down);
    await this.cdp.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
    await sleep(20);
  }

  async scroll({ x, y, deltaX = 0, deltaY = 0, selector, uid, force = false } = {}) {
    this.assertNoDialog();
    await this.bringToFront();
    let objectId = null;
    if (uid) {
      const info = await this.elementInfoByUid(uid);
      this.assertActionable(info, { force });
      x = info.x;
      y = info.y;
    } else if (selector) {
      const target = await this.selectorTarget(selector);
      objectId = target.objectId;
      this.assertActionable(target.info, { force });
      x = target.info.x;
      y = target.info.y;
    }
    try {
      if (typeof x !== 'number' || typeof y !== 'number') {
        const vp = await this.evaluate('({ x: innerWidth / 2, y: innerHeight / 2 })', { awaitPromise: false });
        x = vp.x;
        y = vp.y;
      }
      await this.cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX,
        deltaY,
      });
      return { ok: true, tab: this.id, x, y, deltaX, deltaY };
    } finally {
      await this.releaseObject(objectId);
    }
  }

  async waitFor({ selector, uid, fn, timeout = 15000, interval = 150, frame } = {}) {
    this.assertNoDialog();
    const deadline = Date.now() + timeout;
    if (uid) {
      const { objectId } = await this.resolveUid(uid);
      const alive = await this.#callOn(objectId, 'function () { return this.isConnected !== false; }');
      await this.releaseObject(objectId);
      if (!alive.result?.value) throw staleRefError(uid, this.refs.generation);
      return { ok: true, tab: this.id, uid, elapsed: 0 };
    }
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        if (selector) {
          const ok = await this.evaluate(`Boolean(${selectorExpression(selector)})`, {
            awaitPromise: false,
            timeout: 5000,
            frame,
          });
          if (ok) return { ok: true, tab: this.id, selector, elapsed: timeout - (deadline - Date.now()) };
        } else if (fn) {
          const trimmed = fn.trim();
          // Evaluate the expression once; if it yields a function, call it,
          // and await either result. Boolean(Promise) would be an instant true.
          const expr = `(async () => { let v = (${trimmed}); if (typeof v === 'function') v = v(); return Boolean(await v); })()`;
          const ok = await this.evaluate(expr, { awaitPromise: true, timeout: 5000, frame });
          if (ok) return { ok: true, tab: this.id, fn, elapsed: timeout - (deadline - Date.now()) };
        } else {
          throw new Error('wait needs a selector or fn');
        }
      } catch (err) {
        lastError = err;
      }
      await sleep(interval);
    }
    throw new Error(`wait timed out after ${timeout}ms${lastError ? ` (${lastError.message})` : ''}`);
  }

  async screenshot({ file, fullPage = false, format = 'png', quality, selector, clip } = {}) {
    this.assertNoDialog();
    await this.bringToFront();
    await this.refreshLocation();
    let width;
    let height;
    let warning;
    let res;
    const previousMetrics = this.deviceMetrics;

    if (fullPage && !selector && !this.live) {
      const metrics = await this.cdp.send('Page.getLayoutMetrics');
      const size = metrics.cssContentSize || metrics.contentSize;
      const vp = await this.evaluate('({ width: innerWidth, height: innerHeight })', { awaitPromise: false });
      width = Math.max(Math.ceil(size.width), vp.width);
      const fullHeight = Math.ceil(size.height);

      if (fullHeight <= vp.height + 1) {
        const params = { format, fromSurface: true };
        if (quality !== undefined && format === 'jpeg') params.quality = quality;
        res = await this.cdp.send('Page.captureScreenshot', params, { timeout: 20000 });
        width = vp.width;
        height = vp.height;
      } else {
        const targetHeight = Math.min(fullHeight, 16384);
        if (targetHeight < fullHeight) warning = `page is ${fullHeight}px tall; captured the first 16384px`;
        await this.cdp.send('Emulation.setDeviceMetricsOverride', {
          width,
          height: targetHeight,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await sleep(200);
        try {
          const params = { format, fromSurface: true };
          if (quality !== undefined && format === 'jpeg') params.quality = quality;
          res = await this.cdp.send('Page.captureScreenshot', params, { timeout: 20000 });
          height = targetHeight;
        } finally {
          // Restore the caller's emulation override, not just the window viewport.
          if (previousMetrics) {
            await this.cdp.send('Emulation.setDeviceMetricsOverride', previousMetrics).catch(() => {});
          } else {
            await this.cdp
              .send('Emulation.setDeviceMetricsOverride', {
                width: vp.width,
                height: vp.height,
                deviceScaleFactor: 1,
                mobile: false,
              })
              .catch(() => {});
            await this.cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
          }
        }
      }
    } else {
      if (this.live && fullPage && !selector) {
        // Do not resize the user's real tab with emulation; capture a clipped surface.
        const metrics = await this.cdp.send('Page.getLayoutMetrics');
        const size = metrics.cssContentSize || metrics.contentSize;
        const fullHeight = Math.ceil(size.height);
        const targetHeight = Math.min(fullHeight, 16384);
        if (targetHeight < fullHeight) warning = `page is ${fullHeight}px tall; captured the first 16384px`;
        clip = { x: 0, y: 0, width: Math.ceil(size.width), height: targetHeight, scale: 1 };
        width = clip.width;
        height = clip.height;
      } else if (selector) {
        const rect = await this.evaluate(`(() => {
          const el = ${selectorExpression(selector)};
          if (!el) return null;
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height };
        })()`);
        if (!rect) throw new Error(`element not found: ${selector}`);
        if (rect.width <= 0 || rect.height <= 0) throw new Error(`element has zero size: ${selector}`);
        clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 };
        width = Math.ceil(rect.width);
        height = Math.ceil(rect.height);
      } else {
        const vp = await this.evaluate('({ width: innerWidth, height: innerHeight })', { awaitPromise: false });
        width = vp.width;
        height = vp.height;
      }

      if (clip) {
        clip = {
          x: Math.max(0, Math.round(clip.x)),
          y: Math.max(0, Math.round(clip.y)),
          width: Math.round(clip.width),
          height: Math.round(clip.height),
          scale: 1,
        };
        if (clip.width <= 0 || clip.height <= 0) {
          throw new Error(`screenshot clip has zero size (${clip.width}x${clip.height})`);
        }
      }

      const params = { format, fromSurface: true, captureBeyondViewport: Boolean(clip) };
      if (quality !== undefined && format === 'jpeg') params.quality = quality;
      if (clip) params.clip = clip;

      try {
        res = await this.cdp.send('Page.captureScreenshot', params, { timeout: 20000 });
      } catch (err) {
        if (err.code !== 'TIMEOUT') throw err;
        // Edge occasionally hangs on clipped captures; a viewport capture still succeeds.
        const fallback = { format, fromSurface: true };
        if (quality !== undefined && format === 'jpeg') fallback.quality = quality;
        res = await this.cdp.send('Page.captureScreenshot', fallback, { timeout: 20000 });
        warning = 'clipped screenshot timed out; captured the visible viewport instead';
        width = undefined;
        height = undefined;
      }
    }

    const buf = Buffer.from(res.data, 'base64');
    const pixels = imageSize(buf);
    let outPath = file;
    if (!outPath && this.defaultScreenshotPath) {
      outPath = this.defaultScreenshotPath();
      if (format !== 'png') outPath = outPath.replace(/\.png$/i, `.${format}`);
    }
    if (!outPath) outPath = path.join(process.cwd(), `screenshot-${Date.now()}.${format}`);
    outPath = path.resolve(outPath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buf);
    return {
      ok: true,
      tab: this.id,
      path: outPath,
      bytes: buf.length,
      width: pixels?.width ?? width,
      height: pixels?.height ?? height,
      cssWidth: width,
      cssHeight: height,
      url: this.url,
      title: this.title,
      ...(warning ? { warning } : {}),
    };
  }

  async getHtml({ selector, outer = true, frame } = {}) {
    const expr = selector
      ? `(() => { const el = ${selectorExpression(selector)}; return el ? (${outer ? 'el.outerHTML' : 'el.innerHTML'}) : null; })()`
      : 'document.documentElement.outerHTML';
    const html = await this.evaluate(expr, { awaitPromise: false, frame });
    if (html == null) throw new Error(`element not found: ${selector}`);
    const cut = truncateText(html, 500000);
    return {
      ok: true,
      tab: this.id,
      html: cut.text,
      length: cut.total,
      returned: cut.returned,
      truncated: cut.truncated,
    };
  }

  async getText({ selector, frame } = {}) {
    const expr = selector
      ? `(() => { const el = ${selectorExpression(selector)}; return el ? (el.innerText || el.textContent || '') : null; })()`
      : `(document.body ? document.body.innerText : '')`;
    const text = await this.evaluate(expr, { awaitPromise: false, frame });
    if (text == null) throw new Error(`element not found: ${selector}`);
    const cut = truncateText(text, 300000);
    return {
      ok: true,
      tab: this.id,
      text: cut.text,
      length: cut.total,
      returned: cut.returned,
      truncated: cut.truncated,
    };
  }

  async snapshot({ maxNodes = 4000, depth = Infinity, boxes = false, find, frame } = {}) {
    this.assertNoDialog();
    await this.refreshLocation();
    let frameId;
    if (frame) frameId = (await this.resolveFrame(frame)).id;
    const res = await this.cdp.send('Accessibility.getFullAXTree', frameId ? { frameId } : {}, { timeout: 60000 });
    if (!frame) this.refs.beginSnapshot();
    const rendered = renderAxTree(res.nodes || [], {
      maxNodes,
      maxDepth: depth,
      uidFor: (backendNodeId, node) => this.refs.uidFor(backendNodeId, node),
    });
    let lines = rendered.lines;
    if (find) {
      const needle = String(find).toLowerCase();
      lines = lines.filter((entry) => entry.line.toLowerCase().includes(needle));
    }
    if (boxes) await this.#addBoxes(lines);
    // A ref that is not in the returned snapshot must not remain resolvable:
    // max-nodes/find are contracts about which refs are current. A frame
    // snapshot is a zoom-in, not a replacement of the top-frame refs.
    if (!frame) {
      const visible = new Set(lines.map((entry) => entry.uid).filter(Boolean));
      for (const uid of [...this.refs.byUid.keys()]) {
        if (!visible.has(uid)) this.refs.byUid.delete(uid);
      }
    }
    return {
      ok: true,
      tab: this.id,
      url: this.url,
      title: this.title,
      text: formatSnapshotText(lines),
      nodes: lines.length,
      totalNodes: rendered.total,
      maxNodes,
      truncated: rendered.truncated,
      generation: this.refs.generation,
      ...(find ? { find } : {}),
    };
  }

  async #addBoxes(lines) {
    let budget = 200;
    for (const entry of lines) {
      if (!entry.uid || !entry.actionable || entry.backendNodeId == null || budget-- <= 0) continue;
      try {
        const { model } = await this.cdp.send(
          'DOM.getBoxModel',
          { backendNodeId: entry.backendNodeId },
          { timeout: 2000 },
        );
        const q = model?.content;
        if (!q || q.length < 8) continue;
        const xs = [q[0], q[2], q[4], q[6]];
        const ys = [q[1], q[3], q[5], q[7]];
        const x = Math.round(Math.min(...xs));
        const y = Math.round(Math.min(...ys));
        const w = Math.round(Math.max(...xs) - Math.min(...xs));
        const h = Math.round(Math.max(...ys) - Math.min(...ys));
        entry.line += ` [box=${x},${y},${w},${h}]`;
      } catch {
        /* not every AX node has a box */
      }
    }
  }

  async resolveUid(uid) {
    const ref = this.refs.get(uid);
    if (!ref) {
      const err = staleRefError(uid, this.refs.generation);
      err.message += ` [session ${this.id}, refs ${this.refs.byUid.size}]`;
      throw err;
    }
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { object } = await this.cdp.send(
          'DOM.resolveNode',
          { backendNodeId: ref.backendNodeId },
          { timeout: 8000 },
        );
        if (object?.objectId) return { ref, objectId: object.objectId };
        lastError = new Error('DOM.resolveNode returned no object');
      } catch (err) {
        lastError = err;
      }
      // A background/frozen renderer can miss DOM.resolveNode for a while.
      // Bringing the tab to front wakes it; then retry once.
      await this.cdp.send('Page.bringToFront').catch(() => {});
      await sleep(200);
    }
    const err = staleRefError(uid, this.refs.generation);
    err.message += ` [backendNodeId ${ref.backendNodeId}; ${lastError?.message || 'no object'}]`;
    throw err;
  }

  async #callOn(objectId, functionDeclaration, timeout = 30000) {
    return this.cdp.send(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      },
      { timeout },
    );
  }

  async #callOnArgs(objectId, functionDeclaration, args, timeout = 30000) {
    return this.cdp.send(
      'Runtime.callFunctionOn',
      {
        objectId,
        functionDeclaration,
        arguments: args.map((value) => ({ value })),
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      },
      { timeout },
    );
  }

  async elementInfoByUid(uid) {
    const { ref, objectId } = await this.resolveUid(uid);
    let res;
    try {
      res = await this.#callOn(objectId, ACTIONABILITY_FN);
    } catch (err) {
      const wrapped = staleRefError(uid, this.refs.generation);
      wrapped.message += ` [actionability failed: ${err.message}]`;
      throw wrapped;
    }
    if (res.exceptionDetails || !res.result?.value) {
      const wrapped = staleRefError(uid, this.refs.generation);
      wrapped.message += ` [actionability returned no value: ${res.exceptionDetails?.text || 'empty'}]`;
      throw wrapped;
    }
    return { ...res.result.value, uid, backendNodeId: ref.backendNodeId, role: ref.role };
  }

  assertActionable(info, { force = false, editable = false } = {}) {
    if (force) return;
    const label = info.uid || info.selector || 'element';
    if (!info.visible) throw actionError('NOT_VISIBLE', `${label} is not visible`);
    if (!info.stable) throw actionError('NOT_STABLE', `${label} is still moving`);
    if (!info.hit) throw actionError('OBSCURED', `${label} is covered by another element`);
    if (info.disabled) throw actionError('DISABLED', `${label} is disabled`);
    if (editable && !info.editable) {
      throw actionError('NOT_EDITABLE', `${label} is not an editable field`);
    }
  }

  async getCookies(urls) {
    let list = urls;
    if (typeof list === 'string') list = [list];
    if (list !== undefined && !Array.isArray(list)) throw new Error('cookies urls must be an array of URLs');
    const res = await this.cdp.send('Network.getCookies', { urls: list && list.length ? list : [this.url] });
    return { ok: true, tab: this.id, cookies: res.cookies || [] };
  }

  async setCookie(cookie) {
    const res = await this.cdp.send('Network.setCookie', cookie);
    if (!res.success) {
      throw new Error(`cookie was rejected: ${cookie.name}${cookie.domain ? ` @ ${cookie.domain}` : ''}`);
    }
    return { ok: true, tab: this.id, cookie };
  }

  async clearCookies() {
    await this.cdp.send('Network.clearBrowserCookies');
    return { ok: true, tab: this.id };
  }

  async exportState() {
    const res = await this.cdp.send('Network.getCookies', { urls: [this.url] });
    const localStorage = await this.evaluate(`(() => {
      const out = {};
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        out[key] = localStorage.getItem(key);
      }
      return out;
    })()`);
    return {
      ok: true,
      tab: this.id,
      url: this.url,
      cookies: res.cookies || [],
      localStorage: localStorage || {},
    };
  }

  async importState(state) {
    if (!state || typeof state !== 'object') throw new Error('state load needs a state object');
    let cookies = 0;
    for (const cookie of state.cookies || []) {
      if (!cookie?.name) continue;
      const payload = {
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        expires: cookie.expires,
      };
      if (!cookie.domain && state.url) payload.url = state.url;
      const result = await this.cdp.send('Network.setCookie', payload).catch(() => null);
      if (result?.success) cookies += 1;
    }
    const items = state.localStorage || {};
    const keys = Object.keys(items);
    if (keys.length) {
      await this.evaluate(`(() => {
        const items = ${JSON.stringify(items)};
        for (const [k, v] of Object.entries(items)) localStorage.setItem(k, v);
        return true;
      })()`);
    }
    return { ok: true, tab: this.id, cookies, localStorage: keys.length };
  }

  async storage({ area = 'local', action = 'get', key, value } = {}) {
    if (!['local', 'session'].includes(area)) throw new Error(`unknown storage area: ${area} (use local or session)`);
    const store = area === 'session' ? 'sessionStorage' : 'localStorage';
    if (action === 'get') {
      return this.evaluate(`(() => {
        const s = ${store};
        const k = ${key === undefined ? 'null' : JSON.stringify(key)};
        if (k !== null) return s.getItem(k);
        const out = {};
        for (let i = 0; i < s.length; i++) { const kk = s.key(i); out[kk] = s.getItem(kk); }
        return out;
      })()`);
    }
    if (action === 'set') {
      if (key === undefined) throw new Error('storage set needs a key');
      await this.evaluate(`(() => { ${store}.setItem(${JSON.stringify(key)}, ${JSON.stringify(String(value))}); return true; })()`);
      return { ok: true, tab: this.id, area, key };
    }
    if (action === 'remove') {
      if (key === undefined) throw new Error('storage remove needs a key');
      await this.evaluate(`(() => { ${store}.removeItem(${JSON.stringify(key)}); return true; })()`);
      return { ok: true, tab: this.id, area, key };
    }
    if (action === 'clear') {
      await this.evaluate(`(() => { ${store}.clear(); return true; })()`);
      return { ok: true, tab: this.id, area };
    }
    throw new Error(`unknown storage action: ${action}`);
  }

  async upload({ selector, files } = {}) {
    this.assertNoDialog();
    if (!selector) throw new Error('upload needs a selector');
    if (!files || !files.length) throw new Error('upload needs at least one file');
    const resolved = files.map((f) => path.resolve(f));
    for (const f of resolved) {
      if (!fs.existsSync(f)) throw new Error(`file not found: ${f}`);
    }
    // Resolve the element in page context so text=/xpath=/shadow selectors work
    // the same way they do for click and friends.
    const evaluated = await this.cdp.send('Runtime.evaluate', {
      expression: selectorExpression(selector),
      returnByValue: false,
      userGesture: true,
    });
    const objectId = evaluated.result?.objectId;
    if (!objectId) throw new Error(`file input not found: ${selector}`);
    let fileObjectId = objectId;
    try {
      const control = await this.#callOn(
        objectId,
        'function () { return (this.tagName === "LABEL" && this.control) ? this.control : this; }',
      );
      if (control.result?.objectId) fileObjectId = control.result.objectId;
      await this.cdp.send('DOM.setFileInputFiles', { files: resolved, objectId: fileObjectId });
      return { ok: true, tab: this.id, selector, files: resolved };
    } finally {
      if (fileObjectId !== objectId) await this.releaseObject(fileObjectId);
      await this.releaseObject(objectId);
    }
  }

  async pdf({ file, landscape = false, printBackground = true } = {}) {
    this.assertNoDialog();
    const res = await this.cdp.send(
      'Page.printToPDF',
      { printBackground, landscape, preferCSSPageSize: true },
      { timeout: 60000 },
    );
    const buf = Buffer.from(res.data, 'base64');
    const outPath = path.resolve(file || path.join(process.cwd(), `page-${Date.now()}.pdf`));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, buf);
    return { ok: true, tab: this.id, path: outPath, bytes: buf.length };
  }

  async dialog({ accept, promptText, dismiss } = {}) {
    if (!this.pendingDialog) return { ok: true, tab: this.id, dialog: null };
    const dialog = this.pendingDialog;
    // A bare `dialog` is a read: it must not dismiss the dialog it reports.
    if (accept === undefined && dismiss === undefined) {
      return { ok: true, tab: this.id, dialog };
    }
    await this.cdp.send('Page.handleJavaScriptDialog', {
      accept: dismiss ? false : Boolean(accept),
      promptText: promptText ?? dialog.defaultPrompt ?? '',
    });
    this.pendingDialog = null;
    return { ok: true, tab: this.id, dialog, handled: true, accepted: !dismiss && Boolean(accept) };
  }

  async emulate({ offline, latency, downloadKbps, uploadKbps, width, height, deviceScaleFactor, mobile, userAgent, reset } = {}) {
    if (reset) {
      await this.cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
      this.deviceMetrics = null;
      if (this.userAgentOverride) {
        await this.cdp.send('Emulation.setUserAgentOverride', { userAgent: '' }).catch(() => {});
        this.userAgentOverride = null;
      }
      await this.cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
      return { ok: true, tab: this.id, reset: true };
    }
    if (offline !== undefined || latency !== undefined || downloadKbps !== undefined || uploadKbps !== undefined) {
      await this.cdp.send('Network.emulateNetworkConditions', {
        offline: Boolean(offline),
        latency: latency ?? 0,
        downloadThroughput: downloadKbps === undefined ? -1 : (downloadKbps * 1024) / 8,
        uploadThroughput: uploadKbps === undefined ? -1 : (uploadKbps * 1024) / 8,
      });
    }
    if ((width === undefined) !== (height === undefined)) {
      throw new Error('emulate needs both width and height, or neither');
    }
    if (width !== undefined && height !== undefined) {
      this.deviceMetrics = { width, height, deviceScaleFactor: deviceScaleFactor ?? 1, mobile: Boolean(mobile) };
      await this.cdp.send('Emulation.setDeviceMetricsOverride', this.deviceMetrics);
    }
    if (userAgent) {
      this.userAgentOverride = userAgent;
      await this.cdp.send('Emulation.setUserAgentOverride', { userAgent });
    }
    return { ok: true, tab: this.id };
  }

  setDialogPolicy(policy) {
    if (!['accept', 'dismiss', 'manual'].includes(policy)) {
      throw new Error(`unknown dialog policy: ${policy} (use accept, dismiss or manual)`);
    }
    this.dialogPolicy = policy;
    return { ok: true, tab: this.id, policy };
  }

  devtoolsUrl(cdpOrigin) {
    const ws = this.target.webSocketDebuggerUrl || '';
    const path = ws.replace(/^wss?:\/\//, '');
    return `${cdpOrigin}/devtools/inspector.html?ws=${path}`;
  }

  dispose() {
    this.connected = false;
    try {
      this.cdp.close();
    } catch {
      /* ignore */
    }
  }
}
