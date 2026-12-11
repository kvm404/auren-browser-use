"""What test agents tripped on: find on plain text and its cap, failed loads, held-back submits, select options,
sideways scrolling. One headless browser for all."""

import json
import re
import socket
import subprocess
import unittest

from harness import ABU, Browser, abu_client


def ref(snapshot: str, role: str, name: str) -> str:
    m = re.search(re.escape(f"- {role} {json.dumps(name)} [ref=") + r"(e\d+)\]", snapshot)
    assert m, f"no {role} {name!r} in:\n{snapshot}"
    return m.group(1)


def closed_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class AgentFixes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.b = Browser().__enter__()
        cls.c = cls.b.c

    @classmethod
    def tearDownClass(cls):
        cls.b.__exit__(None, None, None)

    def open(self, page: str, **snap) -> tuple[int, dict]:
        tab = self.c.call("tabs.open", url=self.b.url(page), new_tab=True)["tab"]
        self.addCleanup(self.close, tab)
        return tab, self.c.call("page.snapshot", tab=tab, **snap)

    def close(self, tab: int):
        try:
            self.c.call("tabs.close", tab=tab)
        except abu_client.AbuError:
            pass

    def fails(self, code: str, method: str, **params) -> abu_client.AbuError:
        with self.assertRaises(abu_client.AbuError) as cm:
            self.c.call(method, **params)
        self.assertEqual(cm.exception.code, code, cm.exception.message)
        return cm.exception

    # --- 1. find ---

    def test_find_reads_plain_text_over_mcp(self):
        p = subprocess.Popen([str(ABU), "-s", "findtest", "mcp"], env=self.b.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, text=True)
        self.addCleanup(p.stdout.close)
        self.addCleanup(p.wait, 10)
        self.addCleanup(p.stdin.close)

        def ok(name, **args):
            p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}}) + "\n")
            p.stdin.flush()
            r = json.loads(p.stdout.readline())["result"]
            self.assertFalse(r.get("isError"), r)
            return r["content"][0]["text"]

        tab = int(re.search(r'"tab": (\d+)', ok("open", url=self.b.url("agentfix.html"))).group(1))
        self.assertNotIn("Shipping", ok("snapshot", tab=tab))                     # interactive-only by default
        t = ok("snapshot", tab=tab, find="free over fifty")                         # but find reads text
        self.assertIn("[found 1]", t)
        self.assertIn('- text: "Shipping is free over fifty dollars."', t)
        self.assertIn("[found 0]", ok("snapshot", tab=tab, find="free over fifty", interactive=True))
        ok("close", tab=tab)

    def test_find_reports_matches_past_the_cap(self):
        tab, _ = self.open("table.html", interactive=True, max_chars=100)
        r = self.c.call("page.snapshot", tab=tab, find="inv-", max_chars=2_000_000)
        self.assertEqual(r["found"], 1500)                                           # every match counted
        self.assertTrue(r["more"])
        shown = re.findall(r'"INV-(\d+)"', r["snapshot"])
        self.assertEqual(len(set(shown)), 200)                                        # the first 200 shown
        few = self.c.call("page.snapshot", tab=tab, find="inv-1400")
        self.assertEqual(few["found"], 1)
        self.assertNotIn("more", few)

        cli = lambda *a: self.b.abu("-s", "findcli", *a)
        t = json.loads(cli("open", self.b.url("table.html")).stdout)["tab"]
        out = cli("snapshot", str(t), "--find", "inv-", "--max-chars", "300").stdout
        self.assertIn("[found 1500, showing the first 200", out)
        cli("close", str(t))

    # --- 2. failed loads ---

    def test_refused_connection_and_http_status(self):
        dead = f"http://127.0.0.1:{closed_port()}/"
        r = self.c.call("tabs.open", url=dead)
        self.addCleanup(self.close, r["tab"])
        self.assertEqual(r["net_error"], "net::ERR_CONNECTION_REFUSED")
        tab = r["tab"]

        r = self.c.call("page.navigate", tab=tab, url=self.b.url("no-such-page.html"))     # off Chrome's error page
        self.assertEqual(r["http_status"], 404)
        self.assertNotIn("net_error", r)
        r = self.c.call("page.navigate", tab=tab, url=self.b.url("agentfix.html"))
        self.assertEqual(r["http_status"], 200)
        r = self.c.call("page.navigate", tab=tab, url=dead)
        self.assertEqual(r["net_error"], "net::ERR_CONNECTION_REFUSED")
        self.assertNotIn("http_status", r)
        r = self.c.call("page.navigate", tab=tab, action="back")
        self.assertEqual(r["http_status"], 200)
        self.assertTrue(r["url"].endswith("/agentfix.html"))

    # --- 3. submits the browser holds back ---

    def test_held_back_submit_lists_invalid_fields(self):
        tab, s = self.open("agentfix.html")
        text = s["snapshot"]
        email, name, order = ref(text, "textbox", "Email"), ref(text, "textbox", "Name"), ref(text, "button", "Place order")

        r = self.c.call("input.click", tab=tab, ref=order)
        self.assertEqual([(f.get("ref"), f["name"]) for f in r["invalid"]], [(email, "Email"), (name, "Name")])
        self.assertTrue(all(f["message"] for f in r["invalid"]), r["invalid"])     # the browser's own words

        r = self.c.call("input.type", tab=tab, ref=email, text="not-an-email", submit=True)
        self.assertEqual(r["check"], "ok")
        self.assertEqual([f["name"] for f in r["invalid"]], ["Email", "Name"])
        r = self.c.call("input.type", tab=tab, ref=email, text="a@b.example")
        self.assertNotIn("invalid", r)                                               # no submit, no report
        r = self.c.call("input.press", tab=tab, keys="Enter", ref=email)
        self.assertEqual([f["name"] for f in r["invalid"]], ["Name"])
        self.c.call("input.type", tab=tab, ref=name, text="Ada")
        r = self.c.call("input.press", tab=tab, keys="Enter")                       # the focused field
        self.assertNotIn("invalid", r)
        self.assertIn("/blank.html?", self.c.call("page.eval", tab=tab, expression="location.href")["value"])

    def test_a_form_the_page_sends_itself_is_not_reported_held_back(self):
        tab, s = self.open("jsform.html")
        text = s["snapshot"]
        for box, button in (("Message", "Send"), ("Reply", "Post")):
            field, button = ref(text, "textbox", box), ref(text, "button", button)
            self.c.call("input.type", tab=tab, ref=field, text="one")
            self.assertNotIn("invalid", self.c.call("input.click", tab=tab, ref=button), box)
            self.assertNotIn("invalid", self.c.call("input.type", tab=tab, ref=field, text="two", submit=True), box)
            self.c.call("input.type", tab=tab, ref=field, text="three")
            self.assertNotIn("invalid", self.c.call("input.press", tab=tab, keys="Enter", ref=field), box)
        self.assertEqual(self.c.call("page.eval", tab=tab, expression="sent")["value"], ["one", "two", "three"] * 2)
        # the browser itself holds an empty one back, before the page's handler: that is reported, shadow root or not
        for box, button in (("Message", "Send"), ("Code", "Redeem")):
            r = self.c.call("input.click", tab=tab, ref=ref(text, "button", button))
            self.assertEqual([f["name"] for f in r["invalid"]], [box])

    # --- 4. select ---

    def test_select_lists_the_options_there_are(self):
        tab, s = self.open("agentfix.html")
        self.assertIn('[options: "Small", "Medium", "Large"]', s["snapshot"])
        size = ref(s["snapshot"], "combobox", "Size")
        e = self.fails("bad_request", "input.select", tab=tab, ref=size, values=["XL"])
        self.assertEqual(e.applied, "no")
        self.assertEqual(e.data["missing"], ["XL"])
        self.assertEqual(e.data["options"], [{"label": "Small", "value": "s"}, {"label": "Medium", "value": "m"}, {"label": "Large", "value": "l"}])
        self.assertTrue(e.data["untrusted"])
        self.assertEqual(self.c.call("input.select", tab=tab, ref=size, values=["Large"])["selected"], ["Large"])

    # --- 5. sideways scrolling ---

    def test_scroll_right_and_left(self):
        tab, _ = self.open("agentfix.html")
        x = lambda: self.c.call("page.eval", tab=tab, expression="scrollX")["value"]
        r = self.c.call("input.scroll", tab=tab, direction="right")
        self.assertTrue(r["moved"])
        self.assertGreater(x(), 100)
        r = self.c.call("input.scroll", tab=tab, direction="left", amount=10)
        self.assertTrue(r["moved"])
        self.assertEqual(x(), 0)
        self.assertEqual(self.c.call("page.eval", tab=tab, expression="scrollY")["value"], 0)
        self.fails("bad_request", "input.scroll", tab=tab, direction="sideways")


if __name__ == "__main__":
    unittest.main()
