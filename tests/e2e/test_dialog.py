"""JavaScript dialogs across steps: one CLI process per step with the idle detach in between, turn.end while a
dialog is open, and a dialog whose debugger attachment abu lost (only the attachment that saw a dialog can
answer it)."""

import json
import re
import subprocess
import time
import unittest

from harness import ABU, Browser, abu_client
from test_page import ref
from test_system import until


class Dialogs(unittest.TestCase):
    def test_cli_steps_past_idle_detach(self):
        with Browser(config="idle_detach = 2\n") as b:
            run = lambda *a: b.abu("-s", "steps", "--json", *a)
            tab = str(json.loads(run("open", b.url("dialog.html")).stdout)["tab"])
            text = until(lambda: "Name" in (s := json.loads(run("snapshot", tab).stdout)["snapshot"]) and s)
            t0 = time.monotonic()
            r = run("click", tab, ref(text, "button", "Name"))
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertLess(time.monotonic() - t0, 10)
            res = json.loads(r.stdout)
            self.assertTrue(res["delivered"])
            d = res["dialog"]                                       # the click says which dialog it opened
            self.assertEqual((d["type"], d["message"], d["default"]), ("prompt", "Your name?", "Ada"))

            time.sleep(3)                                           # past idle_detach: an open dialog keeps it
            self.assertIn(int(tab), json.loads(run("status").stdout)["attached"])
            t0 = time.monotonic()
            r = run("snapshot", tab)
            self.assertNotEqual(r.returncode, 0)
            self.assertLess(time.monotonic() - t0, 5)               # fails fast, not a 30 s timeout
            self.assertIn("dialog_open", r.stderr)
            self.assertIn(d["id"], r.stderr)                        # and names the dialog to answer

            r = run("dialog", tab, d["id"], "accept", "--text", "Bob")
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertIn('"Name: Bob"', json.loads(r.stdout)["observation"]["text"])
            r = run("dialog", tab, d["id"], "accept")
            self.assertIn("stale_ref", r.stderr)
            self.assertIn('"Name: Bob"', json.loads(run("snapshot", tab).stdout)["snapshot"])
            gone = until(lambda: int(tab) not in json.loads(run("status").stdout)["attached"], 8)
            self.assertTrue(gone, "the idle detach didn't resume once the dialog was answered")

    def test_the_click_after_an_answered_dialog_lands(self):
        # The watch over the click that opened the dialog can't come down while the dialog blocks the page; left up,
        # it would stop the next click on anything else as stray.
        with Browser() as b:
            c = b.c
            tab = c.call("tabs.open", url=b.url("dialog.html"))["tab"]
            text = until(lambda: "Alert" in (s := c.call("page.snapshot", tab=tab)["snapshot"]) and s)
            for _ in range(2):
                r = c.call("input.click", tab=tab, ref=ref(text, "button", "Alert"))
                self.assertTrue(r["delivered"])
                c.call("dialog.answer", tab=tab, dialog=r["dialog"]["id"], accept=True)
                r = c.call("input.click", tab=tab, ref=ref(text, "button", "Name"))
                self.assertTrue(r["delivered"], r)
                self.assertEqual(r["dialog"]["type"], "prompt")
                o = c.call("dialog.answer", tab=tab, dialog=r["dialog"]["id"], accept=True)["observation"]
                self.assertIn('"Name: Ada"', o["text"])             # OK keeps the prompt's default

    def test_turn_end_keeps_an_open_dialog_answerable(self):
        with Browser() as b:
            c = b.c
            tab = c.call("tabs.open", url=b.url("dialog.html"))["tab"]
            text = until(lambda: "Alert" in (s := c.call("page.snapshot", tab=tab)["snapshot"]) and s)
            d = c.call("input.click", tab=tab, ref=ref(text, "button", "Alert"))["dialog"]
            self.assertEqual((d["type"], d["message"]), ("alert", "Hello there"))
            self.assertEqual(c.call("turn.end"), {"detached": []})
            self.assertIn(tab, c.call("status")["attached"])
            o = c.call("dialog.answer", tab=tab, dialog=d["id"], accept=True)["observation"]
            self.assertIn('"Alerted"', o["text"])
            self.assertEqual(c.call("turn.end"), {"detached": [tab]})
            c.call("tabs.close", tab=tab)

    def test_lost_attachment_fails_fast(self):
        """An MCP agent exits with a dialog open: its tab goes back to the user and abu detaches. Chrome won't
        let a new attachment answer that dialog, so a session that claims the tab gets dialog_open at once (not
        a 30 s Page.enable timeout) and abu doesn't stay attached or keep re-attaching."""
        with Browser() as b:
            p = subprocess.Popen([str(ABU), "-s", "agent", "mcp"], env=b.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, text=True)
            n = 0

            def tool(name, **args):
                nonlocal n
                n += 1
                p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": n, "method": "tools/call", "params": {"name": name, "arguments": args}}) + "\n")
                p.stdin.flush()
                return json.loads(p.stdout.readline())["result"]["content"][0]["text"]

            p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
                "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "e2e", "version": "0"}}}) + "\n")
            p.stdin.flush()
            p.stdout.readline()
            tab = int(re.search(r'"tab": (\d+)', tool("open", url=b.url("dialog.html"))).group(1))
            text = until(lambda: "Name" in (s := tool("snapshot", tab=tab, interactive=False)) and s)
            clicked = tool("click", tab=tab, ref=ref(text, "button", "Name"))
            self.assertIn("Your name?", clicked)                     # the MCP result shows the dialog
            d = re.search(r'"id":"([^"]+)"', clicked).group(1)
            p.stdin.close()
            p.wait(10)
            p.stdout.close()
            c = b.c
            self.assertTrue(until(lambda: tab not in c.call("status")["attached"], 15), "the agent's tab stayed attached")

            c.call("tabs.claim", tab=tab)
            for method, params in (("page.snapshot", {}), ("dialog.answer", {"dialog": d, "accept": True})):
                t0 = time.monotonic()
                with self.assertRaises(abu_client.AbuError) as cm:
                    c.call(method, tab=tab, **params)
                self.assertLess(time.monotonic() - t0, 5)
                self.assertEqual(cm.exception.code, "dialog_open", cm.exception.message)
                self.assertEqual(cm.exception.data["dialog"]["id"], d)
                self.assertFalse(cm.exception.data["answerable"])
            time.sleep(1)
            self.assertNotIn(tab, c.call("status")["attached"])     # no attachment left behind, none re-made


if __name__ == "__main__":
    unittest.main()
