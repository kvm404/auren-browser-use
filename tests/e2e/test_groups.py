"""Tab groups: an agent's tabs sit in a Chrome tab group named for its job, and `open` reuses a tab already
showing the page instead of opening a duplicate. The truth (group, title, colour, tab count) is read from
chrome.tabs / chrome.tabGroups in the extension's service worker, not from abu's own answers."""

import json
import shutil
import subprocess
import threading
import time
import unittest
from pathlib import Path

from harness import ABU, EXT_ID, Browser
from test_page import ref
from test_tabs import wait_event

HERE = Path(__file__).parent
NODE = shutil.which("node")
COLORS = {"grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"}


@unittest.skipUnless(NODE, "needs node")
class Groups(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.b = Browser(args=("--remote-debugging-port=0",)).__enter__()
        cls.c = cls.b.c

    @classmethod
    def tearDownClass(cls):
        cls.b.__exit__(None, None, None)

    def sw(self, expression: str):
        r = subprocess.run([NODE, str(HERE / "sw.mjs"), str(self.b.udd), EXT_ID, expression],
                           capture_output=True, text=True, timeout=30)
        if r.returncode:
            raise AssertionError(f"sw.mjs failed: {r.stderr.strip()}")
        return json.loads(r.stdout)

    def truth(self, tab: int) -> dict:
        """The tab's real group: {"group": id or -1, "window", "title", "color"}."""
        return self.sw(f"""(async () => {{
            const t = await chrome.tabs.get({tab});
            const g = t.groupId >= 0 ? await chrome.tabGroups.get(t.groupId) : null;
            return {{ group: t.groupId, window: t.windowId, title: g && g.title, color: g && g.color }};
        }})()""")

    def tab_ids(self) -> set[int]:
        return set(self.sw("chrome.tabs.query({}).then((ts) => ts.map((t) => t.id))"))

    def user_tab(self, url: str) -> int:
        """A tab the user opened (nobody holds it), loaded."""
        tab = self.sw(f"chrome.tabs.create({{ url: {json.dumps(url)}, active: false }}).then((t) => t.id)")
        self.addCleanup(self.sw, f"chrome.tabs.remove({tab}).catch(() => 0)")
        self.until(lambda: self.sw(f"chrome.tabs.get({tab}).then((t) => t.status)") == "complete", "user tab loaded")
        return tab

    def open(self, url: str, **params) -> dict:
        r = self.c.call("tabs.open", url=url, **params)
        self.addCleanup(self.sw, f"chrome.tabs.remove({r['tab']}).catch(() => 0)")
        return r

    def until(self, test, what: str, timeout: float = 10):
        end = time.monotonic() + timeout
        while not test():
            if time.monotonic() > end:
                raise AssertionError(f"timed out waiting for: {what}")
            time.sleep(0.15)

    def held(self) -> dict[int, dict | None]:
        return {t["tab"]: t["held"] for t in self.c.call("tabs.list")["tabs"]}

    def test_open_groups_by_title_with_one_of_the_nine_colours(self):
        a = self.open(self.b.url("blank.html?g=a"), group="  flight search  ")
        self.assertEqual(a["group"]["title"], "flight search")          # trimmed
        self.assertIn(a["group"]["color"], COLORS)
        ta = self.truth(a["tab"])
        self.assertGreaterEqual(ta["group"], 0)
        self.assertEqual((ta["title"], ta["color"]), ("flight search", a["group"]["color"]))

        same = self.open(self.b.url("blank.html?g=b"), group="flight search")
        self.assertEqual(self.truth(same["tab"])["group"], ta["group"], "same title: same group")
        self.assertEqual(same["group"], a["group"])

        used = set(self.sw(f"chrome.tabGroups.query({{ windowId: {ta['window']} }}).then((gs) => gs.map((g) => g.color))"))
        other = self.open(self.b.url("blank.html?g=c"), group="hotel search")
        to = self.truth(other["tab"])
        self.assertNotEqual(to["group"], ta["group"], "different title: different group")
        self.assertEqual(to["title"], "hotel search")
        self.assertIn(to["color"], COLORS)
        if len(used) < len(COLORS):
            self.assertNotIn(to["color"], used, "a new group takes a colour no other group in the window uses")

        long = self.open(self.b.url("blank.html?g=d"), group="x" * 40)
        self.assertEqual(self.truth(long["tab"])["title"], "x" * 30)

    def test_default_title_is_the_session_name(self):
        r = self.open(self.b.url("blank.html?d=e2e"))
        self.assertEqual(self.truth(r["tab"])["title"], "e2e")
        codex = self.b.new_connection("codex-1a2b3c4d")
        self.addCleanup(codex.close)
        r = codex.call("tabs.open", url=self.b.url("blank.html?d=codex"))
        self.addCleanup(self.sw, f"chrome.tabs.remove({r['tab']}).catch(() => 0)")
        self.assertEqual(r["group"]["title"], "codex")
        self.assertEqual(self.truth(r["tab"])["title"], "codex")

    def users_group(self, tab: int, title: str) -> int:
        return self.sw(f"""(async () => {{
            const g = await chrome.tabs.group({{ tabIds: [{tab}] }});
            await chrome.tabGroups.update(g, {{ title: {json.dumps(title)} }});
            return g; }})()""")

    def assert_kept(self, result: dict, tab: int, group: int):
        t = self.truth(tab)
        self.assertEqual(t["group"], group, "still in the user's group")
        self.assertEqual(result["group"], {"title": t["title"], "color": t["color"]}, "and the result says which")

    def test_claim_moves_a_tab_into_the_group(self):
        loose = self.user_tab(self.b.url("blank.html?c=loose"))
        self.assertEqual(self.truth(loose)["group"], -1)
        r = self.c.call("tabs.claim", tab=loose, group="claim test")
        self.assertEqual(r["group"]["title"], "claim test")
        self.assertEqual(self.truth(loose)["title"], "claim test")

        # a held tab claimed again under another title moves to that group
        self.c.call("tabs.claim", tab=loose, group="claim other")
        self.assertEqual(self.truth(loose)["title"], "claim other")
        self.c.call("tabs.release", tab=loose)
        self.assertEqual(self.truth(loose)["title"], "claim other", "releasing never ungroups")

    def test_a_tab_in_the_users_own_group_stays_there(self):
        claimed = self.user_tab(self.b.url("blank.html?u=claim"))
        users = self.users_group(claimed, "my reading")
        for params in ({}, {"group": "claim test"}):                    # claimed, then again by another title
            self.assert_kept(self.c.call("tabs.claim", tab=claimed, **params), claimed, users)
        self.c.call("tabs.release", tab=claimed)

        url = self.b.url("blank.html?u=reuse")
        reused = self.user_tab(url)
        users = self.users_group(reused, "my shopping")
        r = self.c.call("tabs.open", url=url, group="claim test", claim=True)
        self.assertEqual((r["tab"], r.get("reused")), (reused, "claimed"))
        self.assert_kept(r, reused, users)
        self.c.call("tabs.release", tab=reused)

        # a tab of the agent's that the user moved into their own group is theirs to place
        opened = self.open(self.b.url("blank.html?u=moved"), group="held job", new_tab=True)["tab"]
        users = self.users_group(opened, "kept by me")
        self.assert_kept(self.c.call("tabs.claim", tab=opened, group="elsewhere"), opened, users)
        # a new tab never starts in the user's group, even right after it
        r = self.open(self.b.url("blank.html?u=fresh"), group="held job", new_tab=True)
        self.assertEqual(self.truth(r["tab"])["title"], "held job")

    def test_a_link_opened_from_a_users_group_stays_in_it(self):
        opener = self.user_tab(self.b.url("newtab.html?theirs"))
        users = self.users_group(opener, "my links")
        self.c.call("tabs.claim", tab=opener)
        snap = self.c.call("page.snapshot", tab=opener)["snapshot"]
        self.c.call("input.click", tab=opener, ref=ref(snap, "link", "New tab"))
        while True:
            e = wait_event(self.c, "tab.opened")
            if e["params"].get("opener") == opener:
                break
        new = e["params"]["tab"]
        self.addCleanup(self.sw, f"chrome.tabs.remove({new}).catch(() => 0)")
        time.sleep(1)                                                   # grouping, if it were going to happen
        self.assertEqual(self.truth(new)["group"], users)
        self.c.call("tabs.release", tab=opener)

    def test_open_returns_the_tab_already_held_without_reloading_it(self):
        url = self.b.url("blank.html?r=held")
        first = self.open(url, group="reuse")
        self.until(lambda: self.c.call("page.eval", tab=first["tab"], expression="document.readyState")["value"] == "complete", "loaded")
        self.c.call("page.eval", tab=first["tab"], expression="window.marker = 7; 1")
        before = self.tab_ids()
        for again in (url, url.replace("http://", "HTTP://")):
            r = self.c.call("tabs.open", url=again, group="reuse")
            self.assertEqual((r["tab"], r.get("reused")), (first["tab"], "held"), again)
            self.assertEqual(r["group"], first["group"])
        self.assertEqual(self.tab_ids(), before, "no new tab")
        self.assertEqual(self.c.call("page.eval", tab=first["tab"], expression="window.marker")["value"], 7, "not reloaded")

    def test_another_fragment_is_another_page(self):
        url = self.b.url("blank.html?r=hash")
        inbox = self.open(url + "#inbox")
        sent = self.open(url + "#sent")
        self.assertNotEqual(sent["tab"], inbox["tab"], "a hash-routed app shows another view")
        self.assertTrue(sent["url"].endswith("#sent"))
        again = self.open(url + "#inbox")
        self.assertEqual((again["tab"], again.get("reused")), (inbox["tab"], "held"))

    def test_open_leaves_the_users_tab_alone_unless_claim_is_asked(self):
        url = self.b.url("blank.html?r=theirs")
        tab = self.user_tab(url)
        r = self.open(url)                                          # as Auren calls it: just the url
        self.assertNotEqual(r["tab"], tab)
        self.assertNotIn("reused", r)
        self.assertIsNone(self.held()[tab])
        self.assertEqual(self.truth(tab)["group"], -1, "not regrouped")
        again = self.c.call("tabs.open", url=url)                   # its own tab is still reused
        self.assertEqual((again["tab"], again.get("reused")), (r["tab"], "held"))

    def test_open_new_window_makes_a_window_of_its_own(self):
        here = self.open(self.b.url("blank.html?r=here"), new_tab=True)
        self.assertIs(here["new_window"], False)
        url = self.b.url("blank.html?r=apart")
        r = self.open(url, new_window=True, group=False)
        self.assertIs(r["new_window"], True)
        self.assertNotEqual(self.truth(r["tab"])["window"], self.truth(here["tab"])["window"])
        again = self.c.call("tabs.open", url=url, new_window=True)
        self.assertEqual((again["tab"], again["new_window"]), (r["tab"], False), "reuse comes first")

    def test_open_claims_an_unheld_tab_already_showing_the_url(self):
        url = self.b.url("blank.html?r=user")
        tab = self.user_tab(url)
        before = self.tab_ids()
        r = self.c.call("tabs.open", url=url, group="from user", claim=True)
        self.assertEqual((r["tab"], r.get("reused")), (tab, "claimed"))
        self.assertEqual(self.tab_ids(), before, "no new tab")
        self.assertEqual(self.held()[tab], {"session": "e2e", "how": "claimed"})
        self.assertEqual(self.truth(tab)["title"], "from user")
        self.c.call("tabs.release", tab=tab)

    def test_a_reused_tab_let_go_of_is_not_brought_to_the_front_afterwards(self):
        front = self.user_tab(self.b.url("blank.html?r=front"))
        url = self.b.url("slow?r=front")                    # nothing for 2 s: open() is still waiting for the load
        tab = self.sw(f"chrome.tabs.create({{ url: {json.dumps(url)}, active: false }}).then((t) => t.id)")
        self.addCleanup(self.sw, f"chrome.tabs.remove({tab}).catch(() => 0)")
        opener = self.b.new_connection("e2e")
        self.addCleanup(opener.close)
        r: dict = {}
        opening = threading.Thread(target=lambda: r.update(opener.call("tabs.open", url=url, claim=True, active=True)))
        opening.start()
        self.until(lambda: self.held()[tab], "claimed")
        self.c.call("tabs.release", tab=tab)
        self.sw(f"chrome.tabs.update({front}, {{ active: true }}).then(() => 1)")        # the user moves on
        opening.join()
        self.assertEqual(r["reused"], "claimed")
        self.assertTrue(self.sw(f"chrome.tabs.get({front}).then((t) => t.active)"), "the user's tab stays in front")

    def test_a_tab_another_session_holds_is_left_alone(self):
        url = self.b.url("blank.html?r=other")
        other = self.b.new_connection("other")
        self.addCleanup(other.close)
        theirs = other.call("tabs.open", url=url)["tab"]
        self.addCleanup(self.sw, f"chrome.tabs.remove({theirs}).catch(() => 0)")
        r = self.open(url, claim=True)
        self.assertNotEqual(r["tab"], theirs)
        self.assertNotIn("reused", r)
        self.assertEqual(self.held()[theirs]["session"], "other")

    def test_new_tab_forces_a_fresh_tab(self):
        url = self.b.url("blank.html?r=fresh")
        first = self.open(url)
        r = self.open(url, new_tab=True)
        self.assertNotEqual(r["tab"], first["tab"])
        self.assertNotIn("reused", r)
        self.assertEqual(self.truth(r["tab"])["group"], self.truth(first["tab"])["group"])

    def test_a_link_opened_in_a_new_tab_joins_the_openers_group(self):
        opener = self.open(self.b.url("newtab.html?links"), group="links", new_tab=True)["tab"]
        self.until(lambda: self.c.call("page.eval", tab=opener, expression="document.readyState")["value"] == "complete", "loaded")
        snap = self.c.call("page.snapshot", tab=opener)["snapshot"]
        self.c.call("input.click", tab=opener, ref=ref(snap, "link", "New tab"))
        while True:
            e = wait_event(self.c, "tab.opened")
            if e["params"].get("opener") == opener:
                break
        new = e["params"]["tab"]
        self.addCleanup(self.sw, f"chrome.tabs.remove({new}).catch(() => 0)")
        group = self.truth(opener)["group"]
        self.until(lambda: self.truth(new)["group"] == group, "the new tab in the opener's group")
        self.assertEqual(self.truth(new)["title"], "links")

    def test_a_redirected_page_is_found_by_the_url_it_was_opened_with(self):
        first = self.open(self.b.url("to-landed?r=1"))
        self.assertIn("landed", first["url"])
        before = self.tab_ids()
        for _ in range(2):
            r = self.c.call("tabs.open", url=self.b.url("to-landed?r=1"))
            self.assertEqual((r["tab"], r.get("reused")), (first["tab"], "held"))
        self.assertEqual(self.tab_ids(), before, "no new tab")

    def test_a_tab_that_moved_on_is_not_reused_for_the_url_it_was_opened_with(self):
        for asked, moved in (("blank.html?m=a", "blank.html?m=b"), ("to-landed?m=redirected", "blank.html?m=c")):
            first = self.open(self.b.url(asked))
            self.c.call("page.navigate", tab=first["tab"], url=self.b.url(moved))
            r = self.open(self.b.url(asked))
            self.assertNotEqual(r["tab"], first["tab"], asked)
            self.assertNotIn("reused", r)

    def test_a_tab_on_chromes_error_page_is_reloaded_when_reused(self):
        import functools, http.server, socket, threading
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        s.close()
        url = f"http://127.0.0.1:{port}/blank.html"
        first = self.open(url)
        self.assertIn("net_error", first)
        class Quiet(http.server.SimpleHTTPRequestHandler):
            def log_message(self, *a):
                pass
        handler = functools.partial(Quiet, directory=str(HERE / "pages"))
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        r = self.c.call("tabs.open", url=url)
        self.assertEqual((r["tab"], r.get("reused")), (first["tab"], "held"))
        self.assertNotIn("net_error", r)
        self.assertNotIn("loading", r)
        self.assertEqual(self.c.call("page.eval", tab=r["tab"], expression="location.href")["value"], url)
        self.assertTrue(self.c.call("page.eval", tab=r["tab"], expression="!!document.body")["value"])

    def test_a_tab_the_session_let_go_of_is_not_claimed_again_by_open(self):
        url = self.b.url("blank.html?r=letgo")
        first = self.open(url)
        self.c.call("tabs.release", tab=first["tab"])
        r = self.open(url, claim=True)
        self.assertNotEqual(r["tab"], first["tab"], "released: open makes a new tab")
        self.assertNotIn("reused", r)
        self.assertIsNone(self.held()[first["tab"]])
        self.c.call("tabs.claim", tab=first["tab"])                     # an explicit claim still works
        self.assertEqual(self.held()[first["tab"]]["session"], "e2e")
        self.c.call("tabs.release", tab=first["tab"])

    def test_a_pinned_tab_is_claimed_but_stays_pinned(self):
        tab = self.user_tab(self.b.url("blank.html?r=pinned"))
        self.sw(f"chrome.tabs.update({tab}, {{ pinned: true }}).then(() => 1)")
        r = self.c.call("tabs.open", url=self.b.url("blank.html?r=pinned"), group="pins", claim=True)
        self.assertEqual((r["tab"], r.get("reused")), (tab, "claimed"))
        self.assertIsNone(r["group"])
        self.assertTrue(self.sw(f"chrome.tabs.get({tab}).then((t) => t.pinned)"), "still pinned")
        self.c.call("tabs.release", tab=tab)

    def test_titles_like___proto___stay_per_session(self):
        other = self.b.new_connection("other-proto")
        self.addCleanup(other.close)
        a = self.open(self.b.url("blank.html?p=a"), group="__proto__", new_tab=True)
        b = other.call("tabs.open", url=self.b.url("blank.html?p=b"), group="fresh title", new_tab=True)
        self.addCleanup(self.sw, f"chrome.tabs.remove({b['tab']}).catch(() => 0)")
        self.assertNotEqual(self.truth(a["tab"])["group"], self.truth(b["tab"])["group"])
        self.assertEqual(self.truth(b["tab"])["title"], "fresh title")
        self.assertEqual(self.truth(a["tab"])["title"], "__proto__")

    def test_a_group_with_the_title_already_in_the_window_is_joined(self):
        a = self.open(self.b.url("blank.html?j=a"), group="shared job", new_tab=True)
        later = self.b.new_connection("claude-code-0badf00d")              # the next run of an agent
        self.addCleanup(later.close)
        b = later.call("tabs.open", url=self.b.url("blank.html?j=b"), group="shared job", new_tab=True)
        self.addCleanup(self.sw, f"chrome.tabs.remove({b['tab']}).catch(() => 0)")
        self.assertEqual(self.truth(b["tab"])["group"], self.truth(a["tab"])["group"], "joined, not duplicated")
        self.assertEqual(b["group"], a["group"])
        c = later.call("tabs.open", url=self.b.url("blank.html?j=c"), group="another job", new_tab=True)
        self.addCleanup(self.sw, f"chrome.tabs.remove({c['tab']}).catch(() => 0)")
        self.assertNotEqual(self.truth(c["tab"])["group"], self.truth(a["tab"])["group"], "no such group: a new one")

    def test_tabs_stay_open_and_grouped_after_the_session_ends(self):
        p = subprocess.Popen([str(ABU), "mcp"], env=self.b.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, text=True)
        n = iter(range(1, 1000))

        def ask(method, params):
            p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": next(n), "method": method, "params": params}) + "\n")
            p.stdin.flush()
            return json.loads(p.stdout.readline())

        try:
            init = ask("initialize", {"protocolVersion": "2025-06-18", "clientInfo": {"name": "Claude Code"}})
            self.assertIn("group", init["result"]["instructions"])
            r = ask("tools/call", {"name": "open", "arguments": {"url": self.b.url("blank.html?end")}})["result"]
            self.assertFalse(r.get("isError"), r)
            tab = next(t for t, h in self.held().items() if h and h["session"].startswith("claude-code-"))
            self.addCleanup(self.sw, f"chrome.tabs.remove({tab}).catch(() => 0)")
            self.assertEqual(self.truth(tab)["title"], "claude-code")
            p.stdin.close()
            p.wait(timeout=10)
            self.until(lambda: self.held().get(tab, "gone") is None, "the session's hold let go", timeout=30)
            self.assertIn(tab, self.tab_ids(), "still open")
            self.assertEqual(self.truth(tab)["title"], "claude-code", "still grouped")
            self.c.call("tabs.claim", tab=tab, group="next job")        # still abu's group, not one of the user's
            self.assertEqual(self.truth(tab)["title"], "next job")
            self.c.call("tabs.release", tab=tab)
        finally:
            if p.poll() is None:
                p.stdin.close()
                p.wait(timeout=10)
            p.stdout.close()

    def test_no_group_leaves_opened_and_claimed_tabs_ungrouped(self):
        opened = self.open(self.b.url("blank.html?ng=1"), group=False, new_tab=True)
        self.assertIsNone(opened["group"])
        self.assertEqual(self.truth(opened["tab"])["group"], -1)

        user_tab = self.user_tab(self.b.url("blank.html?ng=2"))
        claimed = self.c.call("tabs.claim", tab=user_tab, group=False)
        self.assertIsNone(claimed["group"])
        self.assertEqual(self.truth(user_tab)["group"], -1)

        p = subprocess.Popen([str(ABU), "mcp", "--no-group"], env=self.b.env, stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        n = iter(range(1, 1000))

        def ask(method, params):
            p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": next(n), "method": method, "params": params}) + "\n")
            p.stdin.flush()
            return json.loads(p.stdout.readline())

        try:
            init = ask("initialize", {"protocolVersion": "2025-06-18", "clientInfo": {"name": "Auren"}})
            self.assertNotIn("Pass `group`", init["result"]["instructions"])
            r = ask("tools/call", {"name": "open", "arguments": {"url": self.b.url("blank.html?ng=3"), "new_tab": True}})["result"]
            self.assertFalse(r.get("isError"), r)
            tab = next(t for t, h in self.held().items() if h and h["session"].startswith("auren-"))
            self.addCleanup(self.sw, f"chrome.tabs.remove({tab}).catch(() => 0)")
            self.assertEqual(self.truth(tab)["group"], -1, "auren mcp --no-group leaves tab ungrouped")
        finally:
            if p.poll() is None:
                p.stdin.close()
                p.wait(timeout=10)
            p.stdout.close()


if __name__ == "__main__":
    unittest.main()
