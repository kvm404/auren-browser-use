# auren-browser-use

The browser layer for [Auren](https://github.com/kvm404/auren), a voice desktop assistant. It lets Auren and
the team's other agents work in the user's real, logged-in Chromium browsers: Chrome, Chromium, Brave, Helium,
Vivaldi and Edge, several browsers and profiles at once, in normal tabs and in web-app (`--app`) windows.

Two pieces:

- **an MV3 extension** (`extension/`) that does the page work through `chrome.debugger`: accessibility
  snapshots with stable element refs, real mouse and keyboard input with read-back checks, a diff after every
  action, dialogs, uploads, downloads, screenshots, and pushed events;
- **one Rust binary, `abu`**: the native messaging host the extension starts (one per browser profile, on its
  own Unix socket), a CLI, an MCP server for agents, and a setup/status TUI.

Auren talks to the sockets directly with the stdlib-only Python client in `python/abu_client.py`.

Status: Phase 1 (Linux). See [PROGRESS.md](PROGRESS.md).

## Build

Needs Rust and Node (Node only to build the extension).

```sh
(cd extension && npm install && node build.mjs)   # extension/dist, embedded into abu
cargo build --release
```

## Set up

Run `abu` for the setup screen. It lists only what you have: your installed browsers, the agents found on
this machine, and which files agents may upload. Pick a row and press Enter to do its next step.

Or let an agent do it. Tell it: *"Set up abu: run `abu doctor --json` and follow it."* Every step is a
command:

```sh
abu setup brave            # let Brave start abu, then open a setup page in the profile that still needs the extension
abu setup agent claude     # add abu to an agent's MCP settings: claude, codex, agy, opencode, grok, all
abu setup uploads full     # off | downloads (the default: ~/Downloads) | full (any file you can read)
abu doctor                 # the status as text (--json for agents); exit code 0 when a profile is connected
```

One step is yours: browsers let only you load an unpacked extension. `abu setup <browser>` opens a short guide
in the right profile and puts `chrome://extensions` on your clipboard (browsers don't open that page from the
command line). There, once per profile:

1. paste `chrome://extensions` into the address bar and turn on **Developer mode**;
2. **Load unpacked** and choose `~/.local/share/abu/extension`.

The extension connects by itself from then on. Uploads also need **Allow access to file URLs** in the
extension's details; the setup screen offers that step when it's missing. The extension's ID is fixed by the
key in its manifest, so the same setup works on every machine. After you upgrade abu, run `abu setup` again:
a profile that runs an older build shows up as the next step.

## Use it

```sh
abu ls                                   # connected profiles: key, browser, profile, account email
abu -b brave -p Work open https://example.com
abu snapshot 1234 -i                     # interactive elements with refs (e3, e12, ...)
abu type 1234 e3 "invoices" --submit     # real typing, read back, Enter only if the field holds the text
abu click 1234 e12                       # real click; prints what changed on the page
abu end-turn                             # detach the debugger so the "started debugging" bar goes
```

Tabs belong to a **session** (`-s`, default `cli`): a session can act only in tabs it opened or claimed
(`abu claim <tab>`, which also works for tabs in app windows), and it can close only tabs it opened itself
(`abu open`). A tab a page opens right after the agent's click or key (a `target=_blank` link, a popup) is held as
claimed: usable, never closed. Any other stays the user's.
abu never closes a user's tab. `abu open` and an agent's `open` reuse a tab already showing the URL, one of
yours too (claiming it); a socket client's `tabs.open` only touches your tabs when it says `claim: true`.
Each agent's `abu mcp` gets a session of its own (like `claude-code-3f9a1c07`),
so agents running side by side never touch each other's tabs; when an agent exits, its tabs stay open and
become yours.

While an agent works, the page shows its cursor: an arrow that glides to what it clicks, types into, hovers,
drags or scrolls, and a ring on each press. It carries no name. It is drawn for you only: snapshots,
diffs and screenshots leave it out, and clicks pass through it. To turn it off, in `~/.config/abu/config.toml`:

```toml
cursor = false   # default true
```

### For agents (MCP)

`abu setup agent <name>` adds it for you. By hand, in any MCP client:

```json
{"mcpServers": {"abu": {"command": "abu", "args": ["mcp"]}}}
```

The MCP server offers tabs, navigation, snapshots (whole, scoped to one element, or just the lines with some
text), waiting for text, clicks, typing, keys, scrolling, selects, hover, drag and drop, dialogs, uploads and
screenshots, and wraps everything that comes from a page as untrusted data. Agents click by ref; for canvases
and maps they can click, hover, scroll and drop at a point (`x`, `y`), and every point action says what it hit.
A ref click that something covers can be retried with `force: true`. It doesn't offer running page scripts,
raw protocol calls, cookies or storage.

### From Python

```python
from abu_client import connect, connections
for h in connections():
    print(h.key, h.label())
b = connect(browser="brave", profile="Work", session="auren")
tab = b.call("tabs.open", url="https://example.com")["tab"]
print(b.call("page.snapshot", tab=tab, interactive=True)["snapshot"])
```

## Safety

- Sockets live in `$XDG_RUNTIME_DIR/abu` (0700, sockets 0600, peer uid checked). Nothing listens on the network.
- Site lists in `~/.config/abu/config.toml`: `block = ["bank.com"]`, `allow = [...]`; `upload_dirs` names the
  folders files may be uploaded from (`~/Downloads` by default; `abu setup uploads off|downloads|full`);
  `mcp_coordinates = false` keeps MCP agents to refs (no point clicks). For example:

  ```toml
  block = ["bank.com"]
  upload_dirs = ["~/Downloads"]
  mcp_coordinates = true   # the default; false: agents act by ref only
  ```
- Page text is marked untrusted; password values are never returned; guarded actions (`expect`) re-check the
  page right before the input is sent.
- The trust boundary is your user account: abu protects against web pages and misled agents, not against
  other programs already running as you ([decision 0009](docs/decisions/0009-trust-boundary.md)).

## Docs

- [docs/architecture.md](docs/architecture.md): the pieces, identity, ownership, page model, safety, limits
- [docs/protocol.md](docs/protocol.md): every method, error and event
- [docs/decisions/](docs/decisions/): why it is built this way
- [docs/research/](docs/research/): prior art, Chromium platform facts, experiments
- [docs/auren-migration.md](docs/auren-migration.md): how Auren's Open Browser Use calls map to abu

## Tests

```sh
cargo test -j2                                    # unit, host and CLI tests (fake extension)
(cd extension && npm test)                        # extension logic a browser can't be driven into (the user's Cancel)
python3 -m unittest discover -s tests/e2e -v      # end to end in a throwaway Chromium
```

The end-to-end tests run Chromium on a temporary profile with HOME and every XDG folder redirected; they never
touch your browsers.

## Licence

MIT.
