# Protocol

Version 1. Two hops: client ↔ `abu host` over a Unix socket, and `abu host` ↔ extension over native
messaging. Both carry the same JSON objects; the host relays them, adds the caller's session and rewrites ids.

## Transport

**Socket** (`$XDG_RUNTIME_DIR/abu/<key>.sock`, mode 0600, same uid only): newline-delimited JSON, one UTF-8
object per line. A request line may be at most 1 MiB (a longer one gets `too_large` and the connection is
closed), and it must still fit Chrome's 1 MiB limit once the host has wrapped it for the extension (else
`too_large`, connection kept). `hello` must come within 10 s of connecting. Responses and events up to 64 MiB (screenshots). Up to 32 requests in
flight per connection; responses come back in any order, matched by `id`. Events arrive on the same
connection between responses.

**Native messaging** (host stdio): each message is a u32 length (native byte order) followed by that many
bytes of JSON. Chrome caps messages from the host at 1 MiB.

**Discovery**: every live host has `<key>.sock` and `<key>.json` in the socket folder. The JSON is the
`identity` object below plus `pid`, `instance` (random per host process) and `started` (Unix seconds). A
sidecar whose pid is dead is stale and ignored.

## Messages

```json
{"id": 7, "method": "page.snapshot", "params": {"tab": 412, "interactive": true}}
{"id": 7, "result": {"url": "https://…", "title": "…", "snapshot": "…", "revision": 3, "untrusted": true}}
{"id": 8, "error": {"code": "stale_ref", "message": "the element is no longer on the page: take a new snapshot", "applied": "no"}}
{"event": "page.loaded", "seq": 41, "params": {"tab": 412, "url": "https://…", "title": "…", "untrusted": true}}
```

`id` is a number or string chosen by the client, unique among its requests in flight. `untrusted: true`
marks results and events that carry page-derived text; front ends must keep such text away from
instructions. Error `message`s are abu's own words only; page-derived details, when useful, are in
`error.data` with `untrusted: true`.

Errors from methods that act (`tabs.open`, `tabs.close`, `page.navigate`, `input.*`, `files.set`,
`dialog.answer`) carry `applied`: `"no"` (nothing was pressed or typed; with a ref the pointer may already have been
moved onto the element, with whatever the page does on hover), `"yes"`, or `"unknown"` (e.g. the
click was sent and then the observation timed out). Never retry automatically unless it's `"no"`.

The first request on a connection must be `hello`. Anything else first gets `no_hello`.

## Errors

| code | meaning |
|---|---|
| `bad_request` | malformed JSON, missing or wrong params |
| `unknown_method` | no such method |
| `no_hello` | `hello` wasn't sent first |
| `too_large` | the request, as forwarded to the extension, is over 1 MiB |
| `busy` | too many requests in flight on this connection |
| `not_connected` | the extension went away (the socket closes right after) |
| `not_ready` | the extension hasn't got its policy yet (retry in a moment) |
| `no_tab` | the tab doesn't exist (closed) |
| `not_held` | the tab isn't held (opened or claimed) by this session |
| `held_by_other` | another session holds the tab |
| `not_opened` | `tabs.close` on a tab `tabs.open` didn't make for this session (claimed tabs, and tabs a page opened, are released, never closed) |
| `blocked_site` | the URL, the tab's page or the element's frame is blocked by the site lists |
| `unsupported_page` | the page can't be acted on (`chrome://`, the Web Store, `file:`, another extension) |
| `stale_ref` | the ref's element is gone, its role or name changed, or the ref is from another document |
| `not_hit` | a click's point lands on something else (covered; `error.data.covered_by` says what, when abu can name it) |
| `not_focused` | `input.press` with a `ref`: focus isn't in that field |
| `expect_failed` | a guard in `expect` didn't hold; `error.data` says which |
| `dialog_open` | a JavaScript dialog blocks the page: answer it with `dialog.answer`. `error.data` is `{dialog: {id, type, message, default}, answerable, untrusted: true}`; `answerable: false` when abu lost the debugger attachment that saw the dialog open (Chrome lets no other answer it): the user has to answer it in the browser. The `dialog_open` that `tabs.close` itself returns has no `error.data` |
| `upload_denied` | a path is outside `upload_dirs` or isn't a plain file; the files are too many or too big to send without the browser's file access (16 files, 32 MiB together); this abu or the extension is too old to send them (the message says which); or a file changed while it was being sent |
| `user_cancelled` | the user cancelled debugging in this tab; allowed again after `turn.end` (one without `keep_cancel`) |
| `debugger_busy` | DevTools or another extension is debugging the tab |
| `extension_frame` | another extension has a frame in the page, and Chrome doesn't let abu debug a page while it does (abu retries for ~3 s first; `error.data.detail` has Chrome's words). Password managers show one while a form field has focus; `page.navigate` still works |
| `timeout` | the action didn't finish in time |
| `cdp_error` | Chrome refused a DevTools command |
| `internal` | a bug |

## Methods

Every page and input method takes `tab` (a Chrome tab id) and needs the tab held by the session.

### Connection

**`hello`** `{session, client?}` → `{protocol: 1, abu, extension, identity, policy}`
- `session`: the name that holds tabs (e.g. `"auren"`). Several connections may share one.
- `identity`: `{key, browser, browser_name, user_data_dir, default_data_dir, profile_dir, profile_name, email}`.
  `email` is `""` when unknown.
- `policy`: `{allow: [...], block: [...], upload_dirs: [...], idle_detach, cursor}` as enforced.

**`status`** → `{identity, extension, api, min_host_api, install, file_access, attached: [tab], sessions: {name: [{tab, how}]}}`.
`file_access`: whether "Allow access to file URLs" is on (uploads that read from disk in the browser need it; since API 2
uploads don't, see "Uploads" below). `extension` is the extension's build;
`api`, `min_host_api` and `install` are the version facts of "Versions" below.

**`turn.end`** `{keep_cancel?: false}` → `{detached: [tab]}`. A barrier: waits for the session's queued and
running actions on its tabs to finish, then detaches the debugger from every tab the session attached in this turn (released tabs
included, unless another session holds the tab now: its attachment is that session's), resets focus
emulation and interception, and clears `user_cancelled`. Detaching goes through each tab's queue, so it never
cuts into another session's action. Requests sent after it start
the next turn. Also happens by itself after `idle_detach` seconds without page work (default 30). A tab with
an open JavaScript dialog stays attached through both (it's not in `detached`): only the attachment that saw a
dialog open can answer it. It's detached `idle_detach` seconds after the dialog closes.

`keep_cancel: true` does everything except clear `user_cancelled`: for a reset at the end of a turn that must
not wipe a Cancel the user pressed a moment before it, when the client hasn't yet handled the
`debugger.detached` event. The Cancel then stays until a `turn.end` without `keep_cancel`. A value that isn't
`true` or `false` is `bad_request`.

### Tabs

**`tabs.list`** → `{tabs: [{tab, window, window_type, active, url, title, held}], untrusted: true}`
- every tab in every window; `window_type` is `normal`, `app` or `popup`;
- `held`: `null`, or `{session, how: "opened" | "claimed"}`. `opened`: made by `tabs.open`. `claimed`: taken
  with `tabs.claim`, or opened by a page in a held tab right after the session's input to it (`tab.opened`).

**`tabs.open`** `{url, active?: false, group?, new_tab?: false, new_window?: false, claim?: false}` →
`{tab, url, title, group, new_window, focus_may_move, reused?, loading?, net_error?, untrusted: true}`.
First looks for a tab already showing the URL
(`#fragment` included, a trailing `/` on the path ignored; scheme and host case-insensitive): one this session holds
is returned as it is (`reused: "held"`). When `tabs.open` ended on another page than the URL it was given (a
redirect, say to `/login`), that URL finds the tab too, as long as it still shows the page it landed on. Tabs the
session doesn't hold are left alone unless `claim: true`: then one nobody holds is claimed (`reused: "claimed"`, as
`tabs.claim`), except one this session released or the user took back from it (an explicit `tabs.claim` still can).
One another session holds is always skipped. `abu open` and the MCP `open` tool send `claim: true`. Among several,
one the session holds wins, then the active tab, then the most recently used. A reused tab isn't
reloaded unless it shows Chrome's error page or Chrome discarded it; either way the call waits for its load like a
new tab. `active: true` selects it. `new_tab: true` skips the search.

If no tab is reused, abu holds the new tab as `opened`. By default it opens in the background of the last-focused
normal window. If there is none, abu creates a normal window and asks it to stay unfocused. With `new_window: true`
(`abu open --new-window`), abu creates a focused normal window even when others exist. The result's `new_window`
is true whenever this call created a window, including the fallback, and false otherwise. Older extensions omit
the field. `focus_may_move` is true for either kind of new window because a window manager may focus even the
fallback. Returns once the page has loaded, or after 10 s with `loading: true`. `net_error` (from
`webNavigation.onErrorOccurred`, e.g. `"net::ERR_CONNECTION_REFUSED"`, `"net::ERR_NAME_NOT_RESOLVED"`): the page
didn't load and the tab shows Chrome's error page; it is still held, and `page.navigate` can take it elsewhere.
No HTTP status here: opening doesn't attach the debugger (the next `page.navigate` reports one).
`group` (string): the title of the Chrome tab group the tab goes in (trimmed, at most 30 characters); without
it, the session name without its random suffix (`claude-code-3f9a1c07` → `claude-code`). A group with that title
already in the window is joined; otherwise one is made. The result's `group` is
`{title, color}`, or `null` when the tab couldn't be grouped (a non-normal window, or Chrome kept refusing
edits for about a second). Grouping never fails the request.

**`tabs.claim`** `{tab, group?}` → `{tab, url, title, group, untrusted: true}`. The user's tab (any window type, app
windows included) becomes the session's to work in. It stays the user's: never closed. It moves into the
session's tab group (`group` as in `tabs.open`), unless it is in a group of the user's own (one abu neither made
nor joined): there it stays, and the result's `group` is that one. In an app or popup window it can't be grouped
(`group: null`), and neither can a pinned tab (grouping would unpin it). `held_by_other` if another session holds it; if this session already does, it
stays where it is unless `group` names another group, which it then moves to.

**`tabs.release`** `{tab}` → `{}`. Drops the hold. A released opened tab is the user's from then on.

**`tabs.close`** `{tab}` → `{closed: true}`. Only tabs held as `opened`, the ones `tabs.open` made. Checks the
tab is really gone, for about 2 s. A page that asks "Leave site?" keeps it open: `dialog_open`, `applied:
"unknown"`, after those 2 s, with a `dialog.opened` event while abu is attached to the tab. The tab stays held:
`dialog.answer` leaves or stays. Closing again while that dialog is open is refused at once with `dialog_open`
(`applied: "no"`), because Chrome would leave without asking. Once the debugger is detached (after `turn.end`,
or the idle detach, which also comes for a dialog that was already up) abu doesn't know about the dialog: a first
close still says `dialog_open`, with no event, and a second one closes the tab. A page that takes longer than 2 s to close, with no dialog, gets the same error, and
`tab.closed` follows when it does go.

**`tabs.activate`** `{tab}` → `{}`. Selects it in its window. Doesn't raise or focus the window. Offered
over MCP as `activate`: a tab that doesn't draw (its window hidden) can be screenshotted then.

### Page

**`page.navigate`** `{tab, url, observe?: true}` or `{tab, action: "back" | "forward" | "reload", observe?: true}` →
`{url, title, http_status?, net_error?, observation, untrusted: true}`. `observe: false` still waits for the
load, then returns `observation: null`. `http_status`: the top document's HTTP
status (`404`, `500`, ...; read from its `PerformanceNavigationTiming.responseStatus` after the load, absent when
unknown, or when the load ended on a page the site lists block, which isn't read). `net_error`: the load failed (`Page.navigate`'s `errorText` or `webNavigation.onErrorOccurred`, e.g.
`"net::ERR_CONNECTION_REFUSED"`) and the tab shows Chrome's error page; navigating away from that page works.
While another extension's frame keeps the debugger out of the
page (`extension_frame`, nothing sent yet), it navigates through the tabs API instead and returns
`{url, title, observation: null, debugger: false, loading?, net_error?}` once the page has loaded (up to 30 s): a reload
or another page usually drops that frame.

**`page.snapshot`** `{tab, interactive?: false, max_chars?: 20000, find?, ref?}` →
`{url, title, snapshot, revision, refs, truncated, loading?, found?, more?, untrusted: true}`. `refs` maps each ref
shown to `{role, name}`. Waits up to 10 s for a page that is still loading (its navigation not committed, or
its document not parsed); `loading: true` if it still was. Becomes the session's baseline for diffs, except:
- A snapshot never hands out more refs than a tab keeps (5,000): past that it's `truncated`.
- `find`: only the lines holding this text (any case), each with the row, list item, article, tree item or
  option around it and the lines above it. Only the first 200 matches are shown; `found` counts them all, and
  `more: true` says some weren't shown (narrow `find`, or read a part with `ref`). Looks through the
  whole page, whatever `max_chars` says (that cuts what's returned). Text lines are only in full snapshots:
  with `interactive: true` only names of interactive elements can match (MCP defaults `interactive` to false
  when `find` or `ref` is given).
- `ref`: only that element and what's inside it.

Both give `revision: null` and leave the baseline as it was; their refs work like any other.

Snapshot text, one node per line, indented by depth; names and values are JSON strings:

```
- heading "Inbox" [level=1]
- textbox "Search mail" [ref=e3]: "invoices"
- textbox "Password" [ref=e4]: [password]
- button "Compose" [ref=e5]
- link "Next page" [ref=e9] → "/page/2"
- combobox "Size" [ref=e10]: "Small" [options: "Small", "Medium", "Large", "XL", "XXL", … 8 in all]
- checkbox "Remember me" [ref=e11] [checked]
- iframe "https://pay.example" [cross-site, not read]
- clickable "Open thread" [ref=e15]
- scrollable [ref=e16]
  - draggable "Card A" [ref=e17]
- list "Feed" [ref=e18] [scrollable]
- focusable "Key logger" [ref=e19]
- text: "Showing 1–50 of 1,204"
```

`clickable` is an element with no role that handles clicks (`cursor: pointer`, `onclick`); a contenteditable
with no role shows as `textbox`. Elements that aren't controls but can be scrolled, dragged or focused get a
ref too, in `interactive` snapshots as well: a scroll container (`overflow` auto or scroll, with more content
than fits; not the page's own scroller), a `draggable="true"` element, and an element in the tab order
(`tabindex` 0 or more, with no control inside it). One with no role of its own shows as `scrollable`,
`draggable` or `focusable` (the last two named by their text, like `clickable`; a scroll container only by
its accessible name, since its text keeps changing); one with a role keeps it and says `[scrollable]` or
`[draggable]` after its ref (`- button "Card" [ref=e3] [draggable]`). A tab stop with no role of its own that
holds rows (row, tree item, option, grid, tree) or something clickable is a wrapper for the
keyboard, not a `focusable`: what's inside gets refs of its own (a chat list's rows). Same-origin links show their path, others the full URL. Named containers
(region, group, dialog, table, grid, list, tree, form, article, tabpanel, landmarks, figure) get a ref too
where they are shown (not in `interactive` snapshots): to drop on, or to scope a snapshot to. Date, time and
colour inputs are one line each (`Date`, `DateTime`, `InputTime`, `ColorWell`) with their value.

**`page.inspect`** `{tab, ref}` → `{role, name, editable, search, value?, form?, untrusted: true}`.
`search`: a search box (Enter only searches). `value` is absent for password fields. `form`: an opaque id of the
element's form or composer box, equal for elements that belong together (the `same_form` rule); absent when
the element has none, including when its form holds more than one text field.

**`page.screenshot`** `{tab, labels?: false, format?: "png" | "jpeg", quality?}` →
`{data (base64), mime, width, height, scale?, revision?, labeled?, note?}`. The image is what the viewport shows,
at its size in CSS pixels, whatever the display scaling, zoom or pinch zoom, so a position on it is the `x`, `y`
that input methods take. It is at most 4096 px on its long side: a wider viewport is scaled down and `scale`
(image pixels per CSS pixel) says by how much. `labels` draws each ref of the session's
last whole-page snapshot on the image (in the extension, never in the page), where its label covers no other
element or label; `labeled` counts them, and `note` says when there's no such snapshot to draw from. The tab is kept drawing
while it's captured; one that doesn't draw within 10 s (a hidden or minimized window) is `timeout`.

**`page.wait`** `{tab, text?, gone?: false, seconds?: 10, observe?: true}` → `{met, observation, untrusted: true}`.
Waits until `text` shows in the page as a snapshot would show it (`gone`: until it doesn't), for at most
`seconds` (60 at most). `met` says whether it happened; the observation is what changed (`observe: false`:
`null`). `gone` is met only by a search that looked through the whole page. The page is read every 250 ms, less
often when a read takes longer than that, and no further look is started that, going by how long the last one
took, would end past `seconds`; so on a slow page the last look comes that much earlier. The limit isn't exact:
the observation is one more read, and a page that has slowed down since the last look takes what it takes.
Without `text` it only waits `seconds` (`met: true`), reading the page at the end; a dialog that opens meanwhile
ends it with `dialog_open`.

**`page.eval`** `{tab, expression}` → `{value, untrusted: true}`. Main world, `returnByValue`,
`awaitPromise`; an exception is `cdp_error` with details in `error.data`. For trusted code only; not offered
over MCP.

### Input

Every input method takes an optional `expect` (all parts optional, checked right before the input is sent):

```json
{"url": "https://…", "title": "Ann", "name": "Send", "field": "e3", "value": "see you at 6", "same_form": true}
```

- `url`: the tab's URL is exactly this.
- `title`: the tab's title is exactly this, compared the way `url` is (case and spaces count): the string
  `tabs.list` and the results' `title` show. A mismatch is `expect_failed` with `error.data` `{guard: "title",
  actual}` (`actual` is the page's title, untrusted). A page without a `<title>` shows its address as the title.
  The page's own title is watched as well: if it changes after the check and before the input (a chat app
  switching to another conversation), the input is stopped (`guard: "changed"`).
- `name`: the target's accessible name is exactly this (needs a `ref`).
- `field` + `value`: the field `field` (a ref in the target's frame) holds exactly this text (a rich textbox is
  compared with whitespace and quotes folded). `value` needs `field`.
- `same_form`: needs a `ref` and `field`. The target and the field share a form or composer box that holds
  exactly one text field, and `field` is that one. A form with two text fields is refused (`expect_failed`,
  `error.data.guard` `same_form`, a message saying so): its button doesn't tell which field it sends. A composer
  box is the largest box around the field with no other text field. Non-text inputs (checkbox, file, button,
  hidden type, ...), disabled or `inert` fields and fields that aren't drawn (`display: none`, `hidden`,
  `visibility: hidden`) don't count, nor does a text field outside the box (a search box elsewhere on the page).

A part that doesn't hold fails with `expect_failed`, nothing is sent, and `error.data.guard` names it. The
parts are checked again inside the page on every input event the target receives: a change after the check
stops the input (`guard: "changed"`, `applied: "unknown"`).

Every input method returns `{…, dialog?, observation, untrusted: true}`. `dialog` is `{id, type, message,
default}` when the action left a JavaScript dialog open (it opened one): answer it with `dialog.answer`. An
observation is
`{kind: "diff" | "full" | "none", base, revision, text, settled}`: `base` is the baseline revision the diff is
against (`null` for `full`). `diff` text is unified hunks (`@@ -a,n +b,m @@`, 2 lines of context); when the
diff would be longer than the snapshot, it's `full` instead. `none` means nothing changed, or the page
couldn't be observed (a dialog is open, or the page may not be read); `text` is empty then. The observation is
taken once the page settled: any navigation the action started has loaded, then the DOM was quiet for 150 ms;
if fetch/XHR requests the page started during the action are still out then, abu waits for them (1.5 s at most
in all) and for quiet again, so a click that loads something shows what it loaded. `settled: false`: the page
didn't get quiet in time (the observation is what it showed then), or the page is one the site lists block: nothing
of abu's runs in such a page, so a redirect or a click that lands on one gives `settled: false` and `kind: "none"`.

`input.click`, `input.type` and `input.press` take `observe?: true`; a value that isn't `true` or `false` is
`bad_request`. `observe: false` is for a caller that reads the page itself: the action is the same (guards,
delivery and read-back checks, `invalid`, `download`, errors), but abu doesn't wait for the page to settle or
snapshot it, and returns `observation: null`. The session's baseline stays what it was, so its next observation
includes what these actions changed. The result comes back before the page has reacted: a navigation may not
have started (`page.wait` for what should show), and `dialog` is there only for a dialog the input opened at
once (a later one comes as `dialog.opened`).

**`input.click`** `{tab, ref, button?: "left", count?: 1, modifiers?: [], force?: false, expect?, expect_download?: false, observe?: true}`
or `{tab, x, y, …}` → `{delivered, hit?, forced?, covered_by?, download?, invalid?, observation}`. `delivered`: the press
and release reached the element. With a ref, the pointer is put on the element first and the checks are made
with it there, so a tooltip or an icon a page shows on hover doesn't stop the press. If hovering changes the
element's name, nothing is pressed (`stale_ref`, `applied: "no"`): a new snapshot reads it as it is now. The same
goes for `input.type` and `input.drag`. A ref click's press none of which reached the element (it moved, as when the
browser's debugging bar appears) is aimed and sent once more, after the guards are checked again. `button`
`"right"` or `"middle"`; `count: 2` is a double-click.
`expect_download: true` waits up to 60 s for a download that starts during the click and returns
`{id, path, state, attribution}`. `chrome.downloads` doesn't say which tab started a download, so
`attribution` is `"likely"` only when exactly one started in that window and its referrer is the tab's
page, else `"unknown"` (with every candidate in `candidates`). `download` is `null` if none started within
60 s, so such a click can take ~75 s: clients' timeouts must allow for it.
`{tab, x, y}` (viewport CSS px, instead of `ref`) clicks a point: the frame there must be one the site lists allow
(`blocked_site`, `unsupported_page` otherwise, nothing sent), and `hit` reports what the point landed on,
`{role, name, ref?}` (the nearest element a snapshot would name; `ref` when the last snapshot gave it one) so a
caller can see a miss. Offered over MCP unless config.toml says `mcp_coordinates = false`.
With a ref or a point, the frame under the pointer is checked again with the pointer there, before each press: when
the move brought a frame up that isn't allowed, nothing is pressed (the same errors, `applied: "unknown"`: the page
saw the move). The press that puts the focus in a field for `input.type` is checked the same way.
`force: true` clicks the ref'd element by script (`element.click()`, no pointer) even when something covers it
or it isn't visible: the site lists, the ref's stale check and the guards still hold. The result has
`forced: true` and `covered_by` when abu could name what a real click would have hit. It needs a ref and a
plain left click (`bad_request` with `x`, `y`, another button, `count` or modifiers). `strategy: "script"` does
the same click without the report (trusted callers; not over MCP).
`invalid`: the click was on a form's submit button, the page didn't navigate, and the browser held the form
back because fields fail its checks (`required`, `pattern`, `type=email`, ...): it fired `invalid` at them and no
`submit`. A form the page sends itself (in its `submit` handler, or from a click it cancels) is not reported,
whatever its fields hold afterwards. `[{ref?, role, name, message}]` in form order, at most 10. `ref` when the last snapshot gave the field
one; `message` is the field's `validationMessage` (page text when the page sets its own). `input.press` with
Enter in an input and `input.type` with `submit: true` report the same.

**`input.type`** `{tab, ref, text, replace?: true, submit?: false, expect?, observe?: true}` →
`{check: "ok" | "lines" | "differs" | "unchecked", value?, invalid?, observation}`. Focuses the field with a real click
(if that click misses because the field moved, it focuses the field directly: only the keys decide whether
the text landed),
selects what it holds when `replace`, types with `Input.insertText`, then reads the field back: `ok` it holds
the text (with `replace: false` the caret is moved to the end first, and the field must equal what it held
plus the text); `lines` it holds it with line breaks joined; `differs` it
holds something else (`value` says what, except for passwords); `unchecked` it couldn't be read. `submit: true`
presses Enter once in that field, only if `check` is `ok` and the field still holds what was read back: the
read-back fires a `change` event, and the page's handlers (or a debounced one) may rewrite the text, say
`:smile:` into an emoji. The field is read again right before the Enter and in the page at the key itself;
if it holds something else, no Enter is sent and the request fails with `expect_failed` (`applied: "unknown"`:
the text went in).

When a `submit` fails and abu knows the Enter never reached the page (it was refused before the key, or its
key-down was stopped in the page), `error.data.enter` is `"not_pressed"`, whatever the error code. Without that
key, don't assume either way.

Date, time, month, week, colour and range inputs
take their value instead, in the field's own format (`2024-12-31`, `13:45`, `2024-12-31T13:45`, `2024-12`,
`2024-W52`, `#12ab34`, a number): it's set with the native setter and the page gets `input` and `change`,
then read back (`differs` with `value` if the page's handlers changed it); a value the field doesn't take is
`bad_request` (`applied: "no"`); `replace` and `submit` don't apply. `page.inspect` and `expect.value` read
these fields' values too.

**`input.press`** `{tab, keys, ref?, expect?, observe?: true}` → `{invalid?, observation}`. `keys` like `"Enter"`, `"Escape"`,
`"Control+A"`, `"Shift+Tab"`: one combination per call. With `ref`, the keys go only if focus is in that field
(`not_focused`). An `expect.field` and `expect.value` are checked right before the keys and again in the page
at the key event itself, with or without `ref`: a field that no longer holds the text stops the key
(`expect_failed`).

**`input.scroll`** `{tab, ref?, x?, y?, direction: "down" | "up" | "left" | "right", amount?: 0.9}` → `{moved, hit?, observation}`.
Mouse-wheel events over the page's centre (or over `ref`'s scrollable box, or at the point `x`, `y`, which
reports `hit` as for clicks), `amount` viewports (heights down or up, widths left or right).

**`input.select`** `{tab, ref, values: [..], expect?}` → `{selected: [..], observation}`. Values match an
option's value or its label; `selected` lists labels; no match is `bad_request` (`applied: "no"`) with
`data: {missing, options, more_options?, untrusted: true}`: `options` are the first 30 there are, each a label, or
`{label, value}` when the value differs. Snapshots show a select's first 5 options on its line.

**`input.hover`** `{tab, ref}` or `{tab, x, y}` → `{hit?, observation}`. A point is checked and reported as for
clicks.

**`input.drag`** `{tab, ref, to, expect?}` or `{tab, ref, to_x, to_y, expect?}` → `{delivered, html_drag,
dropped_on?, observation}` (`dropped_on`: what is at `to_x`, `to_y` after the drop, as `hit` for clicks). Presses on `ref`, moves to the drop target in steps and lets go there. An HTML drag the page
starts is caught (`Input.setInterceptDrags`) and dropped with its data (`html_drag: true`); a drag run on
pointer events gets the moves. Both must be on screen together (`not_hit`). `to_x`, `to_y` as for clicks.
Every point the pointer passes must be in a frame the site lists allow. Right before the drop, the guards,
both elements' documents and the target under the drop point are checked again; if one fails nothing is
dropped, the press is let go where it started, and the error says `applied: "unknown"` (the page saw a drag
start).

### Files, dialogs, downloads

**`files.set`** `{tab, ref, paths, via?}` or `{tab, chooser, paths, via?}` → `{files: [names], observation}`. Every
path must resolve inside `upload_dirs` and be a plain file. `chooser` is the id from a `filechooser.opened` event; a
chooser that was already answered or whose document is gone is `stale_ref`. `via` is `"bytes"` to make abu send the
files' contents even where the browser could read them itself (for tests; `"path"`, or leaving it out, lets the
extension decide). "Uploads" below says how the files get to the page.

**`dialog.answer`** `{tab, dialog, accept, text?}` → `{dialog?, observation}`. `dialog` is the id from the
action's result, a `dialog_open` error or `dialog.opened`; `text` is a prompt's answer. A late answer to a
dialog that's gone is `stale_ref`; one abu can no longer answer is `dialog_open` with `answerable: false`.
`dialog` in the result is the page's next dialog, if it opened one right away.

**`downloads.list`** `{since?: unix seconds}` → `{downloads: [{id, url, path, state, bytes, mime, ended, danger?,
paused?, note?}], untrusted: true}`: the newest 20 downloads that started while some session held a tab. The
user's other downloads are never reported, here or in events. URLs lose their query, fragment and `data:`
payload. A download still running gets `danger`/`paused` and a `note` when the browser holds it (a download
warning or a save dialog waiting for the user); `input.click`'s `download` gets the same.

## Events

| event | params |
|---|---|
| `page.navigated` | `{tab, url, same_document}`: the top frame committed (`same_document` for history API changes) |
| `page.loaded` | `{tab, url, title}`: the top frame finished loading |
| `tab.opened` | `{tab, opener, url}`: a page in a held tab opened this one within 5 s of the session's input to it; now held as `claimed`: usable, never closed ([decision 0010](decisions/0010-page-opened-tabs-are-claimed.md), [0012](decisions/0012-page-opened-tabs-need-recent-input.md)). A tab opened without that input stays the user's |
| `tab.closed` | `{tab}` |
| `tab.released` | `{tab, by: "user"}`: the user took the tab back from the extension's popup; the session no longer holds it. Sent before any reply that shows the tab unheld |
| `dialog.opened` | `{tab, dialog, type: "alert" \| "confirm" \| "prompt" \| "beforeunload", message, default}` |
| `filechooser.opened` | `{tab, chooser, multiple}`: answer with `files.set {chooser}` (only while attached) |
| `debugger.detached` | `{tab, reason: "canceled_by_user"}`: the user cancelled debugging (other detaches are re-made, or come with `tab.closed`) |
| `download.finished` | `{id, url, path, bytes, mime}` |
| `download.failed` | `{id, url, error}` |

Every event has `seq`, increasing per host. Page and tab events go to connections of the session holding
the tab; download events (only for downloads that started while a session held a tab) to every connection. All carry `untrusted: true` where they hold page text.

## Host ↔ extension

The host forwards requests as `{id, method, params, session}` with its own numeric ids, and the extension
answers `{id, result | error}` or sends `{event, params, session?}`. The host adds `seq`, strips `session` and
delivers the event to that session's connections; an event without `session` is delivered to everyone only
if it is a `download.*` event, and dropped otherwise. Methods only on this hop (a client sending one gets
`unknown_method`):

- `identity.probe {nonce}` → `{version, email, api}`: writes the nonce to `chrome.storage.local`.
- `policy.set {allow, block, upload_dirs, idle_detach, cursor, about}` → `{}`: sent after identity, before any client
  request is forwarded. `about` is `{abu, build, api, min_ext_api, browser, profile}`: the abu version, the
  extension build it ships, its API numbers ("Versions" below), and the browser and profile names. Only the popup
  reads it.
- `ping` → `{}`: the host's 20 s heartbeat, which keeps the service worker from going idle. Doesn't count as
  page work.

### Uploads

The browser reads a local file for `DOM.setFileInputFiles` only when the extension's "Allow access to file URLs" switch
is on, and a Web Store install has no such switch. So since API 2 the files can also travel through abu: the host
opens them, the extension asks for their contents in pieces and builds the `File`s in the page. The extension picks
the way: the browser's own, when `isAllowedFileSchemeAccess()` (no size limit, and the page gets the browser's own
trusted events), else this one, or this one whenever `files.set` says `via: "bytes"`.

1. The client's `files.set` reaches the host, which opens each file first (no symlink to follow, a plain file,
   inside `upload_dirs`, the profile's own checks), then checks that the open file is still the file at that path.
2. If the extension's probe answered `api` 2 or more, the forwarded request carries `upload: {files: [{name, size,
   type, modified}], limit, max_files, chunk, token?}` next to `paths`. `token` (16 hex characters) is there only
   when the files fit: at most 16 files and 32 MiB together. The host keeps them open for that token, at most 8
   uploads at once (`busy` beyond that).
3. In the page the extension checks that the target is an enabled `input[type=file]` (taking several files only if
   it says `multiple`, and not a folder picker), then asks `upload.read {token, file, offset}` for each file; the
   host answers `{data, eof}` with up to 256 KiB per piece, base64 (the extension's messages to the host may be
   64 MiB, the host's to the extension only 1 MiB). Before the input is touched the page, frame and loader are
   checked again; then `input.files` is set and `input` and `change` are dispatched.
4. The host drops the files when the extension answers, when the client leaves, or after 60 s without a read.
   A file whose size, modification time or status-change time differs at the end of the read fails the upload
   (`upload_denied`). The host also drops what it holds if the file it opened is not at the checked path any more
   (a folder above it swapped for a link), and takes at most 256 paths in one `files.set`.

Limits of this way: the events are made by a script (`isTrusted` is false), so a site that insists on trusted events
doesn't accept them; more than 16 files or 32 MiB need the browser's file access, and directory pickers can't be
uploaded either way.
A host that is too old to send `upload` makes the extension refuse with "this abu can't send a file's contents";
an extension that is too old ignores `upload` and fails as before ("uploads need Allow access to file URLs").

## Versions

The extension and abu are updated apart: a team's unpacked extension when its files are reloaded, one from the Web
Store on the store's schedule. So each says which versions it works with, and the other side compares:

- **API.** An integer for the messages between extension and host (this section and "Host ↔ extension"). It rises
  when they change. The extension has `API` and `MIN_HOST_API` (the oldest abu API it works with); abu has `API`
  and `MIN_EXTENSION_API` (the oldest extension API it works with). A missing number counts as 0. Today `API` is 2
  (2: uploads without the browser's file access) and both minimums are 0: an older partner still works, only
  without what API 2 added.
- **Build.** An unpacked extension (`install: "development"`, or an install type that isn't `normal` or `admin`)
  must also be the exact build this abu ships (its sources' hash, `version_name` in the manifest): it runs whatever
  files it was loaded from, so that is how a new abu knows it needs a reload. An extension installed from the
  store or by policy (`normal`, `admin`) updates itself and is not held to the build.
- **Verdicts.** `extension` needs updating when its API is below abu's minimum, or (unpacked) its build differs;
  `abu` needs updating when the extension's `min_host_api` is above abu's API. The popup, `abu doctor` and the
  setup screen say which side. The extension reports `api`, `min_host_api` and `install`
  (`chrome.management.getSelf().installType`, which needs no permission) in `status`.
