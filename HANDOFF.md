# Handoff: auren-browser-use, Phase 1

`abu` replaces Open Browser Use as Auren's browser layer. Agents get your real Chromium-family browsers
(Chromium, Chrome, Brave, Edge, Vivaldi, Helium), each profile addressed by its exact identity. They work in
tabs, normal windows and `--app` web-app windows alike, through a compact accessibility snapshot with stable
refs, real CDP input with read-back checks, and pushed events.

Repository: https://github.com/kvm404/auren-browser-use (public, MIT). Progress, decisions and every review
finding with its outcome: `PROGRESS.md`. The design: `docs/architecture.md`, `docs/protocol.md`,
`docs/decisions/`.

## What's built

Note, 2026-12-11: tab groups are now used (to show which tabs agents work in, never to decide ownership), so "no
tab groups" below is out of date. See ADR 0002, amended.

| Must-have | Where | How it's checked |
|---|---|---|
| Several browsers and profiles at once, exact identity | `src/identity.rs`, `src/host.rs`: one host and socket per profile, identity proved by a nonce the extension stores (ADR 0001); names and email from `Local State` | `tests/host.rs`; e2e `Profiles` (two profiles, one Chromium, two connections) and `Tabs` |
| Tabs in normal and app windows, ownership, never closing a user's tab | `extension/src/tabs.ts`: opened vs claimed kept in session storage, no tab groups (ADR 0002) | e2e `Tabs`, `AppWindow` (headed `--app` window claimed and driven), `test_page_opened_tabs_are_held` |
| Real input with read-back; navigate, tabs, scroll, downloads, uploads, dialogs, screenshots | `extension/src/input.ts`, `page.ts`, `element.ts` | e2e `Page` (17 tests), `Races` (6 tests) |
| Compact AX snapshot, stable refs, diff after each action | `extension/src/snapshot.ts`, `refs.ts`, `observe.ts` (ADR 0004) | e2e `test_snapshot_format_and_stable_refs`, `test_stale_refs` |
| Pushed events | `extension/src/events.ts`; `events` in CLI, MCP and the Python client | e2e `Tabs`, `Focus`, `Mcp` |
| Background mode, debugger detached after each turn | `extension/src/debugger.ts`: focus emulation, `turn.end` barrier, idle detach | e2e `Debugger` (turn.end and idle detach), `Focus` |
| Safety | Socket folder 0700, sockets 0600, peer uid checked; site lists in the extension; page text wrapped as untrusted; no network listener (ADR 0009) | e2e `Safety`, `Mcp` (a page trying to close the wrapper), `test_eval_and_policy`, `SameProcessFrames`, `BlockedDocuments` (a blocked page's about:blank popup; a frame turning blocked mid-read) |
| Keyboard-first TUI | `src/tui.rs`, `src/setup.rs`: `abu` (TUI), `abu setup`, `abu doctor` | 47 unit tests including renders at 80x24, 60x20 and 40x12 |
| Docs | `README.md`, `docs/architecture.md`, `docs/protocol.md`, `docs/decisions/0001-0009`, `docs/auren-migration.md` | |
| CLI, MCP, Python client | `src/cli.rs`, `src/mcp.rs`, `python/abu_client.py` | `tests/cli.rs` (12); e2e `Cli`, `Mcp`; the whole e2e suite runs on the Python client |

Codex reviewed every milestone, M0 and the final security review at xhigh and the rest at high. Every
finding is in `PROGRESS.md`, marked fixed, or skipped with the reason. The final security review found 4 P1 and
3 P2 problems; all are fixed with regression tests:
- clients checking who owns the socket folder and which uid answers on the socket;
- about:blank popups judged by the origin they inherit;
- the focused frame checked before every key, modifiers included;
- reads discarded across a navigation;
- secure upload and setup paths, with symlinked folders followed and checked;
- a bounded Python event queue.
While verifying, I also found and fixed tabs opened by a page being assigned by Chrome's unreliable
`openerTabId`.

### Verify it yourself

Needs Rust, Node (only for the extension build), Python 3 and Chromium. Nothing here touches your real
browsers: the e2e suite runs Chromium in throwaway folders with HOME and every XDG_* variable overridden.

```sh
git clone https://github.com/kvm404/auren-browser-use && cd auren-browser-use
(cd extension && npm install && npx tsc --noEmit -p . && node build.mjs)
cargo build -j2
cargo test -j2                                    # 49 unit + 12 CLI/MCP + 12 host tests
python3 -m unittest discover -s tests/e2e -v      # 34 tests, about 70 s; two tests open a window briefly
```

## Your steps

1. **Install the binary where it will stay.** `abu setup` registers the path of the binary you run it from.
   ```sh
   cargo install --path .         # ~/.cargo/bin/abu; make sure it's on PATH
   ```
2. **Set up.** Run `abu` for the setup screen: it lists your installed browsers, the agents on this machine
   and the upload setting, and Enter does each row's next step. Or let an agent run it from
   `abu doctor --json`; every step is a command:
   ```sh
   abu setup brave                # register, unpack, open a setup page in the profile that needs the extension
   abu setup agent claude         # or codex, agy, opencode, grok, all; --remove takes it out
   abu setup uploads downloads    # off | downloads (default) | full
   ```
   Flatpak and Snap builds can't start a native host and are reported as unsupported.
3. **Load the extension once in each profile** you want agents to use. Only you can: the setup page abu opens
   walks through it (`chrome://extensions` is on the clipboard; browsers don't open it from the command line):
   Developer mode, then **Load unpacked** on `~/.local/share/abu/extension`. Uploads also need **Allow access
   to file URLs** in the extension's details.
4. **Optional: `~/.config/abu/config.toml`.** Without it, every site is allowed, uploads come from
   `~/Downloads` and the debugger detaches after 30 idle seconds.
   ```toml
   block = ["bank.example.com", "*.internal.example"]   # never acted on; wins over allow
   # allow = ["github.com"]                             # when set, only these
   upload_dirs = ["~/Downloads"]                       # [] is off, ["/"] is full access
   idle_detach = 30
   # mcp_coordinates = true                           # let MCP agents click and drop at points (canvases)
   ```
5. **Check it:**
   ```sh
   abu doctor                     # exit code 0 when a profile is connected and nothing is wrong
   abu ls                         # one line per connected profile: key, browser, profile, email
   abu open https://example.com && abu snapshot <tab> -i && abu end-turn
   ```
6. **Point Auren at it** by following `docs/auren-migration.md`; that is Phase 2.
7. **After you upgrade abu,** run `abu setup` again (or open `abu`): a profile running an older build shows up
   as the next step, Reload in `chrome://extensions`.

## Open questions

1. ~~**Default upload folder.**~~ Answered: `~/Downloads` by default, with Off and Full access one key away in
   the setup screen.
2. **Chrome-branded builds** ignore `--load-extension` and need the one-time Load unpacked per profile. Is that
   acceptable, or should Phase 2 publish the extension to the Chrome Web Store, keeping the same pinned ID? An
   enterprise-policy install is the other option.
3. **Cross-site iframes** (out-of-process frames) are listed in snapshots but not read or acted in (ADR 0008).
   Auren's current tools don't need them. Say if one of your sites does, for example an embedded payment form.
4. **The CLI prints page text unmarked** for a person reading it. `--json` carries `untrusted: true`, and MCP
   wraps everything. If agents will call the CLI directly instead of MCP, it should wrap too.

## Known limits

- An input checks its guards in the page right before it is sent. If the page navigates in the milliseconds
  between that check and the first input event, the new document has no watch on it.
- Keeping refs across a restart of the extension's service worker isn't tested end to end, because the harness
  can't restart the worker.
- Clickable detection uses roles, `cursor: pointer` and `onclick`. A `div` with only an `addEventListener`
  handler and a default cursor isn't listed as clickable.
- Snapshots aren't scoped to an open modal.
- A DevTools command taking over 30 s fails with `timeout` and detaches.
- `dialog.answer` checks the site lists for the tab's page only. A dialog raised by a blocked frame running in
  the same process as an allowed page can still be answered.
- Telling an opaque about:blank apart from an inherited origin relies on Chrome's error text. If that text
  changes, such pages are refused, not allowed.
- The test that a frame turning blocked mid-read is never returned is probabilistic: 24 of 24 runs passed, and
  the first snapshot leaked without the fix.
- A page that keeps another extension's frame in it (a writing assistant's panel, a password manager's
  autofill menu while a field has focus) can't be read or acted on: Chrome refuses the debugger there
  (`extension_frame`). Frames that come and go while a page loads are survived, and `navigate` (reload or
  another URL) still works, through the tabs API. Chrome doesn't tell abu which extension it is. With
  Bitwarden, turning off its inline autofill menu avoids it.
- Download attribution: `downloads` and download events cover downloads that started while any session held a
  tab, so a download the user starts meanwhile shows up too.
- Drop targets need a ref: a named container (region, list, table, ...) in a full snapshot, or a point with
  `mcp_coordinates`. A plain `div` with no role or name can't be named otherwise.
- The background-tab screenshot hang the bench saw in Helium didn't happen in Chromium; screenshots now keep
  the tab drawing and fail after 10 s instead of 30, and MCP offers `activate`. Not re-tested in Helium.

## Phase 2 plan

1. **Move Auren to abu**, in the order of `docs/auren-migration.md`:
   1. vendor `abu_client.py` and add `abu` to the installer;
   2. replace `hands/obu.py` with a small `hands/abu.py`;
   3. port `hands/browser.py` tool by tool, keeping the brain's tool signatures;
   4. port the confirmation helpers to `inspect` + `expect`;
   5. drop the "web apps: use screen control" rule;
   6. update Auren's docs.

   Run Auren's own tests against a throwaway profile at each step.
2. **Install without Developer mode:** publish to the Web Store with the pinned key, or ship a policy file for
   Chrome-branded builds.
3. **Reading cross-site iframes:** attach to OOPIF targets with `Target.setAutoAttach` and give each frame's
   refs a frame-scoped namespace.
4. **Snapshot quality:** scope to an open modal; a cheap event-listener probe for clickables; a test that
   restarts the service worker.
5. **Packaging:** an AUR package and a release build in CI with the e2e suite, which runs headless.

A Codex re-check of these fixes found two gaps, both now closed with regression tests: a page could move the
focus between a modifier and its key, and setup checked parent folders only after resolving symlinks.

PHASE 1 COMPLETE
