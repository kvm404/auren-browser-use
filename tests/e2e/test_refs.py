"""Refs for what isn't a control (scroll containers, draggables, tab stops), and a ref whose element is gone."""

import re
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

    def test_a_tab_stop_around_rows_does_not_swallow_them(self):
        tab, s = self.open("chatlist.html")
        chats = ("Sam Lee", "Book club", "Mum")

        def row(snapshot: str, name: str) -> str:
            m = re.search(rf'- clickable "{name} [^"]*" \[ref=(e\d+)\]', snapshot)
            self.assertTrue(m, f"no clickable row {name!r} in:\n{snapshot}")
            return m.group(1)

        for text in (s["snapshot"], self.c.call("page.snapshot", tab=tab, interactive=True)["snapshot"]):
            self.assertEqual(len({row(text, name) for name in chats}), 3)
            # the wrappers aren't one control; a tab stop with only text in it still is
            self.assertEqual(re.findall(r'- focusable "([^"]*)"', text), ["Shortcuts Press N for a new chat"])
        refs = {name: row(s["snapshot"], name) for name in chats}
        for name in ("Mum", "Sam Lee", "Book club"):                 # the last one starts with the roving focus
            self.assertTrue(self.c.call("input.click", tab=tab, ref=refs[name])["delivered"])
            self.assertEqual(self.eval(tab, "opened.textContent"), "Open: " + name)
        self.assertEqual(self.eval(tab, "log"), ["Mum", "Sam Lee", "Book club"])

    def test_a_tab_stop_around_a_plain_list_keeps_its_ref(self):
        tab, s = self.open("keylist.html")
        panel = re.search(r'- focusable ".*Press R to refresh.*Press Q to quit" \[ref=(e\d+)\]', s["snapshot"]).group(1)    # (list markers in its name)
        ref(s["snapshot"], "focusable", "Release notes")             # an article in a tab stop too
        inter = self.c.call("page.snapshot", tab=tab, interactive=True)["snapshot"]
        self.assertRegex(inter, rf'- focusable ".*Press Q to quit" \[ref={panel}\]')
        self.assertTrue(self.c.call("input.click", tab=tab, ref=panel)["delivered"])     # (once focused, its ref goes stale: PROGRESS.md)

    # --- an element that is gone ---

    def test_a_gone_element_is_stale_even_when_one_other_looks_like_it(self):
        tab, s = self.open("rerender.html")
        delete = ref(s["snapshot"], "button", "Delete")              # row A's, the first
        self.eval(tab, "window.kept = a; a.remove(); 1")             # row B's is now the only "Delete" button
        e = self.fails("stale_ref", "input.click", tab=tab, ref=delete)
        self.assertEqual(e.applied, "no")
        self.assertEqual(self.eval(tab, "log"), [])                   # and it wasn't clicked in its place


if __name__ == "__main__":
    unittest.main()
