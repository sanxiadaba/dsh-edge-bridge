# DSH Edge Bridge

Drive **your real Microsoft Edge** — the one with your logins, cookies and extensions — from a local agent. One zero-dependency Node daemon owns the browser; a CLI, a JSON HTTP API and an MCP server are thin clients over it.

```
agent / MCP client / shell
        │  MCP stdio, or HTTP/CLI
        ▼
   dshedge bridge (127.0.0.1:9333, token)
        ├── automation Edge  127.0.0.1:9334  ~/.dsh/browser/edge-profile
        └── daily Edge       127.0.0.1:9449  ~/.dsh/browser/edge-daily
```

## Why this exists

Most browser tools for agents launch a fresh browser you then have to log into again. This one attaches to a persistent Edge profile instead, keeps it alive across CLI calls and agent restarts, and keeps the automation profile separate from the browser you actually use.

Version 2 adds the layer the agent-facing tools converged on:

- **Snapshots with refs.** `snapshot` returns an accessibility tree where every DOM-backed node has an opaque `uid` (`e12`). `click`/`type`/`hover` accept that uid. Refs expire on navigation and fail with a `STALE_REF` error instead of clicking the wrong node.
- **Actionability before input.** visible → stable for two frames → hit-tested at the click point → enabled/editable. Editable means a text input/textarea/contenteditable, not a checkbox, file input, select or readonly field. `--force` is the explicit override.
- **Truthful results.** Every acting command returns `changed` (`url`, `title`, `generation`, `dialog`) after a short settle, not just `ok:true`.
- **Sessions and tab leases.** Two agents can share one browser; each session has its own selected tab, and a tab is owned by the session that created or first drove it.
- **MCP.** `dshedge-mcp` exposes the same surface as Model Context Protocol tools over stdio.
- **Network routes and storage state.** Fulfill/abort matching requests, and save/load cookies + localStorage for a login you want to reproduce.

## How it compares

Approximate figures as of 2026-11-27; see each project for current numbers.

| | This bridge | [chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) | [playwright-mcp](https://github.com/microsoft/playwright-mcp) | [browser-use](https://github.com/browser-use/browser-use) |
| --- | --- | --- | --- | --- |
| Browser | Edge, including the user's daily profile | Chrome only (Edge requests declined) | Chromium/Firefox/WebKit via Playwright | Chromium, local or cloud |
| Runtime | zero npm dependencies, Node 22+ | Node + Puppeteer | Node + Playwright | Python + Playwright |
| Agent interface | MCP stdio, CLI, HTTP JSON | MCP | MCP | Python REPL + MCP |
| Snapshot refs | yes (`uid`) | yes (`uid`) | yes (`ref`) | yes (`backendNodeId`) |
| Per-session tab routing | yes | yes (`pageId`) | isolated contexts | one browser per agent |
| Network mocking | route/fulfill/abort | opt-in | opt-in | limited |
| Storage state | cookies + localStorage (current origin) | storage tools | full storage state | profile-based |
| Install | clone + one PowerShell script | npx | npx | pip |

The niche is deliberate: Windows + Edge + the user's already-signed-in profile, with no browser download and no runtime dependencies.

## Requirements

- Windows 10/11
- Microsoft Edge (stable)
- Node.js 22 or newer

## Install

```powershell
git clone https://github.com/sanxiadaba/dsh-edge-bridge.git
cd dsh-edge-bridge
.\scripts\install.ps1
```

The installer links `app/` to `%USERPROFILE%\.dsh\browser\app` and `skill/` to `%USERPROFILE%\.dsh\skills\edge-browser` as junctions, and writes `dshedge` / `dshedge-mcp` shims into `%APPDATA%\npm`. Because the runtime is a junction, `git pull` is the upgrade path — no reinstall. Use `-Copy` if the checkout will not stay on this machine.

Uninstall:

```powershell
.\scripts\uninstall.ps1              # removes runtime, skill and shims; keeps profiles
.\scripts\uninstall.ps1 -PurgeData   # also deletes cookies, logins and downloads
```

## Quick start

```powershell
dshedge live ensure                  # start/attach your daily Edge with CDP
dshedge live snapshot                # accessibility tree with uid refs
dshedge live click --uid e12         # act on a ref
dshedge live type --uid e15 "hello"  # fill a field
dshedge live snapshot --find "Save"  # narrow the snapshot
```

Automation profile (separate cookies and history, safe for jobs):

```powershell
dshedge start https://example.com
dshedge snapshot --boxes
dshedge click --uid e3
dshedge shot C:\temp\page.png --full
```

`dshedge live ...` may restart the daily Edge if it is running without CDP. It closes only windows using `edge-daily` and reopens with `--restore-last-session`; save unsaved form input first.

## MCP

```powershell
dshedge-mcp
```

Generic MCP client config:

```json
{
  "mcpServers": {
    "dshedge": {
      "command": "node",
      "args": ["C:\\Users\\you\\.dsh\\browser\\app\\mcp.mjs"]
    }
  }
}
```

Tools: `browser_snapshot`, `browser_click`, `browser_type`, `browser_navigate`, `browser_tabs`, `browser_screenshot`, `browser_evaluate`, `browser_wait`, `browser_console`, `browser_network`, `browser_network_body`, `browser_dialog`, `browser_cdp`.

The MCP server is a facade over the same HTTP API; it does not open a second browser. Each MCP process gets its own session id, so two clients do not fight over the selected tab.

## How refs work

`snapshot` renders the page as an indented accessibility tree:

```
- RootWebArea "Basic Fixture"
  - heading "Basic Fixture" [level=1] [uid=e2]
  - button "Click me" [uid=e3] [box=16,120,80,32]
  - textbox "name" [uid=e5]
```

- `[uid=eN]` is only present on nodes backed by a DOM node.
- Refs belong to the current document generation; `Page.frameNavigated` bumps the generation and clears them.
- A ref that is not in the latest snapshot fails with `STALE_REF` and tells you to snapshot again. It never silently falls back to a selector.
- `--depth N` limits the tree, `--max-nodes N` caps output, `--boxes` adds viewport boxes for actionable nodes, `--find text` filters lines.
- Refs are top-frame only. For same-process iframes use `frames` plus `--frame` with `eval`/`text`/`html`/`wait`.

## Sessions and leases

Every request may carry a session id (`--session`, `DSH_EDGE_SESSION`, or the MCP process's own id). A session remembers its own selected tab, so two agents can work on different tabs of one browser.

The first session that creates or acts on a tab owns it. Another session gets `TAB_BUSY`; pass `--force` to override. `tabs` shows the owner in brackets.

## Network routes

```powershell
dshedge route add "*api/data*" --status 200 --body '{"value":"mocked"}' --content-type application/json
dshedge route add "*analytics*" --abort
dshedge route list
dshedge route clear
```

Interception is enabled only while at least one route exists. Unmatched requests are continued unchanged.

## Storage state

```powershell
dshedge state save C:\temp\auth.json    # cookies + localStorage for the current origin
dshedge state load C:\temp\auth.json
```

This is meant for reproducing a login, not for extracting passwords. Cookie values are written to the file in plain text; treat it as a secret.

## Commands

| Task | Command |
| --- | --- |
| Daily browser | prefix a page command with `live` |
| Lifecycle | `live ensure`, `live restart`, `status`, `start [url]`, `stop [--all]` |
| Tabs | `tabs`, `new <url>`, `activate <tab>`, `close [tab] [--force]`, `detach <tab>` |
| Navigate | `open <url>`, `back`, `forward`, `reload [--hard]`, `history` |
| Observe | `snapshot [--depth N] [--max-nodes N] [--boxes] [--find s]`, `text [sel]`, `html [sel]` |
| Act | `click <sel> \| --uid eN`, `type <sel> "text" \| --uid eN`, `hover`, `press`, `scroll`, `upload` |
| Wait | `wait <sel>`, `wait --fn "<expr>"` |
| Capture | `shot [path] [--full] [--selector s] [--format png\|jpeg]`, `pdf [path]` |
| Debug | `console`, `net`, `body <requestId>`, `cdp <Method> '<json>'` |
| State | `cookies`, `storage`, `dialog`, `dialog-policy`, `downloads`, `emulate` |
| Traffic | `route add\|list\|clear` |
| Reuse | `state save\|load <file>` |
| Window | `window [--maximize\|--minimize\|--normal\|--fullscreen] [--width px --height px]` |
| Frames | `frames`; `eval/text/html/wait --frame <id\|url>` |

`--tab` accepts a full id, an 8-char id prefix, an index, a URL/title substring, or `active`. `--json` makes HTTP-backed commands machine-readable.

Selectors: CSS, `text=Sign in` (exact, then shortest containing element), `xpath=//button[...]`, and shadow DOM with `my-app >>> button.primary`.

## Security

- The bridge binds to `127.0.0.1`, rejects non-loopback `Host` headers, and requires a per-run token from `~/.dsh/browser/state.json`.
- HTTP is token-gated except `GET /health`, which reports only bridge/Edge status and ports. Raw CDP on `9334`/`9449` is **not** authenticated: any local process that can reach those ports controls that browser. Never expose or forward them.
- `live` controls your real profile. `cookies --clear` and `storage --clear` are destructive; live cookie clearing requires `--force`.
- Profiles contain cookies, sessions and saved passwords. Treat `~/.dsh/browser` and any `state save` file as secrets.
- No CAPTCHA bypass, stealth or anti-bot promise. Attaching to a real profile is the honest advantage; detection is still possible.

## Limitations

- Windows only; Edge only.
- One Edge instance per profile; the CDP port must be free.
- `live ensure` can restart your daily Edge (with session restore). Other Edge profiles are left alone.
- Uid refs are top-frame only. Cross-origin iframes/OOPIFs need `frames`/raw CDP; full OOPIF action support is not implemented.
- OS file pickers, print dialogs and native save-as dialogs are outside CDP.
- `state save/load` covers cookies and localStorage for the current origin; sessionStorage and IndexedDB are not included.
- The bridge is a local developer/agent tool, not a multi-user service.

## Tests

```powershell
npm run check
npm test
# desktop-free run (window and live-profile scenarios are skipped):
$env:DSH_TEST_HEADLESS='1'; npm test
```

The suite launches its own Edge profile on ephemeral ports and serves local fixtures, so it never touches your daily browser. It covers lifecycle, crash recovery, tab refs and leases, snapshot uid refs and stale-ref errors, actionability, forms/shadow DOM, frames, screenshots/PDF, console/network/body, network routes, storage state, cookies, dialogs, uploads, downloads, window bounds, live-profile isolation, bridge restarts and an MCP round trip.

CI runs the headless subset on Windows. The `window` and `live profile` scenarios need a desktop session and are marked skipped in that run.

## Development

```
app/bridge.mjs    daemon, Edge lifecycle, sessions, HTTP routes
app/page.mjs      per-tab observation, actionability, actions, network, state
app/snapshot.mjs  accessibility-tree rendering and the uid registry
app/cdp.mjs       minimal CDP WebSocket client
app/cli.mjs       dshedge CLI
app/mcp.mjs       MCP stdio facade
```

`npm run check` syntax-checks every entry point. The runtime is intentionally dependency-free; new dependencies need a very good reason.

## License

MIT. See [LICENSE](LICENSE).



