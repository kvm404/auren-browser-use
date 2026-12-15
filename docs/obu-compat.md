# `obu`: Open Browser Use's commands on abu

`python/obu_compat.py` takes Open Browser Use's verbs, flags and session model and runs them on abu. A skill or
script that calls `obu tabs --session-id X` can switch to abu by pointing `obu` at this file. Stdlib only, no
build step.

The flags follow the fork that adds `click`, `scroll`, `key` and `screenshot`
([`Snehit70/open-browser-use`](https://github.com/Snehit70/open-browser-use), checked against its `c21f780`).
Upstream `obu` 1.1.0 has none of those four, so a script written for upstream won't need them, but the fork's
flags are what this file accepts.

```sh
ln -s "$PWD/python/obu_compat.py" ~/.local/bin/obu   # the name `obu` is taken if Open Browser Use is installed
obu profiles
obu open-tab --session-id task-1 --url https://example.com --group "Task - OBU"
obu snapshot --session-id task-1 --tab-id 412 -i
```

Output is JSON from abu's protocol (see `docs/protocol.md`). It is not Open Browser Use's output byte for byte, so
parsers written against Open Browser Use's field names need a check. Errors go to stderr as JSON with exit 1.
Commands abu doesn't offer exit 2 and say what to use instead. Page text in the output carries `untrusted: true`.

## Verbs

| `obu` verb | abu | Notes |
|---|---|---|
| `ping` | `status` | `ok`, `extension`, `attached` |
| `info` | `hello` | identity and policy |
| `profiles` | none | the connected browser profiles, for `--browser`, `--profile`, `--key` |
| `tabs` | `tabs.list` | this session's tabs only |
| `user-tabs` | `tabs.list` | tabs nobody holds |
| `open-tab [--url U]` | `tabs.open` | no URL opens `about:blank` in a new tab; reuses a tab already showing the URL; `--group`, `--new-tab` |
| `claim-tab --tab-id` | `tabs.claim` | |
| `name-session --name N` | none | abu sets the group title when a tab opens (`open-tab --group`); the call returns `applied: false` |
| `finalize-tabs --keep` | `tabs.release`, `tabs.close` | see below |
| `turn-ended` | `turn.end` | |
| `navigate --tab-id --url` or `--action` | `page.navigate` | |
| `wait-load --tab-id [--text] [--state load]` | `page.wait`, or `page.snapshot` polled | exits 1 if the text doesn't appear, or the page is still loading at `--seconds` |
| `page-info --tab-id` | `page.snapshot`, `page.eval` | title, URL, text, `readyState`, `visibilityState` |
| `snapshot --tab-id [-i] [--find] [--ref]` | `page.snapshot` | refs like `e12` |
| `click --tab-id --ref` | `input.click` | |
| `click --tab-id --text T [--index N]` | `page.snapshot`, then `input.click` | exact name first, then a partial match. See below |
| `click --tab-id --x --y [--double]` | `input.click` | `--double` clicks twice |
| `scroll --tab-id [--direction] [--ref]` | `input.scroll` | |
| `scroll --tab-id --times N [--pixels P] [--wait-ms M]` | `input.scroll` in steps | `--pixels` sets the direction by sign and converts to viewports with `window.innerHeight`; `--wait-ms` (default 1500) pauses between steps |
| `screenshot --tab-id [--out] [--format png\|jpeg] [--quality Q]` | `page.screenshot` | writes the image, prints its path |
| `key --tab-id KEYS` | `input.press` | `KEYS` is one or more chords, e.g. `Enter`, `ctrl+h`, `Home shift+End`, or `--keys "ctrl+h"`; chords are translated to abu's names (`Control+h`) |
| `call --method M --params J` | any abu method | `--params @file` works; the method names are abu's, not CDP's |

### `click --text`

Several matches are not clicked. `click` exits 1 and prints the candidates to stderr as JSON, marked
`untrusted: true`, each with an `index`:

```json
{"error": {"code": "ambiguous", "message": "2 elements match 'Delete'; nothing clicked. ...",
           "candidates": [{"index": 0, "role": "button", "name": "Delete account", "ref": "e1"},
                          {"index": 1, "role": "button", "name": "Delete draft", "ref": "e2"}],
           "untrusted": true}}
```

Run it again with `--index 1` to pick one. `--index` counts from 0, like the fork. An index past the last match is
an error, where the fork clamps it to the last match. If abu shows only part of the matches, `click` refuses and asks
for a longer `--text`.

### `finalize-tabs`

`--keep` takes tab ids or `{"tabId": N, "status": "deliverable" | "handoff"}`:

- `handoff`: the tab stays held by this session (listed under `handoff`).
- `deliverable`: released to the user (listed under `released`).
- A claimed tab that isn't listed is released. An opened tab that isn't listed is closed.

Output: `{"closed": [...], "released": [...], "handoff": [...], "errors": [...]}`. A failed close or release goes
in `errors` with `action` (`close` or `release`) and abu's error code; it doesn't stop the rest. Tabs held by other
sessions and the user's own tabs are never touched.

## Not in abu

These exit 2 with the reason:

- `cdp`: abu exposes no raw DevTools calls. Use `call` with an abu method (`page.eval` for a script, `page.screenshot`, and so on).
- `history`: not exposed. Read the profile's `History` file if you need it.
- `frames`, `page-info --frame`: abu reads the top page only; cross-site iframes aren't read yet ([decision 0008](decisions/0008-oopif-deferred.md)).
- `paste`, `move-mouse`, `wait-file-chooser`, `set-file-chooser-files`: use `call --method input.type`, `click --x --y`, or `files.set`.
- `run`: abu has no plan runner. Run the verbs in order, or use `call` for any abu method.
- `click --selector`, `scroll --selector`, `scroll --until-count`, `wait-load --selector`: abu acts on refs and points, not CSS selectors. Take a snapshot and use the ref.
- `wait-load --state domcontentloaded`: abu reports whether a page is still loading, not that step of it.
- `open-tab --new-window`, `claim-tab --force`: abu never opens a new window, and a tab another session holds stays theirs.

## Tests

```sh
python3 -m unittest discover -s tests/python -v   # 64 tests, a scripted fake connection, no browser
```

CI runs the same command in the `python` job (`.github/workflows/ci.yml`). The real-browser path (the extension
driven by `abu host` in Chromium) is `tests/e2e/`, which needs `cargo build` and the built extension.
