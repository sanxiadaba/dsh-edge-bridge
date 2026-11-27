---
name: edge-browser
description: >
  Control and debug the user's Microsoft Edge browser through a local CDP bridge:
  take accessibility snapshots with uid refs, click/type by ref, navigate, fill
  forms, upload files, take screenshots or PDFs, read DOM/text, inspect console and
  network traffic, mock requests, save/load login state, emulate devices or offline,
  and run raw Chrome DevTools Protocol. Use for any request to browse a site, test
  or debug a web app, automate a logged-in workflow, scrape a rendered page, watch
  browser console/network, or "接管/调试我的浏览器". Also use when a page should be
  opened visibly for the user.
---

# Edge browser control

`dshedge` drives one persistent, visible Edge browser over CDP. The bridge is a
zero-dependency Node daemon; the Edge profile keeps cookies and logins, so
authenticated sites usually work without re-login.

Runtime layout:

| Path | Purpose |
| --- | --- |
| `~/.dsh/browser/app/cli.mjs` | CLI (this skill's entry point) |
| `~/.dsh/browser/app/mcp.mjs` | MCP stdio server |
| `~/.dsh/browser/app/bridge.mjs` | CDP bridge daemon |
| `~/.dsh/browser/edge-daily` | persistent daily profile used by `live` |
| `~/.dsh/browser/edge-profile` | separate automation profile |
| `~/.dsh/browser/screenshots` | default screenshots |
| `~/.dsh/browser/logs/bridge.log` | bridge log |

`dshedge` and `dshedge-mcp` are on PATH. If not, run the same arguments through
`node "$env:USERPROFILE\.dsh\browser\app\cli.mjs"`.

## First move

For the user's daily browser (the default for user-facing tasks):

```powershell
dshedge live ensure     # starts bridge + daily Edge if needed
dshedge live snapshot   # accessibility tree with uid refs
```

Do not start by launching Edge manually. `live ensure` attaches if the daily Edge
already has CDP; otherwise it restarts the same daily profile with
`--restore-last-session`. If the user has unsaved form input, say that the browser
may be restarted before running it.

For a job that must not touch the user's browsing state, use the automation profile:
`dshedge start` (or omit `live` on any command).

Do not launch a second bridge or a second Edge with the same profile.

## Core loop

1. **Snapshot** — `dshedge live snapshot` (add `--boxes` for coordinates,
   `--find "Save"` to narrow, `--depth 6` to limit).
2. **Act by ref** — `dshedge live click --uid e12`,
   `dshedge live type --uid e15 "hello" --clear`, `hover`, `press`, `upload`.
3. **Read the result** — every acting command returns `changed: {url, title,
   generation, dialog}`. If nothing changed, do not assume the action worked.
4. **Snapshot again** after navigation or any large DOM change.

Refs are document-scoped:

- `[uid=eN]` comes from the latest snapshot. Navigation invalidates all refs.
- A stale ref fails with `STALE_REF`; take a new snapshot. Never substitute a
  selector for a stale ref.
- Refs are top-frame only. For same-process iframes: `frames`, then
  `eval/text/html/wait --frame <id|url>`.
- If an element is covered or disabled, the action fails with `OBSCURED` /
  `DISABLED` / `NOT_VISIBLE` / `NOT_STABLE`. Use `--force` only when the overlay
  is decorative or you intentionally bypass actionability.

Selectors remain available as an escape hatch: CSS, `text=Sign in` (exact, then
shortest containing element), `xpath=//button[...]`, shadow DOM
`my-app >>> button.primary`.

## Sessions

Two agents can share one browser without fighting over the selected tab:

```powershell
dshedge new https://example.com --session alice
dshedge open https://other.example --session bob --tab active
dshedge click --uid e3 --session alice
```

`--session` (or `DSH_EDGE_SESSION`) gives each agent its own selected tab. The
session that creates or first acts on a tab owns it; another session gets
`TAB_BUSY` unless it passes `--force`. `tabs` shows the owner in brackets.

## MCP

If the client speaks MCP, use `dshedge-mcp` instead of the CLI. Tools:
`browser_snapshot`, `browser_click`, `browser_type`, `browser_navigate`,
`browser_tabs`, `browser_screenshot`, `browser_evaluate`, `browser_wait`,
`browser_console`, `browser_network`, `browser_network_body`, `browser_dialog`, `browser_cdp`.
Start with `browser_snapshot`; pass the returned uids to click/type.

## Commands

Prefix with `live` for the daily browser; without it, the automation profile is used.

| Task | Command |
| --- | --- |
| Start / stop | `dshedge start [url]`, `dshedge stop [--edge\|--all]` |
| Tabs | `tabs`, `new <url>`, `activate <tab>`, `close [tab] [--force]`, `detach <tab>` |
| Navigate | `open <url>` (alias `goto`), `back`, `forward`, `reload [--hard]`, `history` |
| Observe | `snapshot [--depth N] [--max-nodes N] [--boxes] [--find s]`, `text [sel]`, `html [sel]` |
| Act | `click <sel> \| --uid eN`, `type <sel> "text" \| --uid eN [--clear] [--submit]` |
| Keys / wheel | `press "Control+a"`, `scroll [--dy 600]` |
| Wait | `wait <sel>`, `wait --fn "<expr>"` |
| Capture | `shot [path] [--full] [--selector s]`, `pdf [path]` |
| Debug | `console [--clear] [--level error]`, `net [--filter api] [--failed-only]`, `body <requestId>` |
| Traffic | `route add "*api/*" --status 200 --body '{}'`, `route list`, `route clear` |
| Reuse | `state save auth.json`, `state load auth.json` |
| State | `cookies`, `storage`, `dialog`, `dialog-policy`, `downloads`, `emulate` |
| Raw CDP | `cdp Page.navigate '{"url":"..."}'`, `cdp Target.getTargets --tab browser` |

Target a tab with `--tab <id|8-char-id|index|url-substring|active>`. Prefer an id or
URL substring: indexes shift. Add `--json` for the machine-readable envelope.

## Debugging a web app

1. `dshedge live console --clear` and `dshedge live net --clear`.
2. Reproduce with `click` / `type` / `open`.
3. `console` for errors; `net --failed-only` for failed requests.
4. `body <requestId>` for a response payload; `route add` to stub a dependency.
5. Raw CDP for anything unwrapped; `devtools --open` for manual inspection.

Console and network buffers are per tab and in memory. A bridge restart or tab
close empties them; re-capture after a restart.

## Safety

- The daily and automation profiles contain cookies, logins, extensions and
  sessions. Treat everything in them as private. Do not read cookies, passwords or
  storage unless the task requires it.
- Confirm before irreversible actions: payments, posting, sending messages,
  deleting data, changing account settings.
- `cookies --clear` on the live profile is refused without `--force`; clearing
  cookies logs the user out of every site. `storage --clear` is equally destructive.
- `live ensure`/`live restart` may close daily-profile Edge windows. Save form input
  first and tell the user when a restart is possible.
- The bridge binds to `127.0.0.1`, validates the Host header and requires a per-run
  token; raw CDP on 9334/9449 has no token. Never expose or forward either port.
- `state save` writes cookie values in plain text; treat the file as a secret.
- No CAPTCHA/stealth bypass. If a site blocks automation, report it; do not claim
  success.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `bridge did not start` | Read `~/.dsh/browser/logs/bridge.log`; check port 9333 |
| `STALE_REF` | Page changed; run `snapshot` again and use the new uid |
| `OBSCURED` / `DISABLED` | Close the overlay or pick another element; `--force` only if intentional |
| `TAB_BUSY` | Another session owns the tab; use another tab or `--force` |
| `a JavaScript dialog is open` | `dshedge dialog --accept` or `--dismiss` |
| Screenshot is blank | `activate <tab>` first; wait for load |
| 401 from bridge | `dshedge stop` then retry; the token rotates |
| `daily Edge: not connected` | `dshedge live ensure` (may restart Edge) |

Full flag and HTTP reference: `references/api.md`.
