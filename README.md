# auren-browser-use (abu)

Lets AI agents work in your real, logged-in browser: read a page, click, type, take a screenshot. It is the
browser layer for [Auren](https://github.com/kvm404/auren), a voice desktop assistant, and it works with any agent
that speaks MCP (Claude Code, Codex and others), from a command line, or from Python.

It drives Chrome, Chromium, Brave, Helium, Vivaldi and Edge, several browsers and profiles at once, in normal tabs
and in web-app (`--app`) windows. **Linux only for now**: macOS and Windows aren't supported yet.

## Quick start

There are four steps, and one of them is a few clicks in your browser.

**1. Install abu**

On Arch or Omarchy:

```sh
yay -S abu-bin
```

On any other x86_64 Linux, [download the latest release](https://github.com/kvm404/auren-browser-use/releases/latest),
unpack it and put `abu` somewhere on your `PATH`:

```sh
tar -xzf abu-v*-x86_64-linux.tar.gz
install -Dm755 abu-v*-x86_64-linux/abu ~/.local/bin/abu
```

The extension is inside the program, so there is nothing else to download. To build it yourself instead, see
[Building from source](#building-from-source).

**2. Add the extension to your browser**

```sh
abu setup brave        # or chrome, chromium, helium, vivaldi, edge; with no name, every browser you have
```

This lets the browser start abu and opens a short guide in the browser. Only *you* can add an extension, so do this
once per browser profile: open [abu in the Chrome Web Store](https://chromewebstore.google.com/detail/bmmgmgfkcpleokihmkckkpmfkipageam),
click **Add to Chrome** (your browser may put its own name there), then **Add extension**. The store keeps it up to
date.

<details>
<summary>No Web Store in your browser, or working on abu itself?</summary>

1. paste `chrome://extensions` into the address bar and turn on **Developer mode**;
2. click **Load unpacked** and choose `~/.local/share/abu/extension`.

Keep only one of the two copies on in a profile: just one of them can connect. Switching to the store copy, remove
the unpacked one first.

</details>

**3. Connect your agent**

```sh
abu setup agent claude   # or codex, agy, opencode, grok, all
```

**4. Check**

```sh
abu doctor
```

It lists your browsers, profiles and agents and says what is still missing, with the command to fix it. A browser
profile that says **Connected** is ready. Then try it:

```sh
abu open https://example.com     # prints the tab's number
abu snapshot <tab> -i            # the page's buttons and fields, each with a ref like e3
abu click <tab> <ref>            # click one, for example e1
abu end-turn                     # let go of the page (the "started debugging" bar goes)
```

Run `abu` with no arguments for a setup screen that shows the same thing and does the next step when you press
Enter. Or let an agent do the setup: tell it *"Set up abu: run `abu doctor --json` and follow it."*

### Updating

On Arch or Omarchy: `yay -Syu` (or `yay -S abu-bin`). Elsewhere, download the new release and run the `install`
command above again. Then:

```sh
abu setup
```

The store copy of the extension updates itself. An unpacked one needs **Reload** in `chrome://extensions`, and a
profile still running an older build shows up as the next step on the setup screen (`abu`).

### Building from source

You need [Rust](https://rustup.rs) and Node.

```sh
git clone https://github.com/kvm404/auren-browser-use
cd auren-browser-use
(cd extension && npm ci && node build.mjs)
cargo install --path . --locked
```

This puts `abu` in `~/.cargo/bin`; make sure that folder is on your `PATH`. To update, `git pull`, run the same
three commands with `cargo install ... --force`, then `abu setup` and **Reload** as above. Releases are described
in [docs/releases.md](docs/releases.md).

### If something is off

- **The extension's popup says "abu isn't set up for this browser":** run `abu setup`.
- **Uploads don't work:** they need a folder that uploads may come from (`abu setup uploads downloads`, which is the
  default, or `off`, or `full`). If that is right, the extension is probably older than abu: the browser updates a
  store copy by itself, and an unpacked copy needs **Reload**. Without the browser's own file access (a store copy
  never has it), an upload carries at most 16 files and 32 MiB together; with **Allow access to file URLs** on, in
  an unpacked copy, there is no such limit.
- **`abu doctor` shows a profile as "Loaded, not connected":** click **Reload** on the extension in `chrome://extensions`.

## How it fits together

- **An MV3 extension** (`extension/`) does the page work through `chrome.debugger`: accessibility snapshots with
  stable element refs, real mouse and keyboard input with read-back checks, a diff after every action, dialogs,
  uploads, downloads, screenshots, and pushed events.
- **One Rust binary, `abu`**: the native messaging host the extension starts (one per browser profile, on its own
  Unix socket), a CLI, an MCP server for agents, and the setup and status screen.

Auren talks to the sockets directly with the stdlib-only Python client in `python/abu_client.py`. The extension's
ID is fixed by the key in its manifest, so the same setup works on every machine.

Status: Phase 1 (Linux). See [PROGRESS.md](PROGRESS.md). Privacy: [PRIVACY.md](PRIVACY.md).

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
