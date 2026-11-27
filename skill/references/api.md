# dshedge reference

Complete command, flag and HTTP API reference for DSH Edge Bridge 2.x.

## Architecture

```
DSH agent / MCP client / human
      │  dshedge CLI or MCP stdio
      ▼
bridge daemon  127.0.0.1:9333   x-dsh-token
      │  Chrome DevTools Protocol over WebSocket (one socket per tab)
      ├── automation Edge  127.0.0.1:9334  ~/.dsh/browser/edge-profile
      └── daily Edge       127.0.0.1:9449  ~/.dsh/browser/edge-daily
```

- The bridge is lazy-started by any CLI command or by `dshedge-mcp`; it stays resident.
- `live` targets the daily profile (9449); commands without `live` target the automation profile (9334).
- Every page request may carry a `session` id. A session has its own selected tab and can own tabs; see [Sessions](#sessions).
- HTTP responses are `{ok:true,...}` or `{ok:false,error:{message,code}}`.

## Lifecycle

| Command | Meaning |
| --- | --- |
| `dshedge live ensure` | Start bridge + daily Edge if needed; attach if it has CDP |
| `dshedge live status` | Daily Edge status and tabs (read-only) |
| `dshedge live tabs` | List daily Edge tabs |
| `dshedge start [url] [--headless]` | Start automation Edge; navigate if a URL is given |
| `dshedge status` | Bridge, automation Edge and daily status |
| `dshedge stop [--edge\|--all]` | Stop bridge; `--edge` also closes the automation Edge |
| `dshedge profile [--open]` | Print the automation profile path |
| `dshedge version` | CLI version |
| `dshedge detach <tab>` | Close the CDP socket for a tab without closing the tab |

`live ensure` may close daily-profile Edge windows and relaunch with
`--restore-last-session`. It leaves other Edge profiles alone.

Ports and paths can be overridden with `DSH_EDGE_BRIDGE_PORT`, `DSH_EDGE_CDP_PORT`,
`DSH_EDGE_LIVE_CDP_PORT`, `DSH_EDGE_DATA`, `DSH_EDGE_PATH`, `DSH_EDGE_SESSION`.

## Sessions

| Field / flag | Meaning |
| --- | --- |
| `--session <id>` / `DSH_EDGE_SESSION` | Session id (default `default`) |
| `--force` | Override a tab owned by another session |

Rules:

- A session remembers the tab it last selected; a bare command uses that tab.
- The session that creates or first acts on a tab owns it.
- A different session that mutates the tab gets `TAB_BUSY`; `--force` overrides.
- `tabs` includes `owner`; `active` is per session.

## Tabs

```
dshedge tabs [--session id]
dshedge new <url> [--session id]
dshedge activate <tab>
dshedge close [tab] [--force]
dshedge detach <tab> [--force]
```

`<tab>` accepts a full target id, a 4+ char id prefix (the 8-char id printed by
`tabs` works), a numeric index, a URL/title substring, or `active`. Ambiguous
prefixes/substrings fail with 409 instead of guessing.

## Observe

| Command | Notes |
| --- | --- |
| `snapshot [--depth N] [--max-nodes N] [--boxes] [--find s] [--frame f]` | Accessibility tree with `[uid=eN]` refs |
| `text [selector] [--frame f]` | `innerText`; report `truncated/returned/length` |
| `html [selector] [--inner] [--frame f]` | `outerHTML`/`innerHTML`; same truncation fields |
| `eval "<expr>" [--file f] [--frame f] [--no-await]` | Awaits promises by default |
| `frames` | Frame tree (id, parent, depth, url, name) |
| `console [--clear] [--level error] [--filter s]` | Console, exceptions and Log entries |
| `net [--clear] [--filter s] [--failed-only]` | Requests with requestId, status, type, size |
| `body <requestId>` | Response body |
| `history` | Current tab's navigation history |
| `window [...]` | Get/set window bounds |
| `devtools [tab] [--open]` | DevTools frontend URL |

`snapshot` fields: `text`, `nodes`, `totalNodes`, `maxNodes`, `truncated`,
`generation`, `url`, `title`. `--json` returns the same.

A uid is valid until the top-level document changes. A missing/stale uid returns
`STALE_REF`; a detached node returns `STALE_REF` too. There is no silent fallback.

## Act

| Command | Notes |
| --- | --- |
| `click <sel>` / `click --uid eN` | Actionability gate, then real mouse events |
| `click --x 100 --y 200` | Raw viewport coordinates |
| `click --force` | Skip the gate; use `element.click()` |
| `type <sel> <text>` / `type --uid eN <text>` | Focus + `Input.insertText`; `--clear`, `--submit`, `--delay ms` |
| `hover <sel>` / `--uid eN` / `--x --y` | Mouse move |
| `press "<combo>"` | `Control+a`, `Shift+Tab`, `Enter`, `F5`, `Shift+1` |
| `scroll [--dy 600] [--selector s] [--uid eN]` | Wheel event |
| `wait <sel>` / `--fn "<expr>"` | Poll until truthy; selector or expression/function |
| `upload <selector> <file...>` | Set files; CSS, text=, xpath= and shadow selectors |
| `shot [path] [--full] [--selector s] [--format png\|jpeg] [--quality n]` | Screenshot |
| `pdf [path] [--landscape]` | `Page.printToPDF` |

Actionability checks, in order: visible → stable for two frames → hit-tested at the
action point → enabled → editable (for `type`). Editable means a text input/textarea
or contenteditable element; checkbox, radio, file input, select and readonly fields
are rejected. The same gate applies to uid refs and to selectors; there is no selector
bypass. Failures use `NOT_VISIBLE`, `NOT_STABLE`, `OBSCURED`, `DISABLED` or
`NOT_EDITABLE`.

Acting commands return:

```json
{
  "ok": true,
  "tab": "…",
  "uid": "e3",
  "element": {"tag":"button","text":"Save","x":120,"y":80,"visible":true,"stable":true,"hit":true},
  "changed": {"url":"…","title":"…","generation":2,"dialog":{"type":"alert","message":"…"}},
  "settled": 300
}
```

`changed` is a diff against the pre-action state; an empty object means no observed
change. `includeSnapshot:true` (CLI `--include-snapshot`) attaches a fresh snapshot.

## Network routes

```
dshedge route add "*api/data*" --status 201 --body '{"value":"mocked"}' --content-type application/json
dshedge route add "*analytics*" --abort
dshedge route add "*api/*" --headers '{"x-test":"1"}'
dshedge route list
dshedge route clear
```

Patterns are globs (`*`, `?`). Interception is enabled only while at least one route
exists; unmatched requests continue. Fulfilled responses appear in `net` with their
status. `--body-file` reads the body from a file.

## Storage state

```
dshedge state save C:\temp\auth.json [--tab t]
dshedge state load C:\temp\auth.json [--tab t]
```

Exports cookies for the current URL and localStorage for the current origin.
Imports both. It refuses to overwrite the bridge's own `state.json`. The file contains
plaintext cookie values; treat it as a secret. sessionStorage/IndexedDB are excluded.
`state save` creates missing parent directories.

## HTTP API

All POST endpoints require `x-dsh-token` from `~/.dsh/browser/state.json`.
`GET /health` is unauthenticated but reports only status/ports/versions.
A non-loopback `Host` header is rejected with 403. Non-POST on an action endpoint is 405.

Page endpoints accept `{live:true}` to target the daily profile and `{session:"id"}`
for session routing.

| Endpoint | Body (important fields) |
| --- | --- |
| `GET /health` | — |
| `POST /ensure` | `{headless?, url?}` |
| `POST /live/ensure` | `{}` |
| `POST /live/restart` | `{}` |
| `POST /live/status` | `{}` |
| `POST /tabs` | `{live?, session?}` |
| `POST /tabs/new` | `{url, active?, live?, session?}` |
| `POST /tabs/activate` | `{tab, live?, session?}` |
| `POST /tabs/close` | `{tab, force?, live?, session?}` |
| `POST /tabs/detach` | `{tab, live?, session?}` |
| `POST /navigate` | `{tab?, url, wait?, timeout?, session?, includeSnapshot?}` |
| `POST /back` / `/forward` | `{tab?, wait?, timeout?, session?}` |
| `POST /reload` | `{tab?, ignoreCache?, wait?, timeout?, session?}` |
| `POST /history` | `{tab?, session?}` |
| `POST /window` | `{tab?, action?, left?, top?, width?, height?}` |
| `POST /frames` | `{tab?, session?}` |
| `POST /eval` | `{tab?, expression, awaitPromise?, timeout?, frame?}` |
| `POST /snapshot` | `{tab?, maxNodes?, depth?, boxes?, find?, frame?, session?}` |
| `POST /click` | `{tab?, uid?, selector?, x?, y?, button?, count?, force?, includeSnapshot?, session?}` |
| `POST /hover` | `{tab?, uid?, selector?, x?, y?}` |
| `POST /type` | `{tab?, uid?, selector?, text, clear?, submit?, delay?, includeSnapshot?}` |
| `POST /press` | `{tab?, keys}` |
| `POST /scroll` | `{tab?, uid?, selector?, x?, y?, deltaX?, deltaY?}` |
| `POST /wait` | `{tab?, uid?, selector?, fn?, timeout?, frame?}` |
| `POST /html` | `{tab?, selector?, outer?, frame?}` |
| `POST /text` | `{tab?, selector?, frame?}` |
| `POST /screenshot` | `{tab?, file?, fullPage?, selector?, format?, quality?}` |
| `POST /pdf` | `{tab?, file?, landscape?}` |
| `POST /route` | `{tab?, action:"add\|list\|clear", route:{pattern,status?,headers?,body?,contentType?,abort?}}` |
| `POST /cookies` | `{tab?, action:"get\|set\|clear", cookie?, urls?, force?}` |
| `POST /storage` | `{tab?, area:"local\|session", action:"get\|set\|remove\|clear", key?, value?}` |
| `POST /state` | `{tab?, action:"save\|load", state?}` |
| `POST /console` | `{tab?, clear?, level?, filter?}` |
| `POST /network` | `{tab?, clear?, filter?, failedOnly?}` |
| `POST /network/body` | `{tab?, requestId}` |
| `POST /upload` | `{tab?, selector, files:[]}` |
| `POST /dialog` | `{tab?, accept?, promptText?, policy?}` |
| `POST /dialog/policy` | `{tab?, policy:"accept\|dismiss\|manual"}` |
| `POST /emulate` | `{tab?, offline?, latency?, downloadKbps?, uploadKbps?, width?, height?, deviceScaleFactor?, mobile?, userAgent?, reset?}` |
| `POST /devtools` | `{tab?, live?}` |
| `POST /downloads` | `{live?}` |
| `POST /cdp` | `{tab?:"browser"\|id, method, params, sessionId?, timeout?}` |
| `POST /shutdown` | `{closeEdge?}` |

### Errors

| Status | Meaning |
| --- | --- |
| 400 | Invalid argument, bad JSON, navigation error |
| 401 | Missing/wrong `x-dsh-token` |
| 403 | Non-loopback Host |
| 404 | Unknown route or missing element/tab/frame |
| 405 | Non-POST action request |
| 409 | Ambiguous tab prefix/substring |
| 413 | Request body over 8 MB |
| 502 | CDP connection closed / protocol error |
| 504 | CDP timeout |

Error codes: `STALE_REF`, `TAB_BUSY`, `NOT_VISIBLE`, `NOT_STABLE`, `OBSCURED`,
`DISABLED`, `NOT_EDITABLE`, `BODY_TOO_LARGE`, `TIMEOUT`, `NOT_CONNECTED`, `CLOSED`.

## Selector semantics

`selectorExpression()` compiles:

- `text=Foo` — exact `innerText`, then shortest containing element
- `xpath=//...` — `document.evaluate`
- `a >>> b` — `a.querySelector`, then `shadowRoot.querySelector("b")`
- anything else — `document.querySelector`

Coordinates are CSS pixels relative to the viewport. `elementFromPoint` runs in the
element's root node, so shadow DOM coverage checks work.

## Dialog policy

Default is `dismiss`: a dialog never blocks the bridge, and the action result carries
`changed.dialog`. `manual` leaves it pending; page commands then fail until
`dshedge dialog --accept|--dismiss`. `accept` auto-accepts every dialog. A bare
`dshedge dialog` is read-only: it reports the pending dialog without dismissing it.
`window` accepts only `maximize`, `minimize`, `fullscreen` or `normal`; bounds must be
non-negative numbers.

## Files and logs

```
~/.dsh/browser/
├── app/                bridge.mjs, page.mjs, snapshot.mjs, cdp.mjs, cli.mjs, mcp.mjs
├── edge-daily/         persistent daily profile used by live
├── edge-profile/       automation profile
├── screenshots/
├── downloads/
├── logs/bridge.log     rotated at 5 MB (one .1 file)
└── state.json          {pid, port, cdpPort, token, profile}
```

`state.json` is rewritten on every bridge start; never point `state save` at it.

## MCP tools

| Tool | Purpose |
| --- | --- |
| `browser_snapshot` | AX tree with uid refs; `depth`, `maxNodes`, `boxes`, `find`, `live` |
| `browser_click` | `uid` or selector; `force`, `includeSnapshot`, `live` |
| `browser_type` | `uid` or selector; `clear`, `submit` |
| `browser_navigate` | URL; returns changed state |
| `browser_tabs` | `action: list\|new\|close\|activate`, `live` |
| `browser_screenshot` | file/fullPage/selector/format/quality, `live` |
| `browser_evaluate` | expression, optional frame, `live` |
| `browser_wait` | selector or `fn`, `live` |
| `browser_console` | clear/level/filter, `live` |
| `browser_network` | filter/failedOnly/clear, `live` |
| `browser_network_body` | requestId, `live` |
| `browser_dialog` | read (no flags) or `accept`/`dismiss` + `promptText`, `live` |
| `browser_cdp` | raw method/params, `live` |

## Limitations

- Windows and Edge only.
- One Edge browser per profile; the CDP port must be free.
- Refs are top-frame only; OOPIF/worker control needs `frames` + raw CDP.
- OS file pickers, print dialogs and native save-as are outside CDP.
- `state` covers cookies + localStorage for the current origin, not IndexedDB.
- Raw CDP ports are unauthenticated: any local process that reaches them controls the
  browser. Never expose or forward 9334/9449.
