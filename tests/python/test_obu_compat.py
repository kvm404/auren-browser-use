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
from unittest import mock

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
    def test_tabs_lists_only_this_sessions_tabs(self):
        conn = FakeConn({"tabs.list": TABS})
        code, out, _ = run_cli(["tabs", "--session-id", "task-1"], conn)
        self.assertEqual(code, 0)
        self.assertEqual([t["tab"] for t in json.loads(out)["tabs"]], [1, 2])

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

    def test_open_tab_without_url_opens_a_blank_new_tab(self):
        conn = FakeConn({"tabs.open": {"tab": 9}})
        code, _, _ = run_cli(["open-tab", "--session-id", "task-1"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(conn.calls[0][:2], ("tabs.open", {"url": "about:blank", "new_tab": True}))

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
        code, _, _ = run_cli(["turn-ended"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(conn.methods(), ["turn.end"])

    def test_name_session_joins_words(self):
        conn = FakeConn()
        code, out, _ = run_cli(["name-session", "Task", "-", "OBU"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["name"], "Task - OBU")
        self.assertEqual(json.loads(out)["applied"], False)
        self.assertEqual(conn.calls, [])

    def test_name_session_accepts_name_flag(self):
        code, out, _ = run_cli(["name-session", "--name", "T"], FakeConn())
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["name"], "T")

    def test_name_session_needs_a_name(self):
        code, _, err = run_cli(["name-session"], FakeConn())
        self.assertEqual(code, 1)
        self.assertIn("needs a name", err)


class FinalizeTabs(unittest.TestCase):
    def test_closes_opened_releases_claimed(self):
        conn = FakeConn({"tabs.list": TABS, "tabs.close": {"closed": True}, "tabs.release": {}})
        code, out, _ = run_cli(["finalize-tabs", "--session-id", "task-1", "--keep", "[]"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"closed": [1], "released": [2], "handoff": [], "errors": []})
        self.assertEqual(conn.calls[1][:2], ("tabs.close", {"tab": 1}))
        self.assertEqual(conn.calls[2][:2], ("tabs.release", {"tab": 2}))

    def test_deliverable_releases_an_opened_tab(self):
        conn = FakeConn({"tabs.list": TABS, "tabs.close": {}, "tabs.release": {}})
        keep = json.dumps([{"tabId": 1, "status": "deliverable"}])
        code, out, _ = run_cli(["finalize-tabs", "--keep", keep], conn)
        self.assertEqual(json.loads(out)["released"], [1, 2])
        self.assertEqual(json.loads(out)["closed"], [])
        self.assertNotIn("tabs.close", conn.methods())

    def test_handoff_keeps_the_hold(self):
        conn = FakeConn({"tabs.list": TABS, "tabs.close": {}, "tabs.release": {}})
        keep = json.dumps([{"tabId": 1, "status": "handoff"}, {"tabId": 2, "status": "deliverable"}])
        code, out, _ = run_cli(["finalize-tabs", "--keep", keep], conn)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), {"closed": [], "released": [2], "handoff": [1], "errors": []})
        released = [p["tab"] for m, p, _ in conn.calls if m == "tabs.release"]
        self.assertEqual(released, [2])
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
        self.assertEqual(json.loads(out)["errors"], [{"tab": 1, "action": "close", "code": "dialog_open",
                                                      "message": "Leave site?"}])

    def test_release_failure_is_reported_and_cleanup_goes_on(self):
        conn = FakeConn({"tabs.list": TABS, "tabs.close": {},
                         "tabs.release": AbuError("not_held", "gone", "no")})
        code, out, _ = run_cli(["finalize-tabs"], conn)
        self.assertEqual(code, 0)
        result = json.loads(out)
        self.assertEqual(result["closed"], [1])
        self.assertEqual(result["errors"][0]["action"], "release")
        self.assertEqual(result["errors"][0]["code"], "not_held")

    def test_bad_keep_is_a_one_line_error(self):
        code, _, err = run_cli(["finalize-tabs", "--keep", "[{bad"], FakeConn({"tabs.list": TABS}))
        self.assertEqual(code, 1)
        self.assertIn("--keep is not readable JSON", err)
        self.assertNotIn("Traceback", err)

    def test_keep_status_must_be_known(self):
        code, _, err = run_cli(["finalize-tabs", "--keep", '[{"tabId": 1, "status": "later"}]'],
                               FakeConn({"tabs.list": TABS}))
        self.assertEqual(code, 1)
        self.assertIn("deliverable or handoff", err)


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

    def test_click_text_with_two_matches_clicks_nothing(self):
        snap = '- button "Delete account" [ref=e1]\n- button "Delete draft" [ref=e2]\n'
        conn = FakeConn({"page.snapshot": {"snapshot": snap}, "input.click": {}})
        code, out, err = run_cli(["click", "--tab-id", "5", "--text", "Delete"], conn)
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertNotIn("input.click", conn.methods())
        error = json.loads(err)["error"]
        self.assertEqual(error["code"], "ambiguous")
        self.assertTrue(error["untrusted"])
        self.assertEqual(error["candidates"], [
            {"index": 0, "role": "button", "name": "Delete account", "ref": "e1"},
            {"index": 1, "role": "button", "name": "Delete draft", "ref": "e2"},
        ])

    def test_click_text_index_picks_one(self):
        snap = '- button "Remove" [ref=e1]\n- button "Remove" [ref=e2]\n'
        conn = FakeConn({"page.snapshot": {"snapshot": snap}, "input.click": {}})
        code, _, _ = run_cli(["click", "--tab-id", "5", "--text", "Remove", "--index", "1"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(conn.calls[1][1]["ref"], "e2")

    def test_click_text_index_out_of_range(self):
        snap = '- button "Remove" [ref=e1]\n- button "Remove" [ref=e2]\n'
        conn = FakeConn({"page.snapshot": {"snapshot": snap}})
        code, _, err = run_cli(["click", "--tab-id", "5", "--text", "Remove", "--index", "5"], conn)
        self.assertEqual(code, 1)
        self.assertIn("out of range", err)
        self.assertNotIn("input.click", conn.methods())

    def test_click_text_matches_quoted_names(self):
        snap = '- button "Say \\"hi\\"" [ref=e5]\n'
        conn = FakeConn({"page.snapshot": {"snapshot": snap}, "input.click": {}})
        code, _, _ = run_cli(["click", "--tab-id", "5", "--text", 'Say "hi"'], conn)
        self.assertEqual(code, 0)
        self.assertEqual(conn.calls[1][1]["ref"], "e5")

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

    def test_wait_load_text_not_met_exits_1(self):
        conn = FakeConn({"page.wait": {"met": False, "untrusted": True}})
        code, _, err = run_cli(["wait-load", "--tab-id", "5", "--text", "Inbox", "--seconds", "1"], conn)
        self.assertEqual(code, 1)
        self.assertIn("did not appear", err)

    def test_wait_load_without_text_waits_until_loaded(self):
        conn = FakeConn({"page.snapshot": [{"loading": True}, {"loading": False, "url": "u", "title": "t"}]})
        with mock.patch.object(obu_compat.time, "sleep") as sleep:
            code, out, _ = run_cli(["wait-load", "--tab-id", "5"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(conn.methods(), ["page.snapshot", "page.snapshot"])
        sleep.assert_called_once()
        self.assertTrue(json.loads(out)["untrusted"])

    def test_wait_load_timeout_while_loading_exits_1(self):
        conn = FakeConn({"page.snapshot": {"loading": True}})
        with mock.patch.object(obu_compat.time, "sleep"):
            code, _, err = run_cli(["wait-load", "--tab-id", "5", "--seconds", "0"], conn)
        self.assertEqual(code, 1)
        self.assertIn("still loading", err)

    def test_wait_load_domcontentloaded_is_refused(self):
        code, _, err = run_cli(["wait-load", "--tab-id", "5", "--state", "domcontentloaded"], FakeConn())
        self.assertEqual(code, 2)
        self.assertIn("domcontentloaded", err)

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
        self.assertTrue(data["untrusted"])

    def test_page_info_frame_is_refused(self):
        code, _, err = run_cli(["page-info", "--tab-id", "5", "--frame", "1"], FakeConn())
        self.assertEqual(code, 2)
        self.assertIn("top page only", err)

    def test_scroll_direction_and_ref(self):
        conn = FakeConn({"input.scroll": {"moved": True}})
        run_cli(["scroll", "--tab-id", "5", "--direction", "up", "--ref", "e16"], conn)
        self.assertEqual(conn.calls[0][1], {"tab": 5, "direction": "up", "ref": "e16"})

    def test_scroll_times_repeats_the_step(self):
        conn = FakeConn({"input.scroll": {"moved": True}})
        code, out, _ = run_cli(["scroll", "--tab-id", "5", "--times", "3", "--wait-ms", "0"], conn)
        self.assertEqual(code, 0)
        self.assertEqual(conn.methods(), ["input.scroll"] * 3)
        self.assertEqual(len(json.loads(out)["steps"]), 3)

    def test_scroll_pixels_sign_picks_direction_and_viewport_amount(self):
        conn = FakeConn({"page.eval": {"value": 1000}, "input.scroll": {"moved": True}})
        run_cli(["scroll", "--tab-id", "5", "--pixels", "-2000"], conn)
        self.assertEqual(conn.calls[1][1], {"tab": 5, "direction": "up", "amount": 2.0})

    def test_scroll_pixels_against_direction_is_refused(self):
        code, _, err = run_cli(["scroll", "--tab-id", "5", "--pixels", "500", "--direction", "up"], FakeConn())
        self.assertEqual(code, 1)
        self.assertIn("--pixels 500 scrolls down", err)

    def test_scroll_until_count_and_selector_are_refused(self):
        for extra in (["--until-count", "5"], ["--selector", ".item"]):
            code, _, err = run_cli(["scroll", "--tab-id", "5", *extra], FakeConn())
            self.assertEqual(code, 2, extra)
            self.assertIn("not in abu", err)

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

    def test_screenshot_format_and_quality_pass_through(self):
        conn = FakeConn({"page.screenshot": {"data": base64.b64encode(b"x").decode()}})
        with tempfile.TemporaryDirectory() as d:
            run_cli(["screenshot", "--tab-id", "5", "--format", "jpeg", "--quality", "80",
                     "--out", str(Path(d) / "p.jpg")], conn)
        self.assertEqual(conn.calls[0][1], {"tab": 5, "labels": False, "format": "jpeg", "quality": 80})

    def test_snapshot_omits_unset_options(self):
        conn = FakeConn({"page.snapshot": {"snapshot": "", "refs": {}}})
        run_cli(["snapshot", "--tab-id", "5", "-i"], conn)
        self.assertEqual(conn.calls[0][1], {"tab": 5, "interactive": True})

    def test_key_maps_to_press(self):
        conn = FakeConn({"input.press": {}})
        run_cli(["key", "--tab-id", "5", "Enter"], conn)
        self.assertEqual(conn.calls[0][1], {"tab": 5, "keys": "Enter"})

    def test_key_translates_chords_to_abu_names(self):
        conn = FakeConn({"input.press": {}})
        code, _, _ = run_cli(["key", "--tab-id", "5", "--keys", "ctrl+h enter shift+Tab"], conn)
        self.assertEqual(code, 0)
        self.assertEqual([p["keys"] for _, p, _ in conn.calls],
                         ["Control+h", "Enter", "Shift+Tab"])

    def test_key_unknown_modifier_is_an_error(self):
        conn = FakeConn({"input.press": {}})
        code, _, err = run_cli(["key", "--tab-id", "5", "hyper+h"], conn)
        self.assertEqual(code, 1)
        self.assertIn("unknown modifier", err)
        self.assertEqual(conn.calls, [])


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

    def test_run_is_refused(self):
        code, _, err = run_cli(["run", "plan.json"], FakeConn())
        self.assertEqual(code, 2)
        self.assertIn("plan runner", err)

    def test_profiles_lists_the_connected_hosts(self):
        host = mock.Mock(key="brave-Default", browser="brave", browser_name="Brave", profile_dir="Default",
                         profile_name="Snehit", email="", label=lambda: "Brave, Snehit")
        with mock.patch.object(obu_compat, "connections", return_value=[host]):
            code, out, _ = run_cli(["profiles"], FakeConn())
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)[0]["key"], "brave-Default")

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

    def test_bad_params_json_is_a_one_line_error(self):
        code, _, err = run_cli(["call", "--method", "page.eval", "--params", "{nope"], FakeConn())
        self.assertEqual(code, 1)
        self.assertIn("--params is not readable JSON", err)
        self.assertNotIn("Traceback", err)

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
        with contextlib.redirect_stdout(io.StringIO()):
            obu_compat.main(["tabs"], connect_fn=lambda **kw: (seen.update(kw), conn)[1])
        self.assertEqual(seen["session"], "obu-cli")
        self.assertTrue(conn.closed)

    def test_session_and_profile_flags_reach_connect(self):
        seen = {}
        conn = FakeConn({"tabs.list": TABS})
        with contextlib.redirect_stdout(io.StringIO()):
            obu_compat.main(["tabs", "--session-id", "t9", "--browser", "brave", "--profile", "Work"],
                            connect_fn=lambda **kw: (seen.update(kw), conn)[1])
        self.assertEqual((seen["session"], seen["browser"], seen["profile"]), ("t9", "brave", "Work"))

    def test_timeout_units(self):
        self.assertEqual(obu_compat.parse_timeout("10"), 10.0)
        self.assertEqual(obu_compat.parse_timeout("30s"), 30.0)
        self.assertEqual(obu_compat.parse_timeout("2m"), 120.0)
        self.assertEqual(obu_compat.parse_timeout("500ms"), 0.5)
        self.assertEqual(obu_compat.parse_timeout("1m30s"), 90.0)

    def test_bad_timeout_is_refused(self):
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            obu_compat.build_parser().parse_args(["tabs", "--timeout", "soon"])

    def test_timeout_reaches_the_call(self):
        conn = FakeConn({"tabs.list": TABS})
        run_cli(["tabs", "--timeout", "1m30s"], conn)
        self.assertEqual(conn.calls[0][2], 90.0)

    def test_every_verb_in_the_skill_parses(self):
        parser = obu_compat.build_parser()
        for argv in (["ping"], ["info"], ["profiles"], ["tabs"], ["user-tabs"], ["turn-ended"],
                     ["name-session", "x"], ["name-session", "--name", "T"],
                     ["open-tab"], ["open-tab", "--url", "u"], ["claim-tab", "--tab-id", "1"],
                     ["finalize-tabs"], ["finalize-tabs", "--keep", '[{"tabId": 1, "status": "handoff"}]'],
                     ["navigate", "--tab-id", "1", "--url", "u"], ["wait-load", "--tab-id", "1"],
                     ["wait-load", "--tab-id", "1", "--state", "load"],
                     ["page-info", "--tab-id", "1"], ["click", "--tab-id", "1", "--ref", "e1"],
                     ["click", "--tab-id", "1", "--text", "Delete", "--index", "1"],
                     ["scroll", "--tab-id", "1"], ["scroll", "--tab-id", "1", "--times", "3", "--pixels", "-2000"],
                     ["screenshot", "--tab-id", "1"], ["screenshot", "--tab-id", "1", "--format", "jpeg"],
                     ["key", "--tab-id", "1", "Enter"], ["key", "--tab-id", "1", "--keys", "ctrl+h"],
                     ["call", "--method", "tabs.list"]):
            with self.subTest(argv=argv):
                parser.parse_args(argv)


if __name__ == "__main__":
    unittest.main()
