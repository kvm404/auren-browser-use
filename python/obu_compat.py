#!/usr/bin/env python3
"""`obu`: Open Browser Use's command line, run on abu. Stdlib only.

Same verbs, flags and session model as `open-browser-use` / `obu` (see docs/obu-compat.md), so an agent
skill or script that calls `obu tabs --session-id X` works with this file in its place. Output is JSON
from abu's protocol, not Open Browser Use's byte for byte. Commands that abu doesn't offer (raw CDP,
browsing history, frames, CSS selectors) exit 2 and name the abu way to do the same thing.

    ln -s ~/projects/auren-browser-use/python/obu_compat.py ~/.local/bin/obu
    obu ping
    obu open-tab --session-id task-1 --url https://example.com
    obu snapshot --session-id task-1 --tab-id 412 -i
"""

from __future__ import annotations

import argparse
import base64
import json
import re
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from abu_client import AbuError, connect, connections  # noqa: E402

DEFAULT_SESSION = "obu-cli"  # Open Browser Use's fallback session name
REF_LINE = re.compile(r'^\s*- (?P<role>\S+)(?: "(?P<name>(?:[^"\\]|\\.)*)")?.*?\[ref=(?P<ref>e\d+)\]')
TIMEOUT_PART = re.compile(r"(\d+(?:\.\d+)?)(ms|m|s)?")
MODIFIERS = {"ctrl": "Control", "control": "Control", "alt": "Alt", "option": "Alt", "shift": "Shift",
             "meta": "Meta", "cmd": "Meta", "command": "Meta", "super": "Meta"}
NAMED_KEYS = {"enter": "Enter", "tab": "Tab", "escape": "Escape", "esc": "Escape", "backspace": "Backspace",
              "delete": "Delete", "insert": "Insert", "space": "Space", "home": "Home", "end": "End",
              "pageup": "PageUp", "pagedown": "PageDown", "up": "ArrowUp", "down": "ArrowDown",
              "left": "ArrowLeft", "right": "ArrowRight", "arrowup": "ArrowUp", "arrowdown": "ArrowDown",
              "arrowleft": "ArrowLeft", "arrowright": "ArrowRight"}


class Unsupported(Exception):
    """A command or flag abu doesn't offer. The message says what to use instead."""


class CliError(Exception):
    """A command that ran and failed: no such tab, no ref matched the text, bad input, and so on."""


class Ambiguous(CliError):
    """`click --text` matched several elements. Nothing was clicked; `candidates` lists them."""

    def __init__(self, text: str, candidates: list[dict]):
        super().__init__(f"{len(candidates)} elements match {text!r}; nothing clicked. "
                         "Pick one with --index N (0-based) from the candidates")
        self.candidates = candidates


def parse_timeout(text: str) -> float:
    """`10`, `10s`, `500ms`, `2m` or `1m30s`, as Open Browser Use takes them. A bare number is seconds."""
    text = text.strip()
    if not re.fullmatch(r"(?:\d+(?:\.\d+)?(?:ms|m|s)?)+", text):
        raise argparse.ArgumentTypeError(f"bad timeout {text!r}")
    scale = {"ms": 0.001, "m": 60.0, "s": 1.0, "": 1.0}
    return sum(float(num) * scale[unit or ""] for num, unit in TIMEOUT_PART.findall(text))


def load_json(text: str | None, default, flag: str):
    """Inline JSON, or `@path` to read it from a file (Open Browser Use takes both for large params)."""
    if text is None:
        return default
    try:
        if text.startswith("@"):
            text = Path(text[1:]).read_text()
        return json.loads(text)
    except (OSError, ValueError) as e:
        raise CliError(f"{flag} is not readable JSON: {e}") from None


def decode_name(raw: str) -> str:
    """Snapshot names are JSON strings, so quotes and backslashes are escaped. Decode before comparing."""
    try:
        return json.loads(f'"{raw}"')
    except ValueError:
        return raw


def abu_key(spec: str) -> str:
    """One chord as Open Browser Use writes it (`ctrl+h`, `shift+Tab`, `Enter`) as abu's key name
    (`Control+h`, `Shift+Tab`, `Enter`). abu's names are case-sensitive."""
    if spec == "+":
        parts = ["+"]
    elif spec.endswith("++"):  # `ctrl++` is ctrl and the plus key
        parts = spec[:-2].split("+") + ["+"]
    else:
        parts = spec.split("+")
    name = parts[-1]
    if not name:
        raise CliError(f"missing key in {spec!r}")
    mods = []
    for mod in parts[:-1]:
        if mod.casefold() not in MODIFIERS:
            raise CliError(f"unknown modifier {mod!r} in {spec!r}")
        mods.append(MODIFIERS[mod.casefold()])
    return "+".join(mods + [NAMED_KEYS.get(name.casefold(), name)])


class Obu:
    """One abu connection, with the Open Browser Use verbs on top."""

    def __init__(self, conn, timeout: float):
        self.conn = conn
        self.timeout = timeout

    def call(self, method: str, **params):
        # abu rejects null params, so optional ones that weren't given are left out
        params = {k: v for k, v in params.items() if v is not None}
        return self.conn.call(method, timeout=self.timeout, **params)

    # --- connection and tabs -------------------------------------------------------------

    def ping(self, _a):
        status = self.call("status")
        return {"ok": True, "extension": status.get("extension"), "attached": status.get("attached", [])}

    def info(self, _a):
        return {"identity": self.conn.hello.get("identity"), "extension": self.conn.hello.get("extension"),
                "policy": self.conn.hello.get("policy")}

    def tabs(self, _a):
        """This session's tabs only (Open Browser Use's `tabs` lists the session's too). `user-tabs` has the rest."""
        result = self.call("tabs.list")
        return {**result, "tabs": [t for t in result["tabs"] if (t.get("held") or {}).get("session") == self.conn.session]}

    def user_tabs(self, _a):
        result = self.call("tabs.list")
        return {**result, "tabs": [t for t in result["tabs"] if t.get("held") is None]}

    def name_session(self, a):
        # abu names a tab group when it opens a tab (`open-tab --group`), not the session
        name = a.name_flag or " ".join(a.name or [])
        if not name:
            raise CliError("name-session needs a name: name-session --name \"Task - OBU\"")
        return {"name": name, "applied": False,
                "note": "abu sets the group title when a tab opens: open-tab --group"}

    def turn_ended(self, _a):
        return self.call("turn.end")

    def open_tab(self, a):
        if a.new_window:
            raise Unsupported("abu opens tabs in the last-focused window, never a new one; drop --new-window")
        # without a URL, Open Browser Use opens a blank tab; so does this
        params = {"url": a.url or "about:blank", "new_tab": a.new_tab or not a.url}
        if a.group:
            params["group"] = a.group
        return self.call("tabs.open", **params)

    def claim_tab(self, a):
        if a.force:
            raise Unsupported("abu has no --force: a tab another session holds stays theirs (held_by_other)")
        return self.call("tabs.claim", tab=a.tab_id)

    def finalize_tabs(self, a):
        """Tabs listed in --keep with status `handoff` stay held by this session. Other listed tabs, and
        claimed tabs not listed, are released to the user. Tabs this session opened and didn't list are
        closed. Open Browser Use's `status` is not otherwise used: abu has no handoff group."""
        status_of = {}
        try:
            for item in load_json(a.keep, [], "--keep"):
                if isinstance(item, dict):
                    tab, status = int(item["tabId"]), item.get("status", "deliverable")
                else:
                    tab, status = int(item), "deliverable"
                if status not in ("deliverable", "handoff"):
                    raise CliError(f"--keep status must be deliverable or handoff, not {status!r}")
                status_of[tab] = status
        except (KeyError, TypeError, ValueError):
            raise CliError('--keep takes tab ids or {"tabId": N, "status": "deliverable" | "handoff"} objects') from None
        closed, released, handoff, errors = [], [], [], []
        for t in self.call("tabs.list")["tabs"]:
            held = t.get("held") or {}
            if held.get("session") != self.conn.session:
                continue
            tab = t["tab"]
            status = status_of.get(tab)
            if status == "handoff":
                handoff.append(tab)
            elif status == "deliverable" or held.get("how") != "opened":
                self._release(tab, released, errors)
            else:
                try:
                    self.call("tabs.close", tab=tab)
                    closed.append(tab)
                except AbuError as e:
                    errors.append({"tab": tab, "action": "close", "code": e.code, "message": e.message})
        return {"closed": closed, "released": released, "handoff": handoff, "errors": errors}

    def _release(self, tab: int, released: list, errors: list) -> None:
        try:
            self.call("tabs.release", tab=tab)
            released.append(tab)
        except AbuError as e:
            errors.append({"tab": tab, "action": "release", "code": e.code, "message": e.message})

    # --- page ----------------------------------------------------------------------------

    def navigate(self, a):
        if a.url:
            return self.call("page.navigate", tab=a.tab_id, url=a.url)
        return self.call("page.navigate", tab=a.tab_id, action=a.action or "reload")

    def wait_load(self, a):
        if a.selector:
            raise Unsupported("abu waits for text (--text), not CSS selectors; use the text the page shows")
        if a.state == "domcontentloaded":
            raise Unsupported("abu reports whether a page is still loading, not domcontentloaded; "
                              "use --state load (the default)")
        if a.text:
            result = self.call("page.wait", tab=a.tab_id, text=a.text, seconds=min(a.seconds, 60))
            if not result.get("met"):
                raise CliError(f"text {a.text!r} did not appear on tab {a.tab_id} within {a.seconds:g}s")
            return result
        deadline = time.monotonic() + min(a.seconds, 60)
        while True:
            snap = self.call("page.snapshot", tab=a.tab_id, interactive=True)
            if not snap.get("loading") or time.monotonic() >= deadline:
                break
            time.sleep(0.5)
        if snap.get("loading"):
            raise CliError(f"tab {a.tab_id} still loading after {a.seconds:g}s")
        return {"loading": False, "url": snap.get("url"), "title": snap.get("title"), "untrusted": True}

    def page_info(self, a):
        if a.frame:
            raise Unsupported("abu reads the top page only; cross-site iframes aren't read yet "
                              "(docs/decisions/0008-oopif-deferred.md)")
        snap = self.call("page.snapshot", tab=a.tab_id, max_chars=a.max_chars or 20000)
        state = self.call("page.eval", tab=a.tab_id,
                          expression="({readyState: document.readyState, "
                                     "visibilityState: document.visibilityState})")
        return {"url": snap.get("url"), "title": snap.get("title"), "loading": snap.get("loading", False),
                "text": snap.get("snapshot"), **(state.get("value") or {}), "untrusted": True}

    def snapshot(self, a):
        return self.call("page.snapshot", tab=a.tab_id, interactive=a.interactive,
                         max_chars=a.max_chars, find=a.find, ref=a.ref)

    def screenshot(self, a):
        fmt = "jpeg" if a.format in ("jpeg", "jpg") else a.format or "png"
        shot = self.call("page.screenshot", tab=a.tab_id, labels=a.labels, format=fmt, quality=a.quality)
        out = Path(a.out or f"obu-{a.tab_id}.{'jpg' if fmt == 'jpeg' else 'png'}")
        out.write_bytes(base64.b64decode(shot["data"]))
        return {"path": str(out), "width": shot.get("width"), "height": shot.get("height"),
                "mime": shot.get("mime")}

    def find_matches(self, tab: int, text: str) -> list[dict]:
        """The interactive elements whose name holds `text`. Exact names come first, when there are any."""
        snap = self.call("page.snapshot", tab=tab, interactive=True, find=text)
        if snap.get("more"):
            raise CliError(f"more elements match {text!r} than abu shows; use a longer --text")
        needle = text.casefold()
        exact, partial = [], []
        for line in (snap.get("snapshot") or "").splitlines():
            m = REF_LINE.match(line)
            if not m:
                continue
            name = decode_name(m.group("name") or "")
            found = {"role": m.group("role"), "name": name, "ref": m.group("ref")}
            if name.casefold() == needle:
                exact.append(found)
            elif needle in name.casefold():
                partial.append(found)
        return exact or partial

    def pick_ref(self, tab: int, text: str, index: int | None) -> str:
        matches = self.find_matches(tab, text)
        if not matches:
            raise CliError(f"no clickable element with text {text!r} on tab {tab}; take a snapshot to see the page")
        if index is None:
            if len(matches) > 1:
                raise Ambiguous(text, [{"index": i, **m} for i, m in enumerate(matches)])
            return matches[0]["ref"]
        if not 0 <= index < len(matches):
            raise CliError(f"--index {index} is out of range: {len(matches)} elements match {text!r}")
        return matches[index]["ref"]

    def click(self, a):
        if a.selector:
            raise Unsupported("abu clicks refs (from a snapshot) or points (--x/--y), not CSS selectors")
        count = 2 if a.double else 1
        if a.x is not None and a.y is not None:
            return self.call("input.click", tab=a.tab_id, x=a.x, y=a.y, count=count)
        if a.ref:
            return self.call("input.click", tab=a.tab_id, ref=a.ref, count=count)
        if a.text:
            ref = self.pick_ref(a.tab_id, a.text, a.index)
            return self.call("input.click", tab=a.tab_id, ref=ref, count=count)
        raise CliError("click needs --ref, --text, or --x and --y")

    def scroll(self, a):
        if a.selector or a.until_count is not None:
            raise Unsupported("abu has no CSS selectors or item counts; scroll in steps (--times) and read "
                              "the page between them")
        direction, amount = a.direction, None
        if a.pixels is not None:
            if direction in ("left", "right"):
                raise CliError("--pixels scrolls up or down; drop it to scroll left or right")
            sign = "up" if a.pixels < 0 else "down"
            if direction not in (None, sign):
                raise CliError(f"--pixels {a.pixels} scrolls {sign}, but --direction is {direction}")
            direction = sign
            height = self.call("page.eval", tab=a.tab_id, expression="window.innerHeight").get("value")
            if not isinstance(height, (int, float)) or height <= 0:
                raise CliError("could not read the viewport height to convert --pixels")
            amount = abs(a.pixels) / height  # abu's amount is in viewports
        steps = []
        for i in range(a.times or 1):
            if i and a.wait_ms:
                time.sleep(a.wait_ms / 1000)  # let the feed load between steps
            steps.append(self.call("input.scroll", tab=a.tab_id, direction=direction or "down",
                                   ref=a.ref, amount=amount))
        return steps[0] if len(steps) == 1 else {"steps": steps}

    def key(self, a):
        specs = list(a.keys or []) + (a.keys_flag or "").split()
        if not specs:
            raise CliError("key needs keys, e.g. Enter or ctrl+h")
        chords = [abu_key(s) for s in specs]
        results = [self.call("input.press", tab=a.tab_id, keys=chord) for chord in chords]
        return results[0] if len(results) == 1 else {"keys": chords, "results": results}

    def call_method(self, a):
        params = load_json(a.params, {}, "--params")
        if not isinstance(params, dict):
            raise CliError("--params must be a JSON object")
        return self.call(a.method, **params)


def profiles(_a=None):
    """The connected browser profiles (what `--browser`, `--profile` and `--key` pick from)."""
    return [{"key": h.key, "browser": h.browser, "browser_name": h.browser_name, "profile_dir": h.profile_dir,
             "profile_name": h.profile_name, "email": h.email, "label": h.label()} for h in connections()]


RAW = ("abu exposes no raw DevTools calls, by design. Use `obu call --method <abu method>` "
       "or the snapshot, input and page verbs")
UNAVAILABLE = {
    "cdp": RAW,
    "history": "browsing history isn't exposed; read the profile's History file if you need it",
    "frames": "abu doesn't read cross-site iframes yet (docs/decisions/0008-oopif-deferred.md)",
    "paste": "abu has no paste; use `obu call --method input.type`",
    "move-mouse": "abu has no free mouse movement; use `obu click --x --y` or `obu call --method input.hover`",
    "wait-file-chooser": "abu sets files with `obu call --method files.set {tab, ref, paths}`",
    "set-file-chooser-files": "abu sets files with `obu call --method files.set {tab, ref, paths}`",
    "run": "abu has no plan runner; run the verbs one by one, or use `obu call` for any abu method",
}


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--session-id", default=DEFAULT_SESSION, help="session that holds the tabs")
    common.add_argument("--browser", help="browser key, e.g. brave")
    common.add_argument("--profile", help="profile folder, name or email")
    common.add_argument("--key", help="exact connection key (obu profiles)")
    common.add_argument("--timeout", type=parse_timeout, default=None,
                        help="per-command timeout: 10, 30s, 2m, 1m30s")

    tab = argparse.ArgumentParser(add_help=False, parents=[common])
    tab.add_argument("--tab-id", type=int, required=True)

    p = argparse.ArgumentParser(prog="obu", description="Open Browser Use's commands on abu.")
    sub = p.add_subparsers(dest="cmd", required=True)

    def add(name, parents=(common,), **kw):
        return sub.add_parser(name, parents=list(parents), **kw)

    add("ping")
    add("info")
    add("profiles")
    add("tabs")
    add("user-tabs")
    add("turn-ended")
    n = add("name-session")
    n.add_argument("name", nargs="*")
    n.add_argument("--name", dest="name_flag", help="the group title")

    o = add("open-tab")
    o.add_argument("--url", help="defaults to about:blank in a new tab")
    o.add_argument("--new-window", action="store_true")
    o.add_argument("--new-tab", action="store_true")
    o.add_argument("--group", help="tab group title")

    c = add("claim-tab", parents=(tab,))
    c.add_argument("--force", action="store_true")

    f = add("finalize-tabs")
    f.add_argument("--keep", default="[]", help='JSON list: [{"tabId": 412, "status": "handoff"}] or [412]')

    nv = add("navigate", parents=(tab,))
    nv.add_argument("--url")
    nv.add_argument("--action", choices=["back", "forward", "reload"])

    wl = add("wait-load", parents=(tab,))
    wl.add_argument("--text")
    wl.add_argument("--selector")
    wl.add_argument("--state", choices=["load", "domcontentloaded"], default="load")
    wl.add_argument("--seconds", type=float, default=10.0)

    pi = add("page-info", parents=(tab,))
    pi.add_argument("--max-chars", type=int)
    pi.add_argument("--frame", help="refused: abu reads the top page only")

    sn = add("snapshot", parents=(tab,))
    sn.add_argument("-i", "--interactive", action="store_true")
    sn.add_argument("--max-chars", type=int)
    sn.add_argument("--find")
    sn.add_argument("--ref")

    ck = add("click", parents=(tab,))
    grp = ck.add_mutually_exclusive_group()
    grp.add_argument("--ref")
    grp.add_argument("--text", help="visible text or aria-label of the element")
    grp.add_argument("--selector")
    ck.add_argument("--index", type=int, help="which match to click when --text matches several (0-based)")
    ck.add_argument("--x", type=float)
    ck.add_argument("--y", type=float)
    ck.add_argument("--double", action="store_true")

    sc = add("scroll", parents=(tab,))
    sc.add_argument("--direction", choices=["down", "up", "left", "right"])
    sc.add_argument("--ref")
    sc.add_argument("--selector")
    sc.add_argument("--times", type=int, help="number of wheel steps")
    sc.add_argument("--pixels", type=int, help="pixels per step; the sign picks up or down")
    sc.add_argument("--wait-ms", type=int, default=1500, help="pause between steps for content to load")
    sc.add_argument("--until-count", type=int)

    ss = add("screenshot", parents=(tab,))
    ss.add_argument("--out")
    ss.add_argument("--labels", action="store_true")
    ss.add_argument("--format", choices=["png", "jpeg", "jpg"])
    ss.add_argument("--quality", type=int, help="JPEG quality, 0-100")

    k = add("key", parents=(tab,))
    k.add_argument("keys", nargs="*", help="e.g. Enter, ctrl+h, or several: Home shift+End")
    k.add_argument("--keys", dest="keys_flag", help="the same, as one string")

    cm = add("call")
    cm.add_argument("--method", required=True, help="an abu method, e.g. page.eval")
    cm.add_argument("--params", help="JSON object or @file")

    return p


def run(args, connect_fn=connect) -> object:
    if args.cmd == "profiles":
        return profiles()
    timeout = args.timeout if args.timeout is not None else 90.0
    if args.cmd in UNAVAILABLE:
        raise Unsupported(UNAVAILABLE[args.cmd])
    conn = connect_fn(browser=args.browser, profile=args.profile, session=args.session_id, key=args.key)
    try:
        obu = Obu(conn, timeout)
        handler = {
            "ping": obu.ping, "info": obu.info, "tabs": obu.tabs, "user-tabs": obu.user_tabs,
            "turn-ended": obu.turn_ended, "name-session": obu.name_session, "open-tab": obu.open_tab,
            "claim-tab": obu.claim_tab, "finalize-tabs": obu.finalize_tabs, "navigate": obu.navigate,
            "wait-load": obu.wait_load, "page-info": obu.page_info, "snapshot": obu.snapshot,
            "click": obu.click, "scroll": obu.scroll, "screenshot": obu.screenshot, "key": obu.key,
            "call": obu.call_method,
        }[args.cmd]
        return handler(args)
    finally:
        conn.close()


def main(argv: list[str] | None = None, connect_fn=connect) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv and argv[0] in UNAVAILABLE:  # checked before argparse, so any flags after it don't matter
        print(f"obu: not in abu: {UNAVAILABLE[argv[0]]}", file=sys.stderr)
        return 2
    args = build_parser().parse_args(argv)
    try:
        result = run(args, connect_fn)
    except Unsupported as e:
        print(f"obu: not in abu: {e}", file=sys.stderr)
        return 2
    except Ambiguous as e:
        print(json.dumps({"error": {"code": "ambiguous", "message": str(e), "candidates": e.candidates,
                                    "untrusted": True}}, ensure_ascii=False), file=sys.stderr)
        return 1
    except AbuError as e:
        print(json.dumps({"error": {"code": e.code, "message": e.message, "applied": e.applied,
                                    "data": e.data}}, ensure_ascii=False), file=sys.stderr)
        return 1
    except CliError as e:
        print(f"obu: {e}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
