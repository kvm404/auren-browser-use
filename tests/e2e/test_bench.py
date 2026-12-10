"""Findings of the ABU vs OBU bench (browser-use-bench REPORT.md), each checked against what the page received."""

import json
import queue
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

from harness import ABU, FIXTURES, Browser, abu_client
from test_page import ref


class Bench(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.b = Browser().__enter__()
        cls.c = cls.b.c

    @classmethod
    def tearDownClass(cls):
        cls.b.__exit__(None, None, None)

    def open(self, page: str, **snap) -> tuple[int, dict]:
        tab = self.c.call("tabs.open", url=self.b.url(page), new_tab=True)["tab"]
        self.addCleanup(lambda: self.c.call("tabs.close", tab=tab))
        return tab, self.c.call("page.snapshot", tab=tab, **snap)

    def log(self, tab: int) -> list:
        return self.c.call("page.eval", tab=tab, expression="log")["value"]

    def test_open_and_snapshot_wait_for_a_loading_page(self):
        r = self.c.call("tabs.open", url=self.b.url("slow"))          # the server answers after 2 s
        tab = r["tab"]
        self.addCleanup(lambda: self.c.call("tabs.close", tab=tab))
        self.assertEqual((r["title"], r.get("loading")), ("Slow page", None))
        self.c.call("page.eval", tab=tab, expression="setTimeout(() => location.href = '/slow?again', 300); 1")   # eval doesn't settle
        time.sleep(0.8)                                                    # the 2 s answer is still to come
        s = self.c.call("page.snapshot", tab=tab)
        self.assertIn('button "Slow button"', s["snapshot"])
        self.assertNotIn("loading", s)
        self.assertTrue(s["url"].endswith("/slow?again"))

    def test_long_text_keeps_its_length(self):
        tab, _ = self.open("blank.html")
        self.c.call("page.eval", tab=tab, expression="document.body.innerHTML = '<p id=p>' + 'x'.repeat(400) + '</p>'; 1")
        before = self.c.call("page.snapshot", tab=tab)
        self.assertIn("(400 characters)", before["snapshot"])
        self.c.call("page.eval", tab=tab, expression="document.getElementById('p').textContent += 'y'; 1")
        r = self.c.call("input.scroll", tab=tab, direction="down")
        self.assertIn(r["observation"]["kind"], ("diff", "full"))
        self.assertIn("(401 characters)", r["observation"]["text"])

    def test_labels_are_counted_and_cover_no_other_element(self):
        tab, s = self.open("buttons.html")
        shot = self.c.call("page.screenshot", tab=tab, labels=True)
        self.assertGreater(shot["labeled"], 10)
        self.assertNotIn("note", shot)
        tab2 = self.c.call("tabs.open", url=self.b.url("blank.html"), new_tab=True)["tab"]
        self.addCleanup(lambda: self.c.call("tabs.close", tab=tab2))
        shot = self.c.call("page.screenshot", tab=tab2, labels=True)          # no snapshot of it yet
        self.assertEqual(shot["labeled"], 0)
        self.assertIn("snapshot", shot["note"])

    def test_downloads_are_only_the_agents(self):
        # The user's own: it starts while abu holds no tab.
        mine = self.c.call("tabs.open", url=self.b.url("blank.html"), new_tab=True)["tab"]
        self.c.call("page.eval", tab=mine, expression="setTimeout(() => location.href = '/download?mine=user', 1000); 1")
        self.c.call("tabs.release", tab=mine)
        time.sleep(3)
        self.assertTrue(list((self.b.dir / "home").rglob("file*.bin")))
        tab, s = self.open("blank.html")
        self.c.call("page.eval", tab=tab, expression="document.body.innerHTML = '<a href=/download?token=secret>Get</a>'; 1")
        r = self.c.call("input.click", tab=tab, ref=ref(self.c.call("page.snapshot", tab=tab)["snapshot"], "link", "Get"), expect_download=True)
        self.assertEqual(r["download"]["state"], "complete")
        listed = self.c.call("downloads.list")["downloads"]
        self.assertEqual([d["id"] for d in listed], [r["download"]["id"]])
        self.assertTrue(listed[0]["url"].endswith("/download?…"), listed[0]["url"])

    def test_closed_shadow_root_and_native_fields(self):
        tab, s = self.open("widgets.html", interactive=True)
        text = s["snapshot"]
        self.c.call("input.click", tab=tab, ref=ref(text, "button", "closed shadow button"))
        self.assertIn("closed:true", self.log(tab))
        # the guard still sees inside the closed root: a press that lands on something else there is stopped
        e = self.fails("not_hit", "input.click", tab=tab, ref=ref(text, "button", "swap button"))
        self.assertEqual(e.applied, "unknown")
        self.assertFalse([x for x in self.log(tab) if x.startswith("swap")])    # not even the host's capture handler

        # one line per date, time or colour field, no doubled names from Chrome's own parts inside
        self.assertNotRegex(text, r'"(\w+) \1"')
        for role, name, value in (("Date", "Birthday", "2024-12-25"), ("InputTime", "Alarm", "13:45"),
                                  ("ColorWell", "Accent", "#12ab34"), ("slider", "Volume", "40")):
            r = self.c.call("input.type", tab=tab, ref=ref(text, role, name), text=value)
            self.assertEqual(r["check"], "ok")
        self.assertEqual(self.log(tab)[-4:], ["date=2024-12-25", "time=13:45", "color=#12ab34", "range=40"])
        r = self.c.call("input.type", tab=tab, ref=ref(text, "slider", "Limited"), text="80")
        self.assertEqual((r["check"], r["value"]), ("differs", "50"))              # the page's handler capped it
        self.c.call("input.type", tab=tab, ref=ref(text, "Date", "Shadow date"), text="2025-01-02")
        self.assertEqual(self.log(tab)[-1], "doc-input=2025-01-02")               # the input event left the shadow root
        date = ref(text, "Date", "Birthday")
        self.assertEqual(self.c.call("page.inspect", tab=tab, ref=date)["value"], "2024-12-25")
        self.c.call("input.click", tab=tab, ref=ref(text, "button", "open shadow button"), expect={"field": date, "value": "2024-12-25"})
        self.fails("expect_failed", "input.click", tab=tab, ref=ref(text, "button", "open shadow button"), expect={"field": date, "value": "2024-12-26"})
        e = self.fails("bad_request", "input.type", tab=tab, ref=ref(text, "Date", "Birthday"), text="tomorrow")
        self.assertEqual(e.applied, "no")
        self.assertEqual(self.c.call("page.eval", tab=tab, expression="date.value")["value"], "2024-12-25")

        scoped = self.c.call("page.snapshot", tab=tab, ref=ref(text, "listbox", "Toppings"))
        self.assertEqual([x.split(" [ref")[0].strip() for x in scoped["snapshot"].splitlines()],
                         ['- listbox "Toppings"', '- option "Cheese"', '- option "Olives"'])
        self.assertIsNone(scoped["revision"])            # not the baseline

    def test_big_page_is_reachable(self):
        tab, s = self.open("table.html", interactive=False, max_chars=2_000_000)
        self.assertIn('"INV-1500"', s["snapshot"])
        self.assertFalse(s["truncated"])
        found = self.c.call("page.snapshot", tab=tab, find="inv-1400")
        self.assertEqual(found["found"], 1)
        lines = found["snapshot"].splitlines()
        self.assertTrue(any('"INV-1400"' in x for x in lines) and any('"$1400.00"' in x for x in lines), lines)
        self.c.call("input.click", tab=tab, ref=ref(found["snapshot"], "button", "Pay"))
        self.assertEqual(self.log(tab), ["INV-1400"])

    def test_no_more_refs_than_a_tab_keeps(self):
        tab, s = self.open("buttons.html", interactive=True, max_chars=1_000_000)
        self.assertTrue(s["truncated"])
        self.assertEqual(len(s["refs"]), 5000)
        first = ref(s["snapshot"], "button", "B1")
        self.assertEqual(self.c.call("page.inspect", tab=tab, ref=first)["name"], "B1")

    def test_action_on_an_animated_page_settles_quickly(self):
        tab, s = self.open("animated.html")
        t = time.monotonic()
        r = self.c.call("input.click", tab=tab, ref=ref(s["snapshot"], "button", "Save"))
        self.assertLess(time.monotonic() - t, 1.2)
        self.assertTrue(r["observation"]["settled"])
        self.assertIn('"Saved"', r["observation"]["text"])

    def test_wait(self):
        tab, s = self.open("late.html")
        r = self.c.call("page.wait", tab=tab, text="results found")
        self.assertTrue(r["met"])
        self.assertIn('"3 results found"', r["observation"]["text"])
        self.assertTrue(self.c.call("page.wait", tab=tab, text="Loading results", gone=True)["met"])
        t = time.monotonic()
        self.assertFalse(self.c.call("page.wait", tab=tab, text="never there", seconds=0.6)["met"])
        self.assertLess(time.monotonic() - t, 3)

    def test_drag_and_coordinates(self):
        tab, s = self.open("drag.html", interactive=False)
        text = s["snapshot"]
        r = self.c.call("input.drag", tab=tab, ref=ref(text, "button", "Card"), to=ref(text, "region", "Bin"))
        self.assertTrue(r["delivered"] and r["html_drag"])
        r = self.c.call("input.drag", tab=tab, ref=ref(text, "slider", "Knob"), to=ref(text, "region", "Goal"))
        self.assertFalse(r["html_drag"])
        log = self.log(tab)
        self.assertEqual(log[0], "dropped:card")
        self.assertGreater(int(log[1].split(":")[1]), 200)          # the knob followed the pointer to the goal
        e = self.fails("not_hit", "input.drag", tab=tab, ref=ref(text, "button", "Trick card"), to=ref(text, "region", "Second bin"))
        self.assertEqual(e.applied, "unknown")
        time.sleep(0.3)
        self.assertEqual(self.log(tab), log)                         # dropped nowhere
        rect = self.c.call("page.eval", tab=tab, expression="cv.scrollIntoView(), (r => [r.left, r.top])(cv.getBoundingClientRect())")["value"]
        self.c.call("input.click", tab=tab, x=rect[0] + 170, y=rect[1] + 50)
        self.assertEqual(self.log(tab)[-1], "canvas:true")

    def test_closed_tab_sends_no_detached_event(self):
        tab = self.c.call("tabs.open", url=self.b.url("blank.html"), new_tab=True)["tab"]
        self.c.call("page.snapshot", tab=tab)
        self.c.call("tabs.close", tab=tab)
        end = time.monotonic() + 1.5
        while time.monotonic() < end:
            try:
                e = self.c.next_event(timeout=max(0.01, end - time.monotonic()))
            except queue.Empty:
                break
            self.assertNotEqual((e or {}).get("event"), "debugger.detached", e)

    def fails(self, code: str, method: str, **params) -> abu_client.AbuError:
        with self.assertRaises(abu_client.AbuError) as cm:
            self.c.call(method, **params)
        self.assertEqual(cm.exception.code, code, cm.exception)
        return cm.exception


class ExtensionFrames(unittest.TestCase):
    """Another extension's frame loading in the page makes Chrome drop abu's debugger (QuillBot and the like)."""

    def test_frames_that_come_and_go_and_one_that_stays(self):
        with Browser(extensions=(FIXTURES / "frame-ext",)) as b:
            c = b.c
            tab = c.call("tabs.open", url=b.url("click.html"))["tab"]
            c.call("page.snapshot", tab=tab)
            for i in range(6):
                page = ("blank.html", "click.html")[i % 2]
                r = c.call("page.navigate", tab=tab, url=b.url(page))
                self.assertTrue(r["url"].endswith(page))
                self.assertIn("Add item" if page == "click.html" else "Nothing here", r["observation"]["text"])
                s = c.call("page.snapshot", tab=tab)["snapshot"]
                self.assertIn("Add item" if page == "click.html" else "Nothing here", s)
            with self.assertRaises(abu_client.AbuError) as cm:
                c.call("page.navigate", tab=tab, url=b.url("click.html?keep"))
                c.call("page.snapshot", tab=tab)
            self.assertEqual(cm.exception.code, "extension_frame")
            self.assertIn("chrome-extension://", cm.exception.data["detail"])
            # The frame keeps the debugger out, but navigate still works (through the tabs API), and the next page
            # has no such frame.
            for nav in ({"action": "reload"}, {"url": b.url("blank.html")}):
                r = c.call("page.navigate", tab=tab, **nav)
                self.assertEqual((r["debugger"], r["observation"]), (False, None))
            self.assertTrue(r["url"].endswith("blank.html"))
            self.assertIn("Nothing here", c.call("page.snapshot", tab=tab)["snapshot"])
            c.call("tabs.close", tab=tab)


class McpCoordinates(unittest.TestCase):
    def test_tools(self):
        # On by default (docs/decisions/0010); config.toml can turn them off.
        for config, opted in (("mcp_coordinates = false\n", False), ("", True), ("mcp_coordinates = true\n", True)):
            with tempfile.TemporaryDirectory(prefix="abu-mcp-") as d:
                Path(d, "abu").mkdir()
                Path(d, "abu", "config.toml").write_text(config)
                env = {"PATH": "/usr/bin:/bin", "HOME": d, "XDG_CONFIG_HOME": d, "XDG_RUNTIME_DIR": d}
                out = subprocess.run([str(ABU), "mcp"], env=env, input=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}) + "\n",
                                     capture_output=True, text=True, timeout=30).stdout
                tools = {t["name"]: t for t in json.loads(out.splitlines()[0])["result"]["tools"]}
                self.assertTrue({"activate", "wait", "drag"} <= tools.keys())
                self.assertEqual("x" in tools["click"]["inputSchema"]["properties"], opted)
                self.assertEqual("to_x" in tools["drag"]["inputSchema"]["properties"], opted)
                self.assertEqual("x" in tools["hover"]["inputSchema"]["properties"], opted)
                self.assertEqual("x" in tools["scroll"]["inputSchema"]["properties"], opted)
                self.assertIn("force", tools["click"]["inputSchema"]["properties"])
                self.assertNotIn("strategy", tools["click"]["inputSchema"]["properties"])


if __name__ == "__main__":
    unittest.main()
