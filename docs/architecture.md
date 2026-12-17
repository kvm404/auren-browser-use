# Architecture

auren-browser-use lets Auren and the team's agents drive the user's real, logged-in Chromium browsers. Two
pieces: an MV3 extension that does the page work, and one Rust binary, `abu`, that connects it to local
clients.

```
 browser profile (Brave "Work")                 abu host  (one per profile, started by the browser)
 ┌────────────────────────────────┐ native msg  ┌────────────────────────────────────────────┐
 │ extension service worker       │◄───────────►│ identity probe → names its socket          │
 │  tabs/ownership · debugger     │   (stdio)   │ $XDG_RUNTIME_DIR/abu/brave.work.sock (0600)│
 │  snapshot/diff · input · events│             │ relays requests, fans out events           │
 │  (CDP via chrome.debugger)     │             └───────────────▲────────────────────────────┘
 └────────────────────────────────┘                             │ NDJSON over Unix socket
                                       ┌────────────────────────┼────────────────────┐
                                    abu CLI              abu mcp (stdio)      Python client (Auren)
```

## Components

### Extension (`extension/`, TypeScript, MV3, esbuild)

One service worker. No UI, no content scripts.

- **host link**: `chrome.runtime.connectNative("dev.auren.abu")` at startup; reconnects with backoff (1 s →
  60 s) when the host goes away. An attached debugger pins the service worker; for idle time the host sends a
  heartbeat every 20 s and a 30 s `chrome.alarms` alarm reconnects if the worker was stopped anyway.
- **identity**: answers the host's probe by writing the nonce to `chrome.storage.local` (see Identity) and
  reports its version and, if granted, `chrome.identity.getProfileUserInfo` email.
- **tabs**: lists every tab in every window (normal, app, popup) with window type. Keeps the ownership record
  (below) and each tab's ref counter in `chrome.storage.session`, so they survive service-worker restarts and
  die with the browser.
- **queue**: one action at a time per tab. A request holds its tab's queue from its checks to its observation,
  so two clients can't interleave a focus, a click and a type on one tab.
- **debugger**: attaches on demand (any page work), turns on focus emulation so a background tab acts
  focused, arms dialog and file-chooser interception, and detaches on `turn.end` or after `idle_detach`
  seconds without page work (heartbeats and `status` don't count), so the "started debugging" bar doesn't
  linger.
- **page model**: snapshots from CDP `Accessibility.getFullAXTree`, refs, diffs, click aiming and read-back
  checks. Results are small; the page itself never leaves the browser unless a client asks for it.
- **events**: `chrome.webNavigation`, `chrome.downloads`, `chrome.tabs.onCreated/onRemoved`, and CDP dialog and
  file-chooser events while attached.
- **policy**: the site lists from the host. Until the host has sent them, every page action is refused.

### `abu` (Rust, one binary, no async runtime)

Plain threads and blocking I/O: the work is a handful of sockets and one stdio pipe, and it builds fast on a
2-core laptop.

| Command | Role |
|---|---|
| `abu host` | Native messaging host. Chrome starts the manifest's `path` with the caller origin as the only argument, so a first argument of `chrome-extension://…` also means host mode. |
| `abu <cli command>` | One request (or an event stream) against a chosen connection; JSON or text output. |
| `abu mcp` | MCP server on stdio for agents; a thin layer over the same client, with a narrower method set (Safety). |
| `abu` | The TUI: setup, then live status/doctor. |

Modules (each with a small interface):

- `proto`: native-messaging framing (u32 native-endian length + JSON) and NDJSON lines.
- `identity`: browser kinds (install paths, default data folders, Linux and macOS), profiles from `Local
  State`, the nonce scan, socket names. Shared by `host` (who am I) and the TUI (what's installed).
- `host`: reads stdin frames, owns the socket and its lock, maps client request ids to extension ids, fans
  out events with bounded per-client queues.
- `client`: discovery (reads the `*.json` sidecars) and a blocking request/response + event connection.
  Used by the CLI, MCP and TUI.
- `cli`, `mcp`, `tui`: front ends over `client`.
- `setup`: writes native messaging manifests and unpacks the embedded extension.
- `config`: `$XDG_CONFIG_HOME/abu/config.toml` (site lists, upload folders, idle detach time).

### Python client (`python/abu_client.py`)

One stdlib-only module: discovery, `Connection.call(method, **params)`, an event iterator, and thin helpers
for the common calls. Auren imports it directly; no subprocess per command. It never retries a request that
may have acted (see Outcomes).

## Identity

The host finds out exactly which browser and profile it serves, once, at startup:

1. **Browser**: its parent process is the browser's main process. `/proc/<ppid>/exe` names the browser by its
   install path (Helium's binary is called `chrome`, so the path, not the name); its cmdline's
   `--user-data-dir`, or else that browser's default data folder, is the user-data-dir. (macOS: `proc_pidpath`
   and `KERN_PROCARGS2`.)
2. **Profile**: the host sends a random 128-bit nonce; the extension writes it to `chrome.storage.local`; the
   host searches `<user-data-dir>/*/Local Extension Settings/<extension id>/` (either of the two IDs, below)
   for it. Exactly one folder must
   hold it (experiment E1: found within 3 ms). A LevelDB log record can split a value across a 32 KiB block
   boundary, so a miss is retried with a fresh nonce, three times. Still no match, or more than one, is an
   error the status screen shows, never a guess.
   The host's socket and lock are keyed by browser and profile, so **one profile serves one extension copy**: with
   the unpacked extension and the store's both enabled in the same profile, whichever host takes the lock serves
   it, and the other copy's host exits after its first messages, so that copy reconnects forever. `abu doctor` and
   `abu setup` flag it (a "twin") and ask for one of them to be turned off or removed.
3. **Names**: `Local State` → `profile.info_cache[<folder>]` gives the profile's name and account email
   (`user_name`); the extension's `getProfileUserInfo` email, if granted, wins.

The result names the socket: `$XDG_RUNTIME_DIR/abu/<browser>.<profile>.sock` (slugged:
`brave.profile-2.sock`). A non-default `--user-data-dir` adds `@<16 hex digits of a hash of its canonical
path>` after the browser key, so a throwaway Chromium never shadows the user's. Next to it, `<key>.json` holds
the full identity (exact folder names and paths), pid, instance id and start time, so discovery is a directory
read; `hello` returns the same identity, and clients that care compare the full tuple, not the key.

**One host per identity.** The host takes an exclusive `flock` on `<key>.lock` before binding. When a service
worker restarts, the new host can start while the old one is still exiting: it waits up to 3 s for the lock,
then gives up with an error. The socket and sidecar are written under the lock (sidecar via rename), and a host
removes them on exit only if they are still its own (same inode, same instance id).

## Tabs and ownership

- Every tab in every window type is visible to `tabs.list`.
- The record is `tabId → {session, how: "opened" | "claimed", opened_by, group, asked, landed}` (`asked` and
  `landed`: the URL `tabs.open` was given and the other page it ended on, normalised, so a redirected page is found
  again, only while the tab still shows it). `opened_by` is the session that created the tab and never changes.
- Rules: a session can act only in tabs it holds. `tabs.claim` on a tab another session holds fails
  (`held_by_other`); claiming a tab you already hold is a no-op and keeps `how`. `tabs.close` closes only tabs
  the session holds as `opened`. `tabs.release` drops the hold; a released opened tab is the user's from then
  on and is never closed by abu.
- `abu mcp` without `-s` names its session after the agent (MCP `initialize` clientInfo) plus a random
  suffix, so two agents never share tabs. Its hello sets `release_on_close`: when the session's last such
  connection has been closed for 5 s (time for a client to reconnect), the host sends the extension
  `session.end` (host-only), which detaches the session's tabs and releases every hold. CLI and Python
  sessions never set it, so `cli` and `auren` keep their tabs across connections. A connection the host
  shut for being too slow doesn't count as leaving (the agent reconnects on its next call). `session.end`
  waits for the session's requests still running, then detaches and releases each tab in one queue step.
  Limit: if the host itself dies inside the grace, nobody sends `session.end`; those holds stay until the
  browser restarts (the tabs remain open and usable).
- A tab opened by a page in a held tab within 5 s of the session's input to that tab (a `target=_blank`
  link, `window.open`) is held as `claimed` by the same session, and a `tab.opened` event says so: the
  session can work in it, but a page made it (maybe the user's own), not `tabs.open`, so it is never closed
  (decision 0010). Without that input it stays the user's (decision 0012).
- Tab groups: every tab a session opens or claims goes into a Chrome tab group in its window, titled by the
  `group` argument or by default the session name without its suffix (`--no-group` / `group: false` opts out).
  A tab in a group of the user's own (one abu neither made nor joined) is never moved out of it, whether claimed,
  reused or opened by a page there; the ids of the groups abu used are kept after a session ends.
  `chrome.storage.session` keeps `"session\ntitle\nwindowId" → groupId` (one flat key, so no title can collide
  with an object's built-in keys). Without a recorded group, or if it is gone (the user ungrouped or closed it),
  the tab joins a group already in the window with exactly that title (an earlier run's, another agent's, the
  user's), so a new run of an agent doesn't make a second "claude-code" group; only if there's none is a new one
  made. Tabs never move across windows, so one title can have a group per window. A new group gets a random colour
  from Chrome's nine, preferring one no other group in the window uses. Group creation is serialised so parallel
  opens share one group. Grouping retries while Chrome refuses edits (a tab being dragged) for about a second, then
  gives up with `group: null`; it never fails the open or claim, and windows other than normal ones aren't grouped.
  abu never ungroups and never closes a group: when a session ends, its tabs stay open in their groups (only the
  session's record is dropped). Adopted tabs (below) join the opener's group.
- `tabs.open` reuses before it opens: a tab already showing the URL that the session holds is returned, and one
  another session holds is skipped (`new_tab: true` always opens). A tab nobody holds is the user's, and is claimed
  only with `claim: true`: the CLI and MCP send it (an agent asked for a page wants the one already open), while a
  plain socket client like Auren never takes over a tab by naming a URL. Tabs a session released or the user took
  back from it are kept in a `returned` record (`tab → sessions`, cleared by an explicit claim or the tab closing)
  and never claimed again by `open`. Pinned tabs aren't grouped. Each
  candidate is re-checked inside its tab queue, so a lost race falls through to the next one or a new tab, and is
  reloaded or activated in that same step, never after it was let go of.
- New tabs open in the background (`active: false`) in the last-focused normal window: no window is raised,
  no focus moves. If there is no normal window (only app windows), a normal window is created with
  `focused: false`; window managers may still focus it, and the result says `focus_may_move: true`. Real
  input, screenshots and the AX tree work in background tabs and app windows (experiment E2).

## Page model: snapshot, refs, diff

- `page.snapshot` returns a compact text tree built from `Accessibility.getFullAXTree`: role, accessible name,
  value and state, one line per node, with a ref on every interactive element (`[ref=e12]`). A small extra pass
  adds clickable elements the AX tree misses (`cursor: pointer`, `onclick`). `interactive: true` gives only the
  interactive elements and the headings above them. Names and values are JSON-quoted, so page text can't break
  a line or forge one.
- **Refs are stable** (see research/prior-art.md): a ref is minted per `(frame, loaderId, backendNodeId)` from
  a per-tab counter that is persisted and never reused, even across service-worker restarts. A new `loaderId`
  (navigation) drops that document's refs. Every action re-reads its element's role and name first; if they
  changed since the ref was issued, it's `stale_ref`. A ref whose node is gone is `stale_ref` too. There is no
  role-and-name fallback: Auren's confirmations rely on "the same element".
- **Frames**: same-process frames are read by `frameId` and their nodes appear under the iframe's line.
  Cross-site frames (OOPIFs) are shown as `iframe "<origin>" [cross-site, not read]` in Phase 1 (decision 0008).
- **Diff**: the extension keeps a baseline per `(session, tab)`: the last snapshot that session saw, with its
  options and a revision number. Every page-changing call returns an observation: a line diff against that
  baseline, or a full snapshot when there's no baseline, the options differ or the document changed. Durable
  refs keep unchanged lines identical, so diffs stay small.
- **Settling** (before an observation): wait up to 150 ms for a navigation to start; if one did, wait for its
  load up to 10 s; then wait for 150 ms without DOM mutations, at most 2 s. Fetch/XHR requests started since
  the action began (Network is enabled only meanwhile) are waited for, 1.5 s at most, then quiet again. A dialog
  opening ends the wait, and so does a page the site lists block: the quiet check isn't run in it. The result says
  `settled: true | false`.
- **Read-back checks**: `type` re-reads the field and compares (it never echoes a password field's value);
  `click` reports whether the press reached the element: a hit test at the point before pressing, then a
  watch on the trusted events there, kept in an isolated world (`Page.createIsolatedWorld`) where page code
  can't touch it. Delivery is reported separately from whatever the page did with it (the diff shows that).

## Guarded actions

Auren confirms risky actions with the user and must act on exactly what was confirmed. Every input method
takes an optional `expect`, checked inside the tab's queue right before the input is sent:

- `url`: the tab's URL is still this;
- `title`: the tab's title is still this (compared exactly like the URL; the page's own title is watched too);
- `name`: the target's accessible name is still this;
- `field` + `value`: that field still holds exactly this text;
- `same_form`: the target and `field` belong together (Auren's `same_box`): the same form, or with no form the
  same composer box (the largest box around the field with no other text field), and that form or box holds
  exactly one text field, which is `field` itself. A form with two text fields can't say which one its button
  sends, so it is refused. Non-text inputs (checkboxes, files, buttons), disabled or `inert` fields and fields
  that aren't drawn (`display: none`, `hidden`, `visibility: hidden`) don't count, nor does a text field outside
  that box, like a search box elsewhere on the page. A field hidden by being moved off screen or made
  transparent still counts.

Any mismatch fails with `expect_failed` and nothing is sent. `page.inspect` reads the same facts without
acting (Auren's `label_of`, `field_of`, `value_of`).

The guards are read twice: in the extension when the request reaches the front of the tab's queue, then in the
page, where a listener on `window` (capture phase) checks them again at every trusted mouse or key event of
the input, before any later page handler sees it, and stops the event if one no longer holds. So no page code
runs between the last check and the event it guards: a page that rewrites the text on a timer or in a
`change` handler can't slip in between. `input.type` with `submit` arms the same listener for its Enter,
holding the field to the text it read back. What remains:

- A page listener on `window` in the capture phase, registered before abu's, runs first. What it changes at
  once, abu's check sees and stops the event; but it has had the event itself, and can keep it from abu.
- A key combination is several events (modifiers first). Each is checked; a handler on one that changes the
  field stops the keys after it, but the ones already sent are sent.
- A key-up isn't judged (a send has cleared the box by then); it is stopped only when its key-down was. What
  the page does after a key-down that passed (a form's submit, an async handler) isn't guarded.
- A navigation in the milliseconds between the last check and the first event: see HANDOFF.md, Known limits.

## Input

Real input through `chrome.debugger`: `Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`,
`Input.insertText`. The click point is the centre of the element's visible part (`DOM.getContentQuads`, in
top-level viewport coordinates), checked with `DOM.getNodeForLocation` to land on the element or inside it.
Off-screen elements are scrolled into view first; still covered is `not_hit`. Key presses can be bound to a
field (`ref`): the press goes only if focus is in it. Typing uses `Input.insertText`, which sends no key
events, so a newline in the text is never an Enter key (a page may still react to the input itself).

What Chromium needed (found while building M3):
- **Background tabs render at about one frame a second**, so wheel scrolls and input acknowledgements lag by
  a second or more. Every acting call holds a tiny screencast (16×16) for its duration, which keeps the tab
  rendering at full speed without bringing it to the front (scrolls land in ~50 ms).
- `DOM.getNodeForLocation` takes document coordinates (viewport point plus scroll offset).
- `Page.getFrameTree` leaves out cross-site frames, and a frame's AX tree doesn't include its child frames:
  each same-process frame is read on its own and placed under its `<iframe>` (`DOM.getFrameOwner`).
- The AX tree shows a password's value as bullets (its length): password fields are found in the DOM and
  shown as `[password]`.
- While a JavaScript dialog is open, CDP calls that run page script never return: page work stops waiting when
  a dialog opens, and `dialog.answer` runs outside the tab's queue so it can unblock a stuck action.

### Cursor

So a person watching can follow an agent, `cursor.ts` draws a cursor in the top frame of the page it acts on:
a cobalt arrow (#4D62CC, from the Auren mascot) that moves to each input point, a ring per press (a diamond for
the right button, one ring per click of a double click), a grab and a release for a drag, and chevrons for a scroll.
It carries no name: the arrow alone says an agent is at work, and the popup says which. The
arrow's shape and motion are adapted from Open Browser Use (MIT): springs along the best of a few curved paths,
turned along the path and narrowed by speed, a short straight "scoot" for small moves, a brief wiggle on arrival,
and a scale-and-blur in and out (it fades after 15 s idle). Its tip is the input point, and each action's effect
plays when the tip gets there. The frame loop (requestAnimationFrame, with a timer for a tab that isn't drawing)
stops once everything has settled. It is
fire-and-forget: drawing goes straight to `chrome.debugger` with its own short timeout (never `cdp()`, whose
timeout resets the attachment), is never awaited by the action, and drops every failure. It lives in its own
isolated world, in a closed shadow root inside an `inert`, `aria-hidden`, `pointer-events: none` popover (the
top layer, above modal dialogs and fullscreen), animated with transforms only. So it is out of the AX
snapshot and out of `DOM.getNodeForLocation` hit tests; the settle observer skips mutations of it; and
`page.screenshot` hides it (inside its shadow root, so nothing the page observes changes) while it captures.
A new document gets a new one, starting where the last one was. `cursor = false` in config.toml (passed in
`policy.set`) means it is never injected.

## Events

Each event has a per-host sequence number `seq`. A client that reconnects can't know what it missed: it
re-reads (`tabs.list`, `page.snapshot`). Page events go to connections of the session holding the tab;
download events to every connection. See protocol.md.

## Outcomes

A request that acts may have acted even when it fails: a click can land, then the observation time out.
Errors from acting methods carry `applied: "no" | "yes" | "unknown"`. Clients never retry automatically when
it isn't `"no"`.

## Safety

**Trust boundary.** Any process running as the user can reach the socket; that's the boundary. abu protects
against web pages and against agents being talked into things by page text, not against malware already
running as the user. Concretely:

- The socket folder is `$XDG_RUNTIME_DIR/abu` (created 0700; refused if it is a symlink or not owned by the
  user), each socket 0600, and the host checks the peer's uid (`SO_PEERCRED`) on accept. No TCP listener
  anywhere; MCP is stdio only. The extension has no `externally_connectable` and no content scripts, so pages
  and other extensions can't message it.
- **Site lists** in `config.toml`. A pattern is a host (`example.com` matches it and its subdomains); `block`
  always wins; a non-empty `allow` means only those. Only `http`, `https` and `about:blank` pages can be
  acted on. Enforced in one place, the extension, with the browser's own URL parser (so `%62ank.com`,
  `bank。com` or `bank.com\@evil.com` mean what Chrome thinks they mean): for URLs it is asked to open, and
  before every page action against the tab's URL and the URL of the frame acted in (the target's frame, or for a key press the focused
frame). An about:blank or about:srcdoc document is judged by the origin it inherited (a popup a blocked page
  fills is that blocked site), read from Chrome's storage key for the frame; only an opaque origin passes as
  about:blank. Snapshots replace a blocked frame's contents with `iframe "<origin>" [blocked]`, and a read
  (snapshot, observation, inspect) during which a frame it read got another document is thrown away (`timeout`). A page that navigates itself to a blocked site
  (a redirect, a link) can't be acted on there. This is not network containment: nothing stops a page loading
  what it loads.
- **Untrusted text.** Page-derived strings (text, names, titles, URLs, dialog messages) are untrusted; results
  carrying them say `untrusted: true`, and error messages never contain them (page details go in the error's
  `data`, marked untrusted). The MCP server wraps tool output in `<untrusted source="web page">`, defusing any
  look-alike tags in the text first (as Auren does). The Python client leaves wrapping to Auren.
- **No secrets back.** A password field's value is never returned (snapshots show `[password]`, `type`
  returns only the check).
- **Uploads** only from folders in `config.toml` `upload_dirs` (default `~/Downloads`; the setup screen and
  `abu setup uploads` switch between off, Downloads and full access), after resolving symlinks. The host
  rereads the file on each upload, so a change applies without restarting the browser. Where the browser has no file
  access the host reads the file and hands its bytes to the extension, which has no path to open; where it has,
  the browser reads the checked path itself (no size limit).
- **Narrow agent surface.** `page.eval`, raw calls and `strategy: "script"` exist for trusted code (Auren's
  own checks); `abu mcp` doesn't offer them, nor cookies or storage. It does offer coordinate clicks, hovers,
  wheels and drops (unless config.toml says `mcp_coordinates = false`), only in frames the site lists allow,
  each reporting what the point hit; and `force` on a ref click, a script click past a cover that keeps the
  site lists and guards and says what covered the element (decision 0011).
- **Other extensions' frames.** Chrome drops an extension's debugger from a page while a frame of another
  extension loads in it, and refuses to attach while one is there. abu re-attaches (for about 3 s) and
  sends reads again; a command that acts on the page is never sent again (the page may be another document
  by then, unchecked), the action fails instead. A recovery stops when abu lets go of the tab (`turn.end`,
  idle, timeout). A frame that stays is `extension_frame`.
  abu never removes another extension's frame.
- **User wins.** If the user cancels the debugger (the bar's Cancel), the tab refuses page work with
  `user_cancelled` until the session's next `turn.end` (unless that one says `keep_cancel`, for a client whose
  end-of-turn reset might otherwise wipe a Cancel that arrived a moment before it). If DevTools or another
  extension holds the tab, it's `debugger_busy`; abu never fights for it.
- Never closes a tab it didn't open; never kills a browser.

## Limits

Per host: 16 client connections, 32 requests in flight per connection, requests whose envelope to the extension (after the host adds `session` and its own
id) fits Chrome's 1 MiB limit, else `too_large`, responses up to 64 MiB. A client whose event queue passes 256
events is disconnected. Snapshot extraction stops at 100,000 AX nodes per frame and says `truncated: true`.
Screenshots are of the viewport, at most 4,096 px on the long side.

## File uploads

`DOM.setFileInputFiles` with local paths is refused ("Not allowed") unless the user turns on **Allow access to
file URLs** for the extension (docs/research/chromium-platform.md §4), and a Web Store install has no such switch:
the browser shows it only for unpacked extensions and ones with file-matching permissions, which the store won't
approve just for that. So the host reads the file (it was named by the client, inside `upload_dirs`) and the
extension builds it in the page from pieces (docs/protocol.md, "Uploads"): `host.rs` opens the files first and
registers them (`uploads.rs`), the extension asks for pieces over its own native connection (`link.ts`) and
`upload.ts` assembles them in the page. With the switch on the extension keeps using the browser's own reading
(no size limit, trusted events). Measured through the real extension and host, 1 to 32 MiB takes 0.4 to 3.3 s,
which is why the cap is 32 MiB. Setup no longer asks for the switch.

## Setup

`abu` (TUI) or `abu setup <browser>`:
1. detects installed Chromium browsers and their profiles;
2. writes the native messaging manifest into each chosen browser's `NativeMessagingHosts` folder, pointing at
   this binary, with both extension IDs in `allowed_origins` (the pinned unpacked one and the Web Store's);
3. unpacks the extension (embedded in the binary) to `$XDG_DATA_HOME/abu/extension/` and walks the user
   through Load unpacked (Developer mode) in that browser; the manifest's `key` pins the extension ID;
4. shows live status: connected profiles, and for each browser what's missing and how to fix it.

## macOS

Kept in the design, not built in Phase 1: manifest folders under `~/Library/Application Support/<browser>/`,
socket folder `$TMPDIR/abu-<uid>`, parent process via `proc_pidpath`/`sysctl(KERN_PROCARGS2)`.
