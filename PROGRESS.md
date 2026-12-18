# Progress

Phase 1 of auren-browser-use (`abu`): the browser layer for Auren, replacing Open Browser Use.

## Milestones

| | Milestone | State |
|---|---|---|
| M0 | Research, architecture, protocol (Codex xhigh on the design) | done |
| M1 | `abu host`, socket broker, identity | done: 11 unit + 12 integration tests pass; Codex findings handled |
| M2 | Extension: connection, identity, tabs incl. app windows, debugger, events | done: Codex findings (with M3) fixed, 22 e2e pass |
| M3 | Actions, snapshot and diff, read-back checks | done: 16/16 Codex findings fixed (3 with a stated residual limit), race regression tests added |
| M4 | CLI and MCP | done: 9/9 Codex findings fixed; 37 unit + 12 CLI/MCP + 12 host tests pass |
| M5 | TUI setup and status | done: `abu setup`, `abu doctor`, TUI; 12/12 Codex findings fixed; 47 unit + 24 integration tests pass |
| M6 | Python client, docs/auren-migration.md | client built (used by the e2e suite); migration doc written |
| M7 | End-to-end tests in throwaway Chromium, final Codex security review | done: 34 e2e tests pass (two profiles at once, socket modes and no TCP listener, debugger attach/turn.end/idle detach, background open, CLI and MCP against a real browser); final Codex xhigh review: 7 findings fixed; medium re-check: 2 gaps fixed |

## Decisions

See docs/decisions/. Summary:
- 0001 profile identity by a nonce in extension storage (E1 proved it).
- 0002 ownership kept by the extension, no tab groups (they fail in app windows, E2).
  (2026-12-11: tab groups are now used to show agents' tabs; they never decide ownership. See 0002, amended.)
- 0003 one socket per host, named by identity, flock per identity; no central daemon.
- 0004 AX-tree snapshots, durable refs, no fuzzy fallback.
- 0005 plain threads, hand-rolled MCP.
- 0006 pinned extension ID, unpacked, embedded in the binary.
- 0007 public repo (owner's instruction overrides the brief), MIT.
- 0008 cross-site iframes listed, not read, in Phase 1.
- 0009 trust boundary is the user's uid.
- 0010 tabs a page opens are held as claimed, never closed.

## Open questions (for the owner)

- Uploads are off until `upload_dirs` names a folder (Codex M0 #6). Is `~/Downloads` an acceptable default for Auren?
- Chrome-branded builds ignore `--load-extension`; the user installs the unpacked extension once per profile by hand.

## Codex review log

### M0 design review (xhigh), 28 findings

Fixed in the design (architecture.md, protocol.md, ADRs):
- #1 confirmation checks: `expect` guards on every input method + `page.inspect` (Auren's label_of/field_of/value_of/same_box).
- #2 refs across worker restarts: per-tab ref counter persisted in `storage.session`; role/name re-checked at action time; research note contradicting ADR 0004 corrected.
- #3 concurrent input: per-tab action queue held from checks to observation.
- #4 ambiguous timeouts: `applied: no|yes|unknown` on acting errors; clients never auto-retry unless `no`.
- #5 escape hatches: `page.eval`, coordinate and script clicks are for trusted code; not offered over MCP; `input.press` can be bound to a field.
- #6 uploads: only from `upload_dirs` (default none).
- #7 site policy: frame URL checked too, http/https/about:blank only, fail closed until policy arrives; documented as not network containment.
- #8 untrusted text: names JSON-quoted in snapshots, error messages carry no page text (page details in `error.data`), MCP defuses look-alike tags.
- #9 ownership conflicts: `held_by_other`, idempotent claims, `opened_by` provenance.
- #10 `turn.end` is a barrier: drains the session's queues, detaches every tab attached in the turn, heartbeats don't reset idle.
- #11 secrets: password values never returned.
- #12 trust boundary documented (ADR 0009); socket dir ownership/symlink checks.
- #13 LevelDB block split: retry with a fresh nonce, 3 times; still fail closed.
- #14 identity naming: 16-hex digest for non-default data dirs; full identity in sidecar and `hello`.
- #15 socket replacement: flock per identity, inode + instance checks on cleanup (ADR 0003 updated).
- #16 diffs: baseline per (session, tab) with options and revisions; every acting call returns an observation.
- #17 settling rules defined; `seq` on events; SPA navigations (`same_document`).
- #20 click watcher in an isolated world; delivery reported apart from outcome.
- #21 typing/press contracts (append semantics, field-bound presses, honest newline wording).
- #22 dialog and chooser ids; interception armed on attach; late answers are `stale_ref`.
- #23 downloads attributed through `input.click {expect_download}`, ambiguity reported.
- #24 no normal window → unfocused new window, `focus_may_move`; page-opened tabs held by the session.
- #25 user cancel → `user_cancelled` until `turn.end`; DevTools/other extension → `debugger_busy`.
- #26 limits: connections, in-flight requests, 1 MiB requests, event queues, AX node cap, screenshot size.
- #27 screenshot labels drawn on the image in the extension, not in the page.

Deferred or skipped:
- #18, #19 OOPIFs: deferred to Phase 2 (ADR 0008): listed as cross-site iframes, not read.
- #4 operation ids with duplicate suppression: skipped; the `applied` outcome plus "never auto-retry" covers Auren, which retries nothing that acted.
- #28 drop the TUI: skipped, it's a Phase 1 must-have. MCP stays hand-rolled but pinned to one protocol revision with tests.

### M5 review (high), 12 findings (1 P1)
All fixed and verified by me (cargo test: 47 + 12 + 12 pass, no warnings):
- Setup writes only into folders that are ours alone: no symlinks, our uid, not group- or world-writable.
- Unique temp files for atomic writes.
- Unreadable or malformed manifests aren't replaced without `--force`.
- Ok requires every manifest field; no `"abu"` fallback when the binary path is unknown.
- Flatpak and Snap installs are reported as unsupported.
- Running browsers with custom data folders are scanned and registered.
- 3 s socket timeouts on setup probes.
- Config errors are shown as errors.
- TUI replace confirmation is bound to the entry and re-checked.
- Fixes come before profiles, and the detail pane scrolls (PgUp/PgDn, since j/k pick the browser).
- Reload advice when the unpacked extension changed.
Not testable without root: the another-uid branch of the folder check.

### Final security review (xhigh), 7 findings (4 P1)
All confirmed against the code, all fixed and verified by me (cargo test 49 + 12 + 12; e2e 33 pass, twice). Extension:
1. about:blank popups inheriting a blocked origin pass the site lists.
2. Ref-bound key presses skip the focused-frame check.
3. A snapshot can return a document that navigated to a blocked site mid-extraction.
Rust/Python:
4. Clients don't check the socket folder's owner or the peer uid (/tmp fallback without XDG_RUNTIME_DIR).
5. Upload paths race a replace via a folder another uid can write.
6. Setup doesn't check existing parent folders.
7. Python event queue unbounded.
Notes on the fixes:
- #1: CDP's frame tree reports `securityOrigin: "://"` for about: documents. The inherited origin comes from `Storage.getStorageKeyForFrame`. Opaque falls back to the parent or to about:blank; unknown fails closed. `dialog.answer` on an about:blank tab uses the main frame's storage key, because `Page.getFrameTree` hangs while a dialog is open.
- #2: `type` had the same shape and gets the focused-frame check before each send too.
- #3: frame loaderIds are re-read after extraction; a change discards the read (retry once, then `timeout`, applied "no"). Observations after actions return `kind: none, settled: false`. The test is probabilistic: 24/24 runs pass; it leaked on the first snapshot without the fix.
- Found while verifying (mine): page-opened tabs used `tabs.onCreated`'s `openerTabId`. It was missing for popups and noopener links, and for a link clicked in a background tab it named the *active* tab, which could hand a tab to the wrong session. Holds now come from `webNavigation.onCreatedNavigationTarget.sourceTabId` only. Regression test: `test_page_opened_tabs_are_held`, which fails without the fix.
- Limits left: dialog.answer checks only the main frame (a dialog from a blocked same-process subframe can be answered); opaque-origin detection matches Chrome's error text (fails closed if it changes).
Medium re-check of the fixes: #1, #3, #4, #5, #7 and the openerTabId change judged sound. Two gaps, both fixed by me with tests that fail without the fix:
- #2: a page could move the focus between a modifier and its key (Control's keydown focusing a blocked frame). `pressKey` now checks the focused frame before every keydown. Test: `test_focus_moved_mid_combination_is_refused`.
- #6: setup checked canonicalized parents, so an unsafe folder before a symlink went unseen. `secure_path` now walks the path as written; a symlinked folder counts only if the link is ours or root's and its target passes. The final file may not be a link.
Clean, per the review: network ingress, MCP containment, password handling, ownership and debugger races, extension ID.

## Findings while building

- The harness re-read XDG_RUNTIME_DIR after an earlier Browser had overwritten it, so a headed browser started after another test couldn't reach Wayland; it now keeps the real value from import time.
- Plain `abu snapshot` prints page text with no untrusted marker; `--json` carries `untrusted: true` and MCP wraps it. Intended: the CLI's reader is a person.

- Chromium rewrites its process title: `/proc/<pid>/cmdline` is one space-joined string, so `--user-data-dir` is
  parsed from either form, shortened at spaces until it names a real folder (`identity::user_data_dir_flag`).
- With `--load-extension`, "Allow access to file URLs" reads as on; a Load-unpacked install starts with it off.

## Known gaps after M3 (from the implementer, checked)

- Refs surviving a real service-worker restart isn't tested (the harness can't restart the worker without reloading the extension).
- The clickable pass finds `cursor: pointer` and `onclick` only; `addEventListener` handlers without a pointer cursor are missed.
- No modal scoping in snapshots.
- Isolated-world handles are never pruned (small). Fixed in the M3 review round.

### M2+M3 review (high), 16 findings (11 P1)
All fixed and verified by me (tsc, build, 22 e2e pass in throwaway Chromium). Items: guards checked at dispatch; typing bound to the field; clickable refs keyed on the displayed name; password read-back classification at read time; ownership changes through the tab queue; turn.end registering work on receipt; frame-policy on the actual focused/hit frame; policy gate right before dispatch (incl. dialog.answer); replies bound to their port; transactional attach; attachment journal for restarts; dialog/chooser state cleared on detach; CDP deadlines; key/mouse release in finally; fixed error messages; handle/bitmap release and bounded refs map.
Residual limits, accepted:
- #1: a navigation in the milliseconds between the last check and the first input event lands in a new document with no watch; CDP can't close that. Key presses and scrolls without a ref have no element to watch and are checked just before sending.
- #11: the restart journal is not end-to-end tested (the harness can't restart the worker).
- #16: CDP can't fetch part of the AX tree or DOM snapshot, so both are fetched whole; the walk is capped at max_chars and 5000 nodes, and each tab at 5000 refs.
Found along the way and fixed: CDP drops `null` inside call arguments (an unset guard read as undefined); Enter in a form fires Chrome's own click on the submit button, which the watch was stopping.
New behaviour: a DevTools command over 30 s detaches and fails with `timeout`.

### M4 review (high), 9 findings
Sent to the M4 implementer: escape every page `<`; keep outcomes next to observations; deliver dialog/chooser events over MCP; `applied: unknown` on partial writes; wrap every browser result; strict JSON-RPC (no batches); liveness by connecting + peer pid; keep error data; `expect` over MCP. All fixed and verified (cargo test: 37 + 12 + 12 pass).
- #7: skipped the 300 ms connect deadline; a local Unix connect doesn't block unless the accept backlog is full, and std has no connect timeout.
- Behaviour changes: `"id": null` now gets -32600 instead of being dropped; a `null` tool argument counts as absent.

## Bench round (ABU vs OBU report, 2026-12-09)

The owner's agent compared abu with Open Browser Use (browser-use-bench REPORT.md). Each claim checked first:
code read, then reproduced in throwaway Chromium (QuillBot's copy loaded only there).
- #1 another extension's frame: confirmed, the cause is Chrome's rule that an extension may not debug a page
  holding another extension's frame. It drops the attachment while such a frame loads, and refuses to attach
  while one is there. abu now re-attaches for about 3 s, sends a command again only if it can't have reached
  the page, and settles by the tab's load state when the attachment changed under it. A frame that stays is
  `extension_frame`. QuillBot repro: navigate 4/4 failed before, 10/10 passed after.
- #2 snapshot of a loading page was empty: waits up to 10 s for the navigation to commit and the document to
  be parsed, re-checks the policy on what committed, else `loading: true`.
- #3 background screenshot hang: not reproduced in Chromium (headed, 99 ms). Screenshots keep the tab drawing
  (element.live), fail after 10 s with a hint, and MCP offers `activate`. Not re-tested in Helium.
- #4 node cap: 5,000 → 100,000; `page.snapshot` takes `find` (matching lines with their row or list item)
  and `ref` (one element's subtree). Named containers get refs in full snapshots.
- #5 closed shadow roots: the guard listened on window only, where closed roots are invisible; each closed
  root on the way to the target now has its own listener. Date, time and colour inputs are one line each
  (Chrome's parts inside gave the doubled names); `input.type` sets their value. Colour inputs are listed.
- #6 animated pages: the settle wait ignores an element's attribute changes after its second one (2.2 s → ~0.3 s).
- #7 new: `page.wait`, `input.drag` (HTML drag via Input.setInterceptDrags, or pointer moves), coordinate
  clicks and drops over MCP behind `mcp_coordinates = true`.
- #8 `debugger.detached` only for the user's Cancel; `tabs` shows `active`; screenshot labels go beside
  their box. Helium's occasional `unsupported_page` not reproduced; attach errors now carry Chrome's words.
- Found along the way: a DevTools `timeout` was reported as `cdp_error` (the catch re-wrapped it). When
  Chrome refuses a command over another extension's frame it may keep the attachment: abu now detaches it
  for sure, and an attach that says "already attached" (only ever abu's own) detaches and tries once more.
  Without that, the leftover attachment kept the debugging bar up and gave `debugger_busy` (2 of 3 suite runs).
Tests: e2e `test_bench.py` (9; 7 fail on the old extension, the closed-tab event test and the MCP listing
don't depend on it), with a fixture extension that puts frames in pages. 43 e2e (3 full runs in a row) and
73 Rust tests pass; the QuillBot repro passes 6/6 on the final build.

### Bench round review (Codex xhigh), 9 findings (3 P1)
All confirmed by me and fixed; tests fail without the fix where a page can show it.
- #1 P1 a command that acts was sent again after a re-attach, without the policy and guard checks of the
  page it now lands on: acting commands are never re-sent, only reads.
- #2 P1 drag dropped without checking again after the page's dragstart: guards, both documents and the
  target are checked right before the drop, every point the pointer passes must be in an allowed frame, and
  a failed check cancels at the start. Test: the page hides the target on dragstart.
- #3 P1 an event into a closed shadow root passed the window guard and reached the page's capture handlers
  before the root's own listener stopped it: the window listener asks the closed root (held by abu) where the
  pointer or focus is. Test: a pointerdown capture handler on the host.
- #4 recovery could re-attach after turn.end: abu letting go stops it (an epoch per tab).
- #5 a snapshot could hand out more refs than a tab keeps (5,000): it's truncated there.
- #6 value fields said ok after the page's handler changed the value: read back, `differs`.
- #7 the `input` event for value fields and selects wasn't composed: now it crosses shadow roots.
- #8 value fields read as null in inspect and expect.value: they're read.
- #9 `wait` with `gone` took a search that stopped early as proof: not any more.

### Second live report (abu-bug-report.md, Helium and Brave, 2026-12-09)
Checked each claim; fixed what was abu's.
- #1 Bitwarden's autofill frame stays while a field has focus, so Chrome refuses the debugger until it goes.
  That's Chrome's rule, but `navigate` (reload, url, back, forward) now falls back to the tabs API when the
  attach is refused before anything was sent, so the tab is recoverable without closing it. The error says
  what usually causes it. Naming the extension isn't possible: webNavigation doesn't list other extensions'
  frames (tried).
- #2 `downloads` returned the whole browser history with signed URLs: only downloads that started while a
  session held a tab are listed (newest 20) or sent as events; URLs lose query, fragment and data: payload.
- #3 a download Brave holds (warning or save dialog) looked like a hang: running downloads report `danger`,
  `paused` and a note.
- #4 blob downloads work in Chromium (test): in the live browsers it was most likely the browser's "download
  multiple files" permission after the earlier download from the same site. Not abu's to see.
- #5 `open` returned before the page loaded: it waits for the load (10 s, else `loading: true`).
- #6 labels: work in Chromium; now counted (`labeled`), with a note when there's no whole-page snapshot to
  draw from, and placed where they cover no other element (beside the box used to sit on the next button).
- #7 cut text keeps its length (`(N characters)`), so growth past the cut shows in a diff.
- #8 documented already (known limits). #9: the page's stray `message` event isn't abu's (none in a clean
  Chromium); disabled-button clicks and big observations are by design.
- Also: the round before, the browsers ran an old extension copy for hours unnoticed. build.mjs now stamps
  the build into the manifest's `version_name`, and `abu doctor` flags a profile running another build.
Tests: 5 new e2e tests (all 5 fail on the previous extension), 1 new Rust test.

### Setup screen, agents and uploads (2026-12-09)
Asked for: upload settings with full access, agent (MCP) setup and a cleaner setup in the TUI, showing only
what this machine has, and every step doable by an agent as well as by hand.
- Uploads default to `~/Downloads` (owner's answer). The setup screen and `abu setup uploads off|downloads|full`
  write `upload_dirs` in place, keeping comments and other keys. The host rereads it on each upload.
- Agents: Claude Code (through its CLI), Codex, Antigravity CLI (`agy`, Gemini CLI's successor), OpenCode and
  Grok (xAI's CLI, the same TOML as Codex), listed only when installed. Enter or `abu setup agent <name>` adds abu; x or `--remove` takes it out. A settings
  file abu can't parse (JSON with comments) is never rewritten: the screen shows the entry to add by hand.
- Browsers are listed only when installed (or already set up). One "next step" model drives Enter, `abu setup
  <browser>` and `abu doctor --json`: register, load, turn on, reload, file access.
- Browsers ignore chrome:// addresses given on the command line (tested: a New Tab opens instead). So abu
  opens a local guide page (`~/.local/share/abu/setup.html`) in the right profile and copies the address to
  paste. Checked with a fake browser on PATH: the profile flag, the URL and the clipboard.
- serde_json `preserve_order` (to keep agents' settings in order) grew `Value`; `CallError.data` is boxed so
  results stay small.
- Mistake during testing: one shell command lost its sandbox variables and ran `abu setup chromium` against the
  real home. It wrote the Chromium host entry (deleted again) and opened the owner's Chromium on a New Tab.
  Later headed tests opened several visible windows. Since then the open path is tested with a fake browser,
  and the guide page only headless.
Tests: 77 Rust (new: config setter, agents add and remove, TUI screens at 80x24 and 60x20, worst-case data,
guide page escaping); 47 headless e2e pass (the 2 headed ones not run).

### Hardening for Auren's integration (2026-12-10)
Asked for after Auren's first integration with abu (branch `hardening`, one commit per item): six changes, each
tested, and each test run against the code before the fix.
- **same_form.** The shared form or composer box must hold exactly one text field: two inputs in one `<form>`
  are refused with a message saying so (before, they passed). Disabled, undrawn (`display: none`, `hidden`,
  `visibility: hidden`) and non-text inputs don't count, nor does a text field outside the box. While testing the
  shapes (one input and a button; a rich textbox in a form; two inputs in one form; a textbox in a div with no
  form; a search box elsewhere on every page) another bug showed: a contenteditable in a `<form>` with the usual
  extras (a hidden input, a disabled one, a file input) was refused against its own Send button, because its
  button took the form and the textbox took the largest box around it. Both now take the form. `page.inspect`'s
  `form` is absent for a form with several text fields.
- **Enter after `input.type`: real.** `input.type` with `submit` read the field back, fired `change`, and pressed
  Enter without looking again; a `change` handler turning `:smile:` into an emoji sent the emoji with `check: "ok"`
  (the new test failed on the old code that way). Enter now goes through a second armed guard holding the field to
  the text read back, checked when armed and in the page at the key itself; a rewritten field gives
  `expect_failed`, `applied: "unknown"`. `input.press` with a `ref` was already atomic (the guard runs in the page
  at the key event; a test with a handler on the modifier's keydown passed before and after). Without a `ref`
  but with `expect.field` it was not (only the early check, with frame reads before the key); it now arms the
  field too. Left in the open, written up in architecture.md: a page listener on `window` registered before abu's,
  keys of a combination already sent, key-up, and what the page does after a guarded key-down.
- **Page-opened tabs** are held as `claimed` (decision 0010) instead of `opened`: usable, released with
  `tabs.release`, `tabs.close` says `not_opened`. `held.how` keeps its two values; no new field.
- **`turn.end {keep_cancel: true}`** detaches as usual and keeps the user's Cancel. The host forwards params, and
  the CLI's `end-turn` and MCP's `end_turn` have none, so only the extension and the docs changed. A headless
  browser can't press Cancel, so the state is tested in `extension/test/turn-end.test.mjs` (`npm test`, the real
  `debugger.ts` against a stand-in chrome API); the e2e test checks the wire. Not exercised: the real bar.
- **`expect.title`**, exact like `url` (same code, same message style, `data.actual`), checked early and after
  arming, and watched in the page afterwards: it holds the title the page had when armed rather than the expected
  string, since a page without a `<title>` shows its address as the tab's title but has `document.title == ""`.
- **Python client:** `Connection.closed`, read-only, the flag `_closed` was. Docstring notes on `expect` and
  `keep_cancel`. Noticed, not changed: `Connection.close()` doesn't close the socket (the reader thread's
  `makefile` keeps it open), so `closed` doesn't turn true after a local `close()`, and the connection still works.
- Behaviour changes for clients: a form with two text fields no longer passes `same_form` (and has no
  `inspect.form`); page-opened tabs say `claimed`; `input.type` with `submit` can now fail with `expect_failed`
  after typing; an `input.press` with `expect.field` and no `ref` is now also guarded in the page at the key
  event, not only before it.
Tests: 81 Rust (55 unit, 12 cli, 14 host; the host test now relays `turn.end {keep_cancel}` and one MCP assertion covers `expect.title`), 1 new Node test (`npm test`), 54 e2e (6 new: same_form shapes, Enter after a rewrite, a user's page-opened tab, `expect.title`, `keep_cancel` on the wire, the client's `closed`): 52 headless pass, the 2 headed ones pass with a display (throwaway profiles). Each new test fails on the old code or with its fix reverted.

### Review of the hardening branch (2026-12-10)
Seven problems found in review, all real, each with a test that failed before its fix:
- `same_form` passed when the one field showing wasn't the guarded one (drafts swapped, or the guarded one
  disabled by its fieldset). The guarded field must now be that field, early and in the page.
- Fields under `[inert]` no longer count (an emoji picker's search box made a composer look ambiguous).
- A stopped key-down's key-up still reached the page, so a send-on-release composer would send. Key arms now stop
  it; a key-up is never judged or counted.
- `arm()` left its listeners in the page when something threw after installing them; the title re-read had no
  `actual`; `off` didn't clear its timer.
- `turn.end {keep_cancel}` forgot the tabs of the turn, so a kept Cancel on a released tab was never cleared.
- `input.type` with `submit` now says `error.data.enter: "not_pressed"` when the Enter never reached the page.
- Python `Connection.close()` didn't hang up. It does now: `closed` is true and calls raise `NotConnected`.
  The host releases tabs on a disconnect only for `release_on_close` sessions, which the client doesn't ask for.
- Also corrected in architecture.md: what an older `window` listener changes at once is seen on that event.
Tests: 81 Rust, 4 Node, 56 e2e (54 headless pass, the 2 headed ones pass with a display).

Known limits (recorded, not fixed):
- An older extension still loaded in a browser silently ignores new `expect` keys (`title`); `abu doctor` flags
  the build mismatch, a request doesn't.
- The focus or an iframe can move between the check and the press.
- `url` and `title` aren't held in the page for modifier presses without a `ref`, or inside child frames.
- `same_form` doesn't see controls tied by `form="..."` that sit outside the form, or editors in shadow DOM.
- An accessible name that comes from a child image's `alt` can change without the fingerprint changing.
- `input.type` doesn't hold `expect.value` on the field it is typing into.
- Another session's `turn.end` can clear a Cancel on a tab it had in its turn.
- When the host drops mid-request, the Python client raises `NotConnected`, with no `applied` to go by.

### `tabs.close` on a page that asks "Leave site?" (2026-12-11)
Found by Auren's live check: `tabs.close` hung until a person or `dialog.answer` answered the dialog (90 s, until
the client's timeout, with Auren's browser lock held), though protocol.md promises `dialog_open`.
- Cause: `close()` awaited `chrome.tabs.remove`, which doesn't settle while a beforeunload dialog is open, so the
  2 s poll that reports `dialog_open` was never reached. It starts the removal now and lets the poll decide. The
  hold is untouched until the tab is really gone (`tabs.onRemoved` lets go of it); a "Stay" answer leaves it held.
  It was the only `chrome.tabs.remove` in the extension.
- A second `tabs.close` while the dialog is open is refused at once with `dialog_open` (`applied: "no"`): a second
  `remove()` makes Chrome leave without asking, and before the fix the second call queued behind the hung first
  one. The guard is on a known beforeunload dialog only: a tab with an alert or confirm up still closes, as before.
- Known limits: a page whose close takes over 2 s with no dialog (a busy `beforeunload`) is reported as
  `dialog_open` too, and `tab.closed` follows; with the debugger detached (after `turn.end`, or the idle detach, even for a dialog
  that was already up) abu doesn't know the dialog: the first close says `dialog_open` without a `dialog.opened` event, so abu can't answer it, a
  `page.snapshot` on the tab hung for the 15 s it was given, and a second close still closes the tab.
Test: `test_close_of_a_page_asking_to_confirm_leaving` (on the old extension `tabs.close` is still blocked when the test's 20 s are up).
55 headless e2e pass.

### A page that moves right after abu attaches (2026-12-11, found in Auren)
- Seen in real use: after a pause, an approved message was typed into Discord but not sent (`not_focused`).
  Re-attaching shows Chrome's "started debugging" bar, which resizes the page, so the click that focuses the
  composer missed. Its stopped pointer events were counted with stray keys, and Enter was refused.
- Pointer misses (`missed`) and stray keys or text (`stray`) are counted apart now. A click of which
  nothing reached the element (not even a pointerdown) is aimed again and sent once, guards re-checked.
- Headless Chromium has no such bar: `composer-shift.html` moves the page the same way.
- Not covered: a bar appearing between a click's press and release still reports `delivered: true` (as before).
- Two narrow races from review, left as they are: a hover panel holding an iframe that appears under the second aim
  could take the press (a first press has the same race); and a handler that moved the typed text elsewhere while
  the composer already held exactly that text would still get Enter in the composer (it sends what was asked).

### Known limits, not being fixed (2026-12-11, second review)
- A click at a point, or the read of a page's HTTP status, can still race a navigation into a blocked document
  within milliseconds.
- A page that cancels a submit, sends by script, clears a required field and calls `checkValidity()` can still be
  reported with `invalid`.

### Chat apps (2026-12-11, found in Auren on WhatsApp Web)
- A `tabindex=0` wrapper around the chat list was shown as one `focusable`: no row had a ref, and a click on a chat
  name pressed the middle of the list. A tab stop with no role of its own that holds rows or something clickable
  is no longer a control (`chatlist.html` has the structure).
- Known limits: such a wrapper has no ref any more, so `input.press` can't name it (click inside it, then press
  without `ref`); one with a `cursor: pointer` or `onclick` of its own is still one `clickable`; rows with only an
  `addEventListener` handler and a default cursor get no ref. A row whose own text changes on `mousedown` (an
  unread count clearing) stops the rest of the click: `stale_ref` or `expect_failed` with `applied: "unknown"`,
  though the page may have acted on the press.
- A plain list or an article inside a tab stop doesn't count as rows: that tab stop stays a `focusable` (a key-handling
  panel of text), found in review. Known limits: once such a panel has the focus the browser names it from its content,
  without a list's bullets, so a ref to it goes stale (`input.press` with that ref fails; it is how main behaves, not
  caused by this branch); and a `focusable` inside another bare tab stop that wraps an article or list keeps no ref
  of its own.
- `input.click`, `input.type` and `input.press` take `observe: false` (no settle wait, no snapshot), for a caller
  that reads for itself. Not offered by the CLI or MCP tools.
- Known limits of `observe: false`: the result can come before the page reacted (a navigation not started, a
  dialog opened by a timer not in the result), and abu stops keeping a background tab drawing at once, so
  updates a page makes from animation frames can show up to about a second late; a form that submits itself again
  about 100 ms after the action is missed by `invalid`, which is read right away.

### Block-list gaps (2026-12-15)
- A ref click, and the press that focuses a field for `input.type`, judge the frame under the pointer again right
  before the button goes down, as a point click already did: the press's own move can bring a blocked frame up under
  it (`trap-ref.html`: the frame appears on a move 30 ms after the first, so only the press's move finds it).
- `settle` looks at the main frame before every quiet check and runs nothing in a page the site lists block (a
  redirect, or a click that navigates, can land on one). `settled` is `false` then. `tabs.list` and the replies'
  `url` and `title` still show a blocked page's address and title, by design (the lists govern what is read and
  acted on).
- Known limits from the review (not changed): the frame's verdict (frame tree) and the action after it are two
  calls, so a navigation that commits in the milliseconds between them is judged by the old document. That was so
  for point clicks; ref clicks and `settle`'s quiet check (it returns a boolean, reads nothing) share it. And a
  hit test that finds no node at the press point (the viewport changed after aiming) now stops `input.type` with
  `not_hit` instead of going on to its focus fallback; it needs the viewport to change, and no text is typed.
- Known limit, same kind, not changed: `input.drag` presses at its start point after the move there without a
  second look at the frame (every later point of the path is checked).

### Versions (2026-12-15)
- The build-hash comparison would have flagged every store install as "older" after each abu release, since the store
  updates on its own schedule. Each side now has an API number and a minimum it works with (docs/protocol.md,
  "Versions"); unpacked installs keep the exact-build rule, store installs only have to fit the API. Both minimums
  are 0: nothing new is flagged until a change in the messages breaks a combination.
- `abu doctor` and the setup screen compare the extension with the abu you run them with, and the popup with the abu
  that is running. After updating abu the old one keeps running until the browser starts it again: the remedy says
  to restart the browser.
- Messages for a store install (no Reload button; "update it in chrome://extensions") are written but cannot be seen
  live until the extension is in the store.

### The store's extension ID (2026-12-15, abu 0.1.1)
- The first draft upload to the Web Store got the listing its own ID, `bmmgmgfkcpleokihmkckkpmfkipageam`; the
  package for the store has no `key`. abu now accepts both IDs: the host entry lists both origins (an entry with
  only the pinned one counts as outdated and `abu setup` rewrites it), profiles are found under either ID, and a
  profile with the store's extension is its own state ("loaded from the store"), not "loaded from another folder".
  The unpacked install keeps the pinned ID.
- The release workflow builds the store zip without `key`; the binary still embeds the build with it.
- Not testable here: a real store-installed extension (headless Chromium can only load the unpacked one). The two
  IDs are covered by unit and integration tests with the extension's files placed under each ID, not by a browser
  that installed it from the store.
- A store submission waits for the 0.1.1 release: a reviewer following docs/store-listing.md runs `abu setup`.
- One profile serves one extension copy (the host's socket and lock are keyed by browser and profile). With the
  unpacked extension and the store's both on in one profile, one of them connects and the other reconnects forever,
  and its popup can flash Ready. abu detects it (`ProfileState.twin`, both IDs enabled) and says so in doctor, in
  `abu setup`, in `doctor --json` (`twin`, step `remove_one_copy`) and in the TUI; the remedy is to turn off or
  remove the unpacked copy. When both are on and the store copy is the live one, the file-access guidance may still
  name the unpacked copy: the twin problem asks for one to go first, so nothing more is built around it.

### Known gaps (2026-12-15)
- The TUI's profile row shows "Older build" / "abu older" without the remedy text that `abu doctor` and `abu setup`
  print.

### Store installs (0.1.2)
Found switching a real profile to the store copy: no "Allow access to file URLs" switch (a store install gets it only
with `activeTab` or a file host permission), so no uploads; a removed unpacked copy leaves an empty entry in the
browser's preferences, which counted as installed (a false twin); and setup still said Load unpacked. The last two
are fixed, the store first now. The switch was checked on a packed (not unpacked) install in headless Chromium 159:
absent without `activeTab`, present and working with it.

The store rejected a 0.1.2 build for `activeTab` ("Use of Permissions": requested, not used), so the permission is
gone, and so is any other permission whose only purpose would be the switch (an optional or required `file:///*`
host permission counts the same way; checked in Chromium's source). Setup and doctor stop asking for a switch that
a store install doesn't have. The rejected 0.1.2 was never released: its fixes ship in 0.1.3 together with uploads
without the switch.

### Uploads without the switch (0.1.3, API 2)
The host opens the file and the extension asks for its contents in 256 KiB pieces over its own native connection,
then builds the `File`s in the page (docs/protocol.md, "Uploads"), so a store install uploads with no switch and no
permission the store would refuse. Decisions: the host checks the folder, then opens the file and checks what it
opened (its real path through /proc/self/fd, its device and inode, that it is a regular file), so a swap of the
path or of a folder link is caught; a stage is dropped when the extension answers, the client leaves, or 60 s pass (8 at once); the size
cap is 16 files and 32 MiB, because the pieces are measured at 8 to 10 MB/s through the real extension (1 MiB in
0.4 s, 32 MiB in 3.3 s, hashes equal); the events the page sees are script-made (`isTrusted` false); with the switch on the
extension still uses the browser's own way, whose events are trusted. Checked: unit and host tests, the e2e suite, a packed
install without file access in headless Chromium (3 MB, empty and text files, hashes equal), and the version
pairings: old abu with the new extension says "update abu"; the new abu with the old store extension behaves as
before. A Codex review of this change led to: the folder check before the open, the real-path check, a limit of 256
paths per request, a re-check of the chooser and the input right before the files go in, the idle deadline enforced
on lookup, the plan made only by the host (a client's `upload` is dropped, and the extension needs host API 2), and
ctime in the change check. Left open: 8 stages at once can turn away a small path-mode upload; a JavaScript dialog
can delay clearing the bytes held in the page; a read in flight when the client leaves can still land the last
piece; the automatic fallback (switch off, `via` omitted) is checked by hand only. Not done: files in out-of-process frames beyond the one the page's input is in, directory pickers.

## Next step

Phase 1 complete: see HANDOFF.md. Phase 2 (moving Auren to abu) waits on the owner.
