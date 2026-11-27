# Changelog

## 2.0.0 — 2026-11-27

Agent-native release. This version intentionally breaks the 1.x surface; the CLI
and HTTP API were redesigned around snapshots, refs and sessions.

### Added

- `snapshot` now renders a hierarchical accessibility tree with an opaque `uid`
  per DOM-backed node, `--depth`, `--max-nodes`, `--boxes` and `--find`.
- `click`, `type`, `hover` and `scroll` accept `--uid`; stale refs fail with
  `STALE_REF` instead of falling back to a selector.
- Actionability gate: visible → stable for two frames → hit-tested → enabled/
  editable. `--force` is the explicit override.
- Acting commands return `changed` (url/title/generation/dialog) and optionally
  `snapshot` (`--include-snapshot`).
- Sessions and tab leases: `--session`, per-session selected tab, `TAB_BUSY` for
  a tab owned by another session, `--force` to override.
- MCP stdio server (`dshedge-mcp`, `app/mcp.mjs`) with 12 browser tools.
- Network routes: `route add|list|clear`, fulfill/abort via the Fetch domain.
- Storage state: `state save|load` for cookies + localStorage of the current origin.
- Dialog and popup visibility in action results; `Page.navigatedWithinDocument`
  updates the cached URL.
- `host` header validation, timing-safe token comparison, 8 MB request-body cap,
  8 MB Network buffer, 8 KB console/network entry cap, run-time log rotation.

### Changed

- `close`, `activate`, `detach` and page commands share one tab resolver; the
  8-char id printed by `tabs` works everywhere, and ambiguous prefixes fail with 409.
- `/health` probes Edge instead of trusting a stale socket, and no longer exposes
  extension state.
- `navigate`/`back`/`forward`/`reload` return `changed` and settle briefly.
- `cookies` reports a rejected cookie as an error instead of `ok:false` with 200.
- `--json` now applies to `stop`; `status --json` redacts the bridge token.
- `install.ps1` writes shims with OEM encoding so non-ASCII profile paths work, and
  installs a `dshedge-mcp` shim.

### Fixed

- Malformed request targets crashed the daemon before authentication.
- Killing Edge left the bridge attached to a dead socket; the next command failed
  with `cannot list Edge targets`. The bridge now probes liveness and reconnects.
- `new` returned before the requested URL committed, producing an empty title.
- A transient `/json/list` failure could dispose every attached page (and all refs).
- Edge first-run/sync `edge://` tabs could be selected as the default target.
- Background tabs broke actionability because `requestAnimationFrame` never fires;
  the stability check now falls back to timers.
- HTML/text truncation is reported (`truncated/returned/length`) and never splits a
  surrogate pair; snapshot truncation is reported and configurable.
- Full-page JPEG screenshots keep `quality`; screenshot dimensions report real
  pixels, not CSS pixels.
- `emulate --reset` clears the user-agent override; one-axis size overrides are
  rejected instead of silently ignored.
- `click --count 0`, `--dy 0`, duplicate scalar flags, invalid timeouts and unknown
  storage areas are rejected or handled correctly.
- `pdf`/`upload` respect a pending dialog; console/network entries are byte-capped.
- `switch` to a new document invalidates refs; same-tab history and SPA URL changes
  no longer time out.

### Removed

- The unreachable `chrome.debugger` extension subsystem, `/ext*` routes, extension
  token/CRX artifacts and the ghost `live-install` command. `live` is CDP-only.
- The `--browser` flag (it was never read by the bridge).

### Tests

- 41 scenarios across integration, MCP, sessions, network routes and storage state.
- Fixed three assertions that could pass without exercising the feature (activate,
  concurrent cold start, bridge restart).
- Crash recovery, delayed new tabs and background-tab uid actions are covered.
- CI runs the headless subset; the `window` and `live profile` scenarios are
  desktop-only.

## 1.3.0 — 2026-11-12

- Navigation waits now require a new document, not the old page's `readyState`;
  `beforeunload` is accepted so navigation is not cancelled.
- In-flight locks for browser ensure/attach; no leaked CDP sockets.
- Daily profile is restarted only when explicitly requested; `live status`/`tabs`
  are read-only.
- Daily-profile downloads are no longer redirected into the bridge folder.
- `cookies --clear` on the live profile requires `--force`.
- UTF-8-safe request bodies, safe `type --clear` on number inputs, JPEG extensions,
  emulation restore, tall-page caps.
- 30-scenario integration suite, isolated fixture server, Windows Actions workflow.

## 1.2.0 — 2026-11-10

- History navigation, window bounds, frame listing and frame-scoped
  `eval`/`text`/`html`/`wait`.
- True `live restart`; stricter active-tab semantics; profile-scoped restarts.

## 1.1.0 — 2026-11-08

- Initial public release: zero-dependency CDP bridge with daily and automation
  profiles, tabs, DOM/input, screenshots/PDF, console/network, cookies/storage,
  dialogs, downloads and raw CDP.



