"""Actions that start requests: the observation waits for what they fetch (a while), not just for a quiet DOM."""

import time
import unittest

from harness import Browser
from test_page import ref


class Busy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.b = Browser().__enter__()
        cls.c = cls.b.c

    @classmethod
    def tearDownClass(cls):
        cls.b.__exit__(None, None, None)

    def setUp(self):
        self.tab = self.c.call("tabs.open", url=self.b.url("busy.html"), new_tab=True)["tab"]
        self.addCleanup(lambda: self.c.call("tabs.close", tab=self.tab))
        self.s = self.c.call("page.snapshot", tab=self.tab)["snapshot"]

    def seen(self, r: dict) -> str:
        o = r["observation"]
        self.assertTrue(o["settled"])
        return o["text"]

    def test_click_shows_what_its_request_brought(self):
        text = self.seen(self.c.call("input.click", tab=self.tab, ref=ref(self.s, "button", "Load items")))  # 600 ms request
        self.assertIn('+- text: "Loaded 42 items"', text)
        self.assertNotIn("Loading...", text)

    def test_enter_shows_what_its_request_brought(self):
        box = ref(self.s, "textbox", "Search")
        self.c.call("input.type", tab=self.tab, ref=box, text="abc")
        text = self.seen(self.c.call("input.press", tab=self.tab, ref=box, keys="Enter"))  # 400 ms request
        self.assertIn('+- text: "Loaded 7 items"', text)

    def test_a_request_that_starts_another(self):
        text = self.seen(self.c.call("input.click", tab=self.tab, ref=ref(self.s, "button", "Load in two steps")))  # 2 x 300 ms
        self.assertIn('+- text: "Done in 2 steps"', text)

    def test_a_request_that_takes_long_is_waited_for_a_while_only(self):
        t = time.monotonic()
        r = self.c.call("input.click", tab=self.tab, ref=ref(self.s, "button", "Long poll"))  # 5 s request
        took = time.monotonic() - t
        self.assertIn('+- text: "Loading..."', self.seen(r))     # what there is once the wait is up
        self.assertLess(took, 4.0)                               # 1.5 s for requests, plus the quiet before and after


if __name__ == "__main__":
    unittest.main()
