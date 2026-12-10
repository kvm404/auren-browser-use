"""Refs for what isn't a control (scroll containers, draggables, tab stops) and refs that follow a re-render."""

import unittest

from harness import Browser, abu_client
from test_page import ref


class Refs(unittest.TestCase):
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

    def eval(self, tab: int, expression: str):
        return self.c.call("page.eval", tab=tab, expression=expression)["value"]

    def fails(self, code: str, method: str, **params) -> abu_client.AbuError:
        with self.assertRaises(abu_client.AbuError) as cm:
            self.c.call(method, **params)
        self.assertEqual(cm.exception.code, code, cm.exception.message)
        return cm.exception

    # --- elements that aren't controls ---

    def test_scrollable_draggable_and_focusable_get_refs(self):
        tab, s = self.open("kinds.html")
        lines = s["snapshot"].splitlines()
        focus, card = ref(s["snapshot"], "focusable", "Key logger box"), ref(s["snapshot"], "draggable", "Card A")
        feed = next(l for l in lines if l.startswith("- scrollable [ref="))
        self.assertIn('  - text: "Row 1"', lines)                   # what scrolls is shown inside it
        for text in ("Not in the tab order", "Fits in its box", "Clipped one"):
            line = next(l for l in lines if text in l)
            self.assertNotIn("[ref=", line)                         # tabindex=-1, nothing to scroll, overflow hidden
        # the interactive view has them too
        inter = self.c.call("page.snapshot", tab=tab, interactive=True)["snapshot"]
        for line in (f'- focusable "Key logger box" [ref={focus}]', feed, f'- draggable "Card A" [ref={card}]'):
            self.assertIn(line, inter.splitlines())
        # a control that is draggable says so after its ref
        _, d = self.open("drag.html")
        self.assertIn(f'- button "Card" [ref={ref(d["snapshot"], "button", "Card")}] [draggable]', d["snapshot"].splitlines())

    def test_act_on_them_by_ref(self):
        tab, s = self.open("kinds.html")
        focus, card = ref(s["snapshot"], "focusable", "Key logger box"), ref(s["snapshot"], "draggable", "Card A")
        feed = next(l for l in s["snapshot"].splitlines() if l.startswith("- scrollable [ref=")).split("[ref=")[1].split("]")[0]
        self.assertTrue(self.c.call("input.click", tab=tab, ref=focus)["delivered"])
        self.c.call("input.press", tab=tab, ref=focus, keys="x")
        r = self.c.call("input.scroll", tab=tab, ref=feed, direction="down")
        self.assertTrue(r["moved"])
        self.assertGreater(self.eval(tab, "feed.scrollTop"), 0)
        self.assertEqual(self.eval(tab, "scrollY"), 0)                # the box scrolled, not the page
        self.c.call("input.drag", tab=tab, ref=card, to=ref(s["snapshot"], "region", "Bin"))
        self.assertEqual(self.eval(tab, "log"), ["keybox click", "keybox key=x", "feed scrolled", "dropped:card"])

    # --- refs after a re-render (rerender() swaps the buttons for new nodes, as a framework does) ---

    def test_ref_follows_a_rerender_to_the_one_element_like_it(self):
        tab, s = self.open("rerender.html")
        save = ref(s["snapshot"], "button", "Save")
        self.eval(tab, "window.kept = one.firstChild; rerender(); 1")  # the old node is kept alive, but detached
        r = self.c.call("input.click", tab=tab, ref=save)
        self.assertTrue(r["delivered"])
        self.assertIs(r["retargeted"], True)
        self.assertNotEqual(r["ref"], save)
        self.assertIn(f'- button "Save" [ref={r["ref"]}]', self.c.call("page.snapshot", tab=tab)["snapshot"].splitlines())
        again = self.c.call("input.click", tab=tab, ref=save)               # the old ref keeps finding it
        self.assertEqual((again["retargeted"], again["ref"]), (True, r["ref"]))
        plain = self.c.call("input.click", tab=tab, ref=r["ref"])            # a live ref isn't retargeted
        self.assertNotIn("retargeted", plain)
        self.assertEqual(self.eval(tab, "log"), ["save", "save", "save"])

    def test_no_retarget_when_ambiguous_gone_or_guarded(self):
        tab, s = self.open("rerender.html")
        twin = ref(s["snapshot"], "button", "Twin")
        save = ref(s["snapshot"], "button", "Save")
        self.eval(tab, "rerender(); 1")
        e = self.fails("stale_ref", "input.click", tab=tab, ref=twin)     # two buttons like it: no guessing
        self.assertEqual(e.applied, "no")
        e = self.fails("stale_ref", "input.click", tab=tab, ref=save, expect={"name": "Save"})   # expect: this exact element
        self.assertEqual(e.applied, "no")
        self.fails("stale_ref", "page.inspect", tab=tab, ref=save)           # reads don't follow either
        self.eval(tab, "one.replaceChildren(); 1")
        self.fails("stale_ref", "input.click", tab=tab, ref=save)            # nothing like it any more
        self.assertEqual(self.eval(tab, "log"), [])


if __name__ == "__main__":
    unittest.main()
