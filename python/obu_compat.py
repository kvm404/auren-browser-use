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
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from abu_client import AbuError, connect  # noqa: E402

DEFAULT_SESSION = "obu-cli"  # Open Browser Use's fallback session name
REF_LINE = re.compile(r'^\s*- (?P<role>\S+)(?: "(?P<name>(?:[^"\\]|\\.)*)")?.*?\[ref=(?P<ref>e\d+)\]')


class Unsupported(Exception):
    """A command or flag abu doesn't offer. The message says what to use instead."""


class CliError(Exception):
    """A command that ran and failed: no such tab, no ref matched the text, and so on."""


def parse_timeout(text: str) -> float:
    """`10`, `10s`, `30s` or `2m` to seconds. Open Browser Use's `--timeout` takes these."""
    m = re.fullmatch(r"(\d+(?:\.\d+)?)(ms|s|m)?", text.strip())
    if not m:
        raise argparse.ArgumentTypeError(f"bad timeout {text!r}")
    value, unit = float(m.group(1)), m.group(2) or "s"
    return value / 1000 if unit == "ms" else value * 60 if unit == "m" else value


def load_json(text: str | None, default):
    """Inline JSON, or `@path` to read it from a file (Open Browser Use takes both for large params)."""
    if text is None:
        return default
    if text.startswith("@"):
        text = Path(text[1:]).read_text()
    return json.loads(text)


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
        return self.call("tabs.list")

    def user_tabs(self, _a):
        result = self.call("tabs.list")
        result["tabs"] = [t for t in result["tabs"] if t.get("held") is None]
        return result

    def name_session(self, a):
        # abu names a tab group when it opens a tab (`group`), not the session. Kept for the call shape.
        return {"name": " ".join(a.name), "note": "abu takes the group title per open-tab (--group)"}

    def turn_ended(self, _a):
        return self.call("turn.end")

    def open_tab(self, a):
        if a.new_window:
            raise Unsupported("abu opens tabs in the last-focused window, never a new one; drop --new-window")
        params = {"url": a.url, "new_tab": a.new_tab}
        if a.group:
            params["group"] = a.group
        return self.call("tabs.open", **params)

    def claim_tab(self, a):
        if a.force:
            raise Unsupported("abu has no --force: a tab another session holds stays theirs (held_by_other)")
        return self.call("tabs.claim", tab=a.tab_id)

    def finalize_tabs(self, a):
        """Keeps the tabs listed in --keep (released, so the user has them), closes the other tabs this
        session opened, and releases the claimed ones. Open Browser Use's `status` is ignored: abu has no
        handoff group, so a kept tab is the user's from then on."""
        keep = set()
        for item in load_json(a.keep, []):
            keep.add(int(item["tabId"] if isinstance(item, dict) else item))
        closed, kept, errors = [], [], []
        for t in self.call("tabs.list")["tabs"]:
            held = t.get("held") or {}
            if held.get("session") != self.conn.session:
                continue
            tab = t["tab"]
            if tab in keep or held.get("how") != "opened":
                self.call("tabs.release", tab=tab)
                kept.append(tab)
                continue
            try:
                self.call("tabs.close", tab=tab)
                closed.append(tab)
            except AbuError as e:
                errors.append({"tab": tab, "code": e.code, "message": e.message})
        return {"closed": closed, "kept": kept, "errors": errors}

    # --- page ----------------------------------------------------------------------------

    def navigate(self, a):
        if a.url:
            return self.call("page.navigate", tab=a.tab_id, url=a.url)
        return self.call("page.navigate", tab=a.tab_id, action=a.action or "reload")

    def wait_load(self, a):
        if a.selector:
            raise Unsupported("abu waits for text (--text), not CSS selectors; use the text the page shows")
        if a.text:
            return self.call("page.wait", tab=a.tab_id, text=a.text, seconds=min(a.seconds, 60))
        snap = self.call("page.snapshot", tab=a.tab_id, interactive=True)
        return {"loading": bool(snap.get("loading")), "url": snap.get("url"), "title": snap.get("title")}

    def page_info(self, a):
        snap = self.call("page.snapshot", tab=a.tab_id, max_chars=a.max_chars or 20000)
        state = self.call("page.eval", tab=a.tab_id,
                          expression="({readyState: document.readyState, "
                                     "visibilityState: document.visibilityState})")
        return {"url": snap.get("url"), "title": snap.get("title"), "loading": snap.get("loading", False),
                "text": snap.get("snapshot"), **(state.get("value") or {})}

    def snapshot(self, a):
        return self.call("page.snapshot", tab=a.tab_id, interactive=a.interactive,
                         max_chars=a.max_chars, find=a.find, ref=a.ref)

    def screenshot(self, a):
        shot = self.call("page.screenshot", tab=a.tab_id, labels=a.labels)
        out = Path(a.out or f"obu-{a.tab_id}.png")
        out.write_bytes(base64.b64decode(shot["data"]))
        return {"path": str(out), "width": shot.get("width"), "height": shot.get("height"),
                "mime": shot.get("mime")}

    def find_ref(self, tab: int, text: str) -> str:
        """The ref of the interactive element whose name holds `text`: exact name first, then any."""
        snap = self.call("page.snapshot", tab=tab, interactive=True, find=text)
        exact, partial = None, None
        for line in (snap.get("snapshot") or "").splitlines():
            m = REF_LINE.match(line)
            if not m:
                continue
            name = (m.group("name") or "").casefold()
            if name == text.casefold() and exact is None:
                exact = m.group("ref")
            elif text.casefold() in name and partial is None:
                partial = m.group("ref")
        ref = exact or partial
        if ref is None:
            raise CliError(f"no clickable element with text {text!r} on tab {tab}; take a snapshot to see the page")
        return ref

    def click(self, a):
        if a.selector:
            raise Unsupported("abu clicks refs (from a snapshot) or points (--x/--y), not CSS selectors")
        count = 2 if a.double else 1
        if a.x is not None and a.y is not None:
            params = {"tab": a.tab_id, "x": a.x, "y": a.y}
        elif a.ref or a.text:
            params = {"tab": a.tab_id, "ref": a.ref or self.find_ref(a.tab_id, a.text)}
        else:
            raise CliError("click needs --ref, --text, or --x and --y")
        return self.call("input.click", count=count, **params)

    def scroll(self, a):
        if a.selector or a.times or a.until_count:
            raise Unsupported("abu scrolls the page or one element (--ref) with real wheel input; "
                              "loop over input.scroll for repeated scrolls")
        params = {"tab": a.tab_id, "direction": a.direction or "down"}
        if a.ref:
            params["ref"] = a.ref
        return self.call("input.scroll", **params)

    def key(self, a):
        return self.call("input.press", tab=a.tab_id, keys=a.keys)

    def call_method(self, a):
        return self.call(a.method, **load_json(a.params, {}))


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
}


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--session-id", default=DEFAULT_SESSION, help="session that holds the tabs")
    common.add_argument("--browser", help="browser key, e.g. brave")
    common.add_argument("--profile", help="profile folder, name or email")
    common.add_argument("--key", help="exact connection key (obu ls)")
    common.add_argument("--timeout", type=parse_timeout, default=None, help="per-command timeout: 10, 30s, 2m")

    tab = argparse.ArgumentParser(add_help=False, parents=[common])
    tab.add_argument("--tab-id", type=int, required=True)

    p = argparse.ArgumentParser(prog="obu", description="Open Browser Use's commands on abu.")
    sub = p.add_subparsers(dest="cmd", required=True)

    def add(name, parents=(common,), **kw):
        return sub.add_parser(name, parents=list(parents), **kw)

    add("ping")
    add("info")
    add("tabs")
    add("user-tabs")
    add("turn-ended")
    n = add("name-session")
    n.add_argument("name", nargs="+")

    o = add("open-tab")
    o.add_argument("--url", required=True)
    o.add_argument("--new-window", action="store_true")
    o.add_argument("--new-tab", action="store_true")
    o.add_argument("--group", help="tab group title")

    c = add("claim-tab", parents=(tab,))
    c.add_argument("--force", action="store_true")

    f = add("finalize-tabs")
    f.add_argument("--keep", default="[]", help='JSON list: [{"tabId": 412, "status": "deliverable"}] or [412]')

    nv = add("navigate", parents=(tab,))
    nv.add_argument("--url")
    nv.add_argument("--action", choices=["back", "forward", "reload"])

    wl = add("wait-load", parents=(tab,))
    wl.add_argument("--text")
    wl.add_argument("--selector")
    wl.add_argument("--seconds", type=float, default=10.0)

    pi = add("page-info", parents=(tab,))
    pi.add_argument("--max-chars", type=int)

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
    ck.add_argument("--x", type=float)
    ck.add_argument("--y", type=float)
    ck.add_argument("--double", action="store_true")

    sc = add("scroll", parents=(tab,))
    sc.add_argument("--direction", choices=["down", "up", "left", "right"])
    sc.add_argument("--ref")
    sc.add_argument("--selector")
    sc.add_argument("--times", type=int)
    sc.add_argument("--until-count", type=int)

    ss = add("screenshot", parents=(tab,))
    ss.add_argument("--out")
    ss.add_argument("--labels", action="store_true")

    k = add("key", parents=(tab,))
    k.add_argument("keys", help="e.g. Enter or Control+A")

    cm = add("call")
    cm.add_argument("--method", required=True, help="an abu method, e.g. page.eval")
    cm.add_argument("--params", help="JSON object or @file")

    return p


def run(args, connect_fn=connect) -> object:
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
    except AbuError as e:
        print(json.dumps({"error": {"code": e.code, "message": e.message, "applied": e.applied,
                                    "data": e.data}}), file=sys.stderr)
        return 1
    except CliError as e:
        print(f"obu: {e}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
