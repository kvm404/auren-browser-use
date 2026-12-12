# `obu`: Open Browser Use's commands on abu

`python/obu_compat.py` takes Open Browser Use's verbs, flags and session model and runs them on abu. A skill or
script that calls `obu tabs --session-id X` can switch to abu by pointing `obu` at this file. Stdlib only, no
build step.

```sh
ln -s "$PWD/python/obu_compat.py" ~/.local/bin/obu   # the name `obu` is taken if Open Browser Use is installed
obu ping
obu open-tab --session-id task-1 --url https://example.com --group "Task - OBU"
obu snapshot --session-id task-1 --tab-id 412 -i
```

Output is JSON from abu's protocol (see `docs/protocol.md`). It is not Open Browser Use's output byte for byte, so
parsers written against Open Browser Use's field names need a check. Errors go to stderr as JSON with exit 1.
Commands abu doesn't offer exit 2 and say what to use instead.

## Verbs

| `obu` verb | abu | Notes |
|---|---|---|
| `ping` | `status` | `ok`, `extension`, `attached` |
| `info` | `hello` | identity and policy |
| `tabs` | `tabs.list` | all tabs |
| `user-tabs` | `tabs.list` | tabs nobody holds |
| `open-tab --url` | `tabs.open` | reuses a tab already showing the URL; `--group`, `--new-tab` |
| `claim-tab --tab-id` | `tabs.claim` | |
| `name-session` | none | abu names the tab group per `open-tab --group`; the call returns a note |
| `finalize-tabs --keep` | `tabs.release`, `tabs.close` | kept tabs are released to the user; others the session opened are closed |
| `turn-ended` | `turn.end` | |
| `navigate --tab-id --url` or `--action` | `page.navigate` | |
| `wait-load --tab-id [--text]` | `page.wait`, or `page.snapshot` | with no text, the snapshot waits for the page to load |
| `page-info --tab-id` | `page.snapshot`, `page.eval` | title, URL, text, `readyState`, `visibilityState` |
| `snapshot --tab-id [-i] [--find] [--ref]` | `page.snapshot` | refs like `e12` |
| `click --tab-id --ref` | `input.click` | |
| `click --tab-id --text "..."` | `page.snapshot` then `input.click` | exact name first, then a partial match; no match is an error |
| `click --tab-id --x --y [--double]` | `input.click` | `--double` clicks twice |
| `scroll --tab-id [--direction] [--ref]` | `input.scroll` | |
| `screenshot --tab-id --out` | `page.screenshot` | writes the PNG, prints its path |
| `key --tab-id KEYS` | `input.press` | |
| `call --method M --params J` | any abu method | `--params @file` works; the method names are abu's, not CDP's |

## Not in abu

These exit 2 with the reason:

- `cdp`: abu exposes no raw DevTools calls. Use `call` with an abu method (`page.eval` for a script, `page.screenshot`, and so on).
- `history`: not exposed. Read the profile's `History` file if you need it.
- `frames`: abu doesn't read cross-site iframes yet ([decision 0008](decisions/0008-oopif-deferred.md)).
- `paste`, `move-mouse`, `wait-file-chooser`, `set-file-chooser-files`: use `call --method input.type`, `click --x --y`, or `files.set`.
- `click --selector`, `scroll --selector`, `scroll --times`, `scroll --until-count`, `wait-load --selector`: abu acts on refs and points, not CSS selectors. Take a snapshot and use the ref.
- `open-tab --new-window`, `claim-tab --force`: abu never opens a new window, and a tab another session holds stays theirs.

## Tests

```sh
python3 -m unittest discover -s tests/python -v   # 38 tests, a scripted fake connection, no browser
```
