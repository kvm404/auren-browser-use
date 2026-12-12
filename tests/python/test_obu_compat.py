"""obu_compat: Open Browser Use's verbs on abu, against a scripted fake connection (no browser needed).

Run: python3 -m unittest discover -s tests/python -v
"""

import base64
import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

import obu_compat  # noqa: E402
from abu_client import AbuError  # noqa: E402


class FakeConn:
    """Records every call and answers from `replies[method]` (a value, or a list used in order)."""

    def __init__(self, replies=None, session="task-1"):
        self.replies = replies or {}
        self.session = session
        self.hello = {"identity": {"browser": "brave"}, "extension": "1.0", "policy": {}}
        self.calls = []
        self.closed = False

    def call(self, method, timeout=90, **params):
        self.calls.append((method, params, timeout))
        reply = self.replies.get(method, {})
        if isinstance(reply, list):
            reply = reply.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply

    def close(self):
        self.closed = True

    def methods(self):
        return [m for m, _, _ in self.calls]


def run_cli(argv, conn):
    """Runs main() with the fake connection. Returns (exit code, stdout text, stderr text)."""
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = obu_compat.main(argv, connect_fn=lambda **kw: conn)
    return code, out.getvalue(), err.getvalue()


TABS = {"tabs": [
    {"tab": 1, "url": "https://a", "title": "A", "held": {"session": "task-1", "how": "opened"}},
    {"tab": 2, "url": "https://b", "title": "B", "held": {"session": "task-1", "how": "claimed"}},
    {"tab": 3, "url": "https://c", "title": "C", "held": None},
    {"tab": 4, "url": "https://d", "title": "D", "held": {"session": "other", "how": "opened"}},
], "untrusted": True}


class TabVerbs(unittest.TestCase):
    def test_tabs_lists_every_tab(self):
        conn = FakeConn({"tabs.list": TABS})
        code, out, _ = run_cli(["tabs", "--session-id", "task-1"], conn)
        self.assertEqual(code, 0)
        self.assertEqual([t["tab"] for t in json.loads(out)["tabs"]], [1, 2, 3, 4])

    def test_user_tabs_keeps_only_unheld(self):
        conn = FakeConn({"tabs.list": TABS})
        code, out, _ = run_cli(["user-tabs", "--session-id", "task-1"], conn)
        self.assertEqual([t["tab"] for t in json.loads(out)["tabs"]], [3])

    def test_open_tab_passes_url_and_group(self):
        conn = FakeConn({"tabs.open": {"tab": 9, "url": "https://x"}})
        code, _, _ = run_cli(["open-tab", "--session-id", "task-1", "--url", "https://x", "--group", "Task - OBU"],
                             conn)
        self.assertEqual(code, 0)
        self.assertEqual(conn.calls[0][:2], ("tabs.open", {"url": "https://x", "new_tab": False,
                                                           "group": "Task - OBU"}))

    def test_open_tab_new_window_is_refused(self):
        conn = FakeConn()
        code, _, err = run_cli(["open-tab", "--url", "https://x", "--new-window"], conn)
        self.assertEqual(code, 2)
        self.assertIn("new-window", err)
        self.assertEqual(conn.calls, [])

    def test_claim_tab_force_is_refused(self):
        conn = FakeConn()
        code, _, err = run_cli(["claim-tab", "--tab-id", "2", "--force"], conn)
        self.assertEqual(code, 2)
        self.assertIn("held_by_other", err)

    def test_claim_tab(self):
        conn = FakeConn({"tabs.claim": {"tab": 3}})
        code, _, _ = run_cli(["claim-tab", "--tab-id", "3"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(conn.calls[0][:2], ("tabs.claim", {"tab": 3}))

    def test_turn_ended(self):
        conn = FakeConn({"turn.end": {"detached": [1]}})
        code, out, _ = run_cli(["turn-ended"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(conn.methods(), ["turn.end"])

    def test_name_session_joins_words(self):
        conn = FakeConn()
        code, out, _ = run_cli(["name-session", "Task", "-", "OBU"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["name"], "Task - OBU")
        self.assertEqual(conn.calls, [])


class FinalizeTabs(unittest.TestCase):
    def test_closes_opened_releases_claimed_and_kept(self):
        conn = FakeConn({"tabs.list": TABS, "tabs.close": {"closed": True}, "tabs.release": {}})
        code, out, _ = run_cli(["finalize-tabs", "--session-id", "task-1", "--keep", "[]"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"closed": [1], "kept": [2], "errors": []})
        self.assertEqual(conn.calls[1][:2], ("tabs.close", {"tab": 1}))
        self.assertEqual(conn.calls[2][:2], ("tabs.release", {"tab": 2}))

    def test_keep_list_releases_an_opened_tab(self):
        conn = FakeConn({"tabs.list": TABS, "tabs.close": {}, "tabs.release": {}})
        keep = json.dumps([{"tabId": 1, "status": "deliverable"}])
        code, out, _ = run_cli(["finalize-tabs", "--keep", keep], conn)
        self.assertEqual(json.loads(out)["kept"], [1, 2])
        self.assertEqual(json.loads(out)["closed"], [])
        self.assertNotIn("tabs.close", conn.methods())

    def test_never_touches_other_sessions_or_user_tabs(self):
        conn = FakeConn({"tabs.list": TABS, "tabs.close": {}, "tabs.release": {}})
        run_cli(["finalize-tabs"], conn)
        touched = {p.get("tab") for m, p, _ in conn.calls if m.startswith("tabs.") and m != "tabs.list"}
        self.assertEqual(touched, {1, 2})

    def test_close_failure_is_reported_not_raised(self):
        conn = FakeConn({"tabs.list": TABS,
                         "tabs.close": AbuError("dialog_open", "Leave site?", "unknown"),
                         "tabs.release": {}})
        code, out, _ = run_cli(["finalize-tabs"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["errors"][0]["code"], "dialog_open")


class PageVerbs(unittest.TestCase):
    SNAP = ('- button "Send" [ref=e3]\n'
            '- button "Send later" [ref=e4]\n'
            '- link "Next page" [ref=e9] → "/page/2"\n'
            '- text: "Showing 1-50"\n')

    def test_click_by_ref(self):
        conn = FakeConn({"input.click": {"delivered": True}})
        code, _, _ = run_cli(["click", "--tab-id", "5", "--ref", "e3"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(conn.calls[0][:2], ("input.click", {"tab": 5, "ref": "e3", "count": 1}))

    def test_click_by_text_prefers_exact_name(self):
        conn = FakeConn({"page.snapshot": {"snapshot": self.SNAP}, "input.click": {"delivered": True}})
        run_cli(["click", "--tab-id", "5", "--text", "send"], conn)
        self.assertEqual(conn.calls[1][1]["ref"], "e3")

    def test_click_by_partial_text(self):
        conn = FakeConn({"page.snapshot": {"snapshot": self.SNAP}, "input.click": {}})
        run_cli(["click", "--tab-id", "5", "--text", "next"], conn)
        self.assertEqual(conn.calls[1][1]["ref"], "e9")

    def test_click_text_not_found(self):
        conn = FakeConn({"page.snapshot": {"snapshot": self.SNAP}})
        code, _, err = run_cli(["click", "--tab-id", "5", "--text", "Delete"], conn)
        self.assertEqual(code, 1)
        self.assertIn("no clickable element", err)
        self.assertNotIn("input.click", conn.methods())

    def test_click_point_and_double(self):
        conn = FakeConn({"input.click": {}})
        run_cli(["click", "--tab-id", "5", "--x", "10", "--y", "20", "--double"], conn)
        self.assertEqual(conn.calls[0][1], {"tab": 5, "x": 10.0, "y": 20.0, "count": 2})

    def test_click_selector_is_refused(self):
        conn = FakeConn()
        code, _, err = run_cli(["click", "--tab-id", "5", "--selector", ".btn"], conn)
        self.assertEqual(code, 2)
        self.assertIn("CSS selectors", err)

    def test_click_needs_a_target(self):
        conn = FakeConn()
        code, _, err = run_cli(["click", "--tab-id", "5"], conn)
        self.assertEqual(code, 1)
        self.assertIn("needs --ref", err)

    def test_navigate_url_and_action(self):
        conn = FakeConn({"page.navigate": {"url": "u"}})
        run_cli(["navigate", "--tab-id", "5", "--url", "https://x"], conn)
        run_cli(["navigate", "--tab-id", "5", "--action", "back"], conn)
        self.assertEqual(conn.calls[0][1], {"tab": 5, "url": "https://x"})
        self.assertEqual(conn.calls[1][1], {"tab": 5, "action": "back"})

    def test_wait_load_text_uses_page_wait(self):
        conn = FakeConn({"page.wait": {"met": True}})
        run_cli(["wait-load", "--tab-id", "5", "--text", "Inbox", "--seconds", "30"], conn)
        self.assertEqual(conn.calls[0][1], {"tab": 5, "text": "Inbox", "seconds": 30.0})

    def test_wait_load_selector_is_refused(self):
        code, _, _ = run_cli(["wait-load", "--tab-id", "5", "--selector", "#x"], FakeConn())
        self.assertEqual(code, 2)

    def test_page_info_merges_snapshot_and_ready_state(self):
        conn = FakeConn({"page.snapshot": {"url": "u", "title": "t", "snapshot": "s", "loading": False},
                         "page.eval": {"value": {"readyState": "complete", "visibilityState": "hidden"}}})
        code, out, _ = run_cli(["page-info", "--tab-id", "5"], conn)
        data = json.loads(out)
        self.assertEqual(data["readyState"], "complete")
        self.assertEqual(data["visibilityState"], "hidden")
        self.assertEqual(data["title"], "t")

    def test_scroll_direction_and_ref(self):
        conn = FakeConn({"input.scroll": {"moved": True}})
        run_cli(["scroll", "--tab-id", "5", "--direction", "up", "--ref", "e16"], conn)
        self.assertEqual(conn.calls[0][1], {"tab": 5, "direction": "up", "ref": "e16"})

    def test_scroll_selector_and_times_are_refused(self):
        code, _, err = run_cli(["scroll", "--tab-id", "5", "--selector", ".item", "--times", "3"], FakeConn())
        self.assertEqual(code, 2)
        self.assertIn("input.scroll", err)

    def test_screenshot_writes_png(self):
        png = b"\x89PNG fake"
        conn = FakeConn({"page.screenshot": {"data": base64.b64encode(png).decode(), "width": 2, "height": 3,
                                             "mime": "image/png"}})
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / "page.png"
            code, out, _ = run_cli(["screenshot", "--tab-id", "5", "--out", str(target)], conn)
            self.assertEqual(code, 0)
            self.assertEqual(target.read_bytes(), png)
            self.assertEqual(json.loads(out)["path"], str(target))

    def test_snapshot_omits_unset_options(self):
        conn = FakeConn({"page.snapshot": {"snapshot": "", "refs": {}}})
        run_cli(["snapshot", "--tab-id", "5", "-i"], conn)
        self.assertEqual(conn.calls[0][1], {"tab": 5, "interactive": True})

    def test_key_maps_to_press(self):
        conn = FakeConn({"input.press": {}})
        run_cli(["key", "--tab-id", "5", "Enter"], conn)
        self.assertEqual(conn.calls[0][1], {"tab": 5, "keys": "Enter"})


class Gaps(unittest.TestCase):
    def test_raw_cdp_is_refused_with_the_abu_way(self):
        conn = FakeConn()
        code, _, err = run_cli(["cdp", "--tab-id", "5", "--method", "Runtime.evaluate"], conn)
        self.assertEqual(code, 2)
        self.assertIn("obu call --method", err)
        self.assertEqual(conn.calls, [])

    def test_frames_and_history_are_refused(self):
        for verb in ("frames", "history"):
            code, _, err = run_cli([verb, "--tab-id", "5"], FakeConn())
            self.assertEqual(code, 2, verb)
            self.assertIn("not in abu", err)

    def test_call_passes_an_abu_method_through(self):
        conn = FakeConn({"page.eval": {"value": 2}})
        code, out, _ = run_cli(["call", "--method", "page.eval", "--params", '{"tab": 5, "expression": "1+1"}'],
                               conn)
        self.assertEqual(code, 0)
        self.assertEqual(conn.calls[0][1], {"tab": 5, "expression": "1+1"})
        self.assertEqual(json.loads(out), {"value": 2})

    def test_call_params_from_a_file(self):
        conn = FakeConn({"page.eval": {}})
        with tempfile.TemporaryDirectory() as d:
            f = Path(d) / "p.json"
            f.write_text('{"tab": 7, "expression": "2"}')
            run_cli(["call", "--method", "page.eval", "--params", f"@{f}"], conn)
        self.assertEqual(conn.calls[0][1], {"tab": 7, "expression": "2"})

    def test_abu_error_is_json_on_stderr_and_exit_1(self):
        conn = FakeConn({"tabs.list": AbuError("not_connected", "gone", "no")})
        code, out, err = run_cli(["tabs"], conn)
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertEqual(json.loads(err)["error"]["code"], "not_connected")


class Plumbing(unittest.TestCase):
    def test_default_session_and_connection_closed(self):
        seen = {}
        conn = FakeConn({"tabs.list": TABS})
        obu_compat.main(["tabs"], connect_fn=lambda **kw: (seen.update(kw), conn)[1])
        self.assertEqual(seen["session"], "obu-cli")
        self.assertTrue(conn.closed)

    def test_session_and_profile_flags_reach_connect(self):
        seen = {}
        conn = FakeConn({"tabs.list": TABS})
        obu_compat.main(["tabs", "--session-id", "t9", "--browser", "brave", "--profile", "Work"],
                        connect_fn=lambda **kw: (seen.update(kw), conn)[1])
        self.assertEqual((seen["session"], seen["browser"], seen["profile"]), ("t9", "brave", "Work"))

    def test_timeout_units(self):
        self.assertEqual(obu_compat.parse_timeout("10"), 10.0)
        self.assertEqual(obu_compat.parse_timeout("30s"), 30.0)
        self.assertEqual(obu_compat.parse_timeout("2m"), 120.0)
        self.assertEqual(obu_compat.parse_timeout("500ms"), 0.5)

    def test_timeout_reaches_the_call(self):
        conn = FakeConn({"tabs.list": TABS})
        run_cli(["tabs", "--timeout", "30s"], conn)
        self.assertEqual(conn.calls[0][2], 30.0)

    def test_every_verb_in_the_skill_parses(self):
        parser = obu_compat.build_parser()
        for argv in (["ping"], ["info"], ["tabs"], ["user-tabs"], ["turn-ended"], ["name-session", "x"],
                     ["open-tab", "--url", "u"], ["claim-tab", "--tab-id", "1"], ["finalize-tabs"],
                     ["navigate", "--tab-id", "1", "--url", "u"], ["wait-load", "--tab-id", "1"],
                     ["page-info", "--tab-id", "1"], ["click", "--tab-id", "1", "--ref", "e1"],
                     ["scroll", "--tab-id", "1"], ["screenshot", "--tab-id", "1"], ["key", "--tab-id", "1", "Enter"],
                     ["call", "--method", "tabs.list"]):
            with self.subTest(argv=argv):
                parser.parse_args(argv)


if __name__ == "__main__":
    unittest.main()
