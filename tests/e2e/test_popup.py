"""The toolbar popup: what it says in each state, and taking a tab back from an agent."""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from harness import CHROMIUM, EXT, EXT_ID, Browser
from test_tabs import wait_event

HERE = Path(__file__).parent
NODE = shutil.which("node")
# Set ABU_POPUP_SHOTS=<dir> to save a screenshot of each state there (light and dark).
SHOTS = os.environ.get("ABU_POPUP_SHOTS")


def popup(b: Browser, *steps: dict) -> list[str]:
    """Runs popup.mjs steps in a popup tab of `b`; the texts the `text` steps printed."""
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump(list(steps), f)
    try:
        r = subprocess.run([NODE, str(HERE / "popup.mjs"), str(b.udd), EXT_ID, f.name], capture_output=True, text=True, timeout=60)
    finally:
        os.unlink(f.name)
    if r.returncode:
        raise AssertionError(f"popup.mjs failed: {r.stderr.strip()}")
    return [json.loads(l)["text"] for l in r.stdout.splitlines() if l.startswith("{")]


def shots(name: str) -> list[dict]:
    if not SHOTS:
        return []
    return [{"shot": f"{SHOTS}/{name}.png"}, {"shot": f"{SHOTS}/{name}-dark.png", "dark": True}]


BUILD = json.loads((EXT / "manifest.json").read_text())["version_name"]
BASE = {"build": BUILD, "conn": "ready", "error": "", "file_access": True, "sessions": [], "install": "development", "update": "none",
        "about": {"abu": "0.1.0", "build": BUILD, "browser": "Chromium", "profile": "Work"},
        "policy": {"allow": [], "block": ["bank.example"], "upload_dirs": ["~/Downloads"], "idle_detach": 30, "cursor": True}}


@unittest.skipUnless(NODE, "needs node")
class Popup(unittest.TestCase):
    def test_ready_then_an_agent_then_taken_back(self):
        with Browser(config='block = ["bank.example"]\n', args=("--remote-debugging-port=0",)) as b:
            [idle] = popup(b, {"text": True}, *shots("ready"))
            self.assertIn("Ready", idle)
            # CI runs Chrome for Testing under the name `chromium`: abu says which browser it really is
            version = subprocess.run([CHROMIUM, "--version"], capture_output=True, text=True).stdout
            where = "Google Chrome" if "Chrome for Testing" in version else "Chromium"
            self.assertIn(where, idle)                            # browser and profile from the host
            self.assertIn("No agent is using this browser", idle)
            self.assertIn("abu setup agent claude", idle)
            self.assertIn("All except 1 blocked", idle)
            self.assertNotIn("Reload to finish updating", idle)   # the host ships this very build
            self.assertNotIn("needs a newer", idle)

            opened = b.c.call("tabs.open", url=b.url("blank.html"), group="flight search")["tab"]
            wait_event(b.c, "page.loaded")
            # the agent's turn keeps the debugger on: the tab shows as acting
            b.c.call("page.snapshot", tab=opened)
            [busy] = popup(b, {"wait": "opened by agent"}, {"text": True}, *shots("working"))
            self.assertIn("Working", busy)
            self.assertIn("e2e", busy)                            # the session
            self.assertIn("acting", busy)
            self.assertIn("flight search", busy)                  # the tab's group
            self.assertIn("Take over", busy)

            [after] = popup(b, {"click": "button.take"}, {"wait": "No agent is using this browser"}, {"text": True})
            self.assertIn("Ready", after)
            e = wait_event(b.c, "tab.released")
            self.assertEqual(e["params"], {"tab": opened, "by": "user"})
            held = {t["tab"]: t["held"] for t in b.c.call("tabs.list")["tabs"]}
            self.assertIsNone(held[opened], "taken back: no session holds it")
            self.assertIn(opened, held, "taking back never closes the tab")

    def test_take_over_works_right_after_the_extension_restarts(self):
        with Browser(args=("--remote-debugging-port=0",)) as b:
            tab = b.c.call("tabs.open", url=b.url("blank.html"))["tab"]
            popup(b, {"wait": "opened by agent"}, {"stopWorker": True}, {"click": "button.take"},
                  {"wait": "No agent is using this browser"})
            c = b.new_connection("e2e")                           # the restarted extension started a new abu
            self.addCleanup(c.close)
            self.assertIsNone({t["tab"]: t["held"] for t in c.call("tabs.list")["tabs"]}[tab])

    def test_states_the_test_browser_cant_reach(self):
        """Drawn from fixtures: not set up, abu stopped, an old extension still running, uploads without file access."""
        with Browser(args=("--remote-debugging-port=0",)) as b:
            missing = {**BASE, "conn": "missing", "about": None, "policy": None,
                       "error": "Specified native messaging host not found."}
            [t, link] = popup(b, {"fixture": missing}, {"text": True}, {"href": ".notice a"}, *shots("missing"))
            self.assertIn("abu isn't set up for this browser", t)
            self.assertIn("abu setup", t)
            self.assertNotIn("Rules", t)
            self.assertIn("Get abu", t)                           # and where to get it
            self.assertEqual(link, "https://github.com/kvm404/auren-browser-use#quick-start")

            stopped = {**BASE, "conn": "stopped", "error": "Native host has exited."}
            [t] = popup(b, {"fixture": stopped}, {"text": True}, *shots("stopped"))
            self.assertIn("abu stopped", t)
            self.assertIn("abu doctor", t)

            tab = {"tab": 1, "how": "claimed", "title": "Inbox", "url": "https://mail.example/", "acting": False,
                   "group": {"title": "inbox triage", "color": "green"}}
            stale = {**BASE, "update": "extension", "about": {**BASE["about"], "build": "0.1.0 build 000000000000"},
                     "sessions": [{"name": "claude-code-3f9a1c07", "tabs": [tab]}]}
            [t, confirm] = popup(b, {"fixture": stale}, {"text": True}, *shots("stale"),
                                 {"click": "[data-key=reload]"}, {"text": True})
            self.assertIn("Reload to finish updating", t)
            self.assertIn("Reloading lets go of 1 tab", t)
            self.assertIn("Take back", t)                         # a claimed tab is the user's own
            self.assertIn("inbox triage", t)
            self.assertIn("Reload and stop agents", confirm, "with agents working, the first click only asks")

            # an abu older than API 2 can't send a file's contents: without file access, uploads can't work
            files = {**BASE, "file_access": False, "about": {**BASE["about"], "api": 1}}
            [t] = popup(b, {"fixture": files}, {"text": True}, *shots("files"))
            self.assertIn("Uploads need a newer abu", t)
            # a newer one does: no file access needed, so nothing to say
            [t] = popup(b, {"fixture": {**files, "about": {**BASE["about"], "api": 2}}}, {"text": True})
            self.assertNotIn("Uploads need", t)

            # From the store the extension updates itself: no Reload button, which would not help
            store = {**BASE, "install": "normal", "update": "extension"}
            [t] = popup(b, {"fixture": store}, {"text": True})
            self.assertIn("This abu needs a newer extension", t)
            self.assertNotIn("Reload to finish updating", t)
            self.assertNotIn("Reload extension", t)

            # even when its popup and worker disagree about the build, which only an unpacked extension can do
            store_mixed = {**BASE, "install": "normal", "build": "0.1.0 build 000000000000"}
            [t] = popup(b, {"fixture": store_mixed}, {"text": True})
            self.assertNotIn("Reload to finish updating", t)

            older = {**BASE, "update": "abu"}
            [t] = popup(b, {"fixture": older}, {"text": True}, *shots("abu-older"))
            self.assertIn("This extension needs a newer abu", t)
            self.assertIn("restart this browser", t)

    def test_the_extension_says_how_it_fits_abu(self):
        with Browser() as b:
            st = b.c.call("status")
            # --load-extension is an unpacked install: it must be the build abu ships (setup.rs, `fit`)
            self.assertEqual((st["api"], st["min_host_api"], st["install"]), (2, 0, "development"))


if __name__ == "__main__":
    unittest.main()
