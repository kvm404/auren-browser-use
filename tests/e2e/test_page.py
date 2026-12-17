"""M3: page model (snapshot, refs, diffs), actions and read-back checks, in one headless browser."""

import base64
import hashlib
import json
import queue
import re
import shutil
import tempfile
import threading
import time
import unittest
from pathlib import Path

from harness import PAGES, Browser, abu_client
from test_cursor import DevTools


def ref(snapshot: str, role: str, name: str) -> str:
    m = re.search(re.escape(f"- {role} {json.dumps(name)} [ref=") + r"(e\d+)\]", snapshot)
    assert m, f"no {role} {name!r} in:\n{snapshot}"
    return m.group(1)


class Page(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.uploads = tempfile.mkdtemp(prefix="abu-uploads-")
        Path(cls.uploads, "report.txt").write_text("quarterly numbers")
        cls.b = Browser(config=f'block = ["blocked.localhost"]\nupload_dirs = ["{cls.uploads}"]\n').__enter__()
        cls.c = cls.b.c

    @classmethod
    def tearDownClass(cls):
        cls.b.__exit__(None, None, None)
        shutil.rmtree(cls.uploads, ignore_errors=True)

    # --- helpers ---

    def event(self, name: str, tab: int | None, timeout: float = 10, **match) -> dict:
        """The next `name` event for `tab` (any tab if None) whose params also match `match`."""
        end = time.monotonic() + timeout
        while True:
            e = self.c.next_event(timeout=max(0.01, end - time.monotonic()))
            if e is None:
                raise AssertionError("connection closed")
            p = e["params"]
            if e["event"] == name and tab in (None, p.get("tab")) and all(p.get(k) == v for k, v in match.items()):
                return p

    def open(self, page: str) -> tuple[int, dict]:
        """A fresh background tab on a test page, and its first snapshot."""
        tab = self.c.call("tabs.open", url=self.b.url(page), new_tab=True)["tab"]
        self.event("page.loaded", tab)
        self.addCleanup(self.close_if_ours, tab)
        return tab, self.c.call("page.snapshot", tab=tab)

    def close_if_ours(self, tab: int):
        try:
            self.c.call("tabs.close", tab=tab)
        except abu_client.AbuError:
            pass                                    # released to the user in the test: not ours to close

    def sleep_in_page(self, tab: int, seconds: float):
        return self.eval(tab, f"new Promise(r => setTimeout(() => r(1), {seconds * 1000}))")

    def fails(self, code: str, method: str, **params) -> abu_client.AbuError:
        with self.assertRaises(abu_client.AbuError) as cm:
            self.c.call(method, **params)
        self.assertEqual(cm.exception.code, code, cm.exception.message)
        return cm.exception

    def eval(self, tab: int, expression: str):
        return self.c.call("page.eval", tab=tab, expression=expression)["value"]

    # --- snapshot and refs ---

    def test_snapshot_format_and_stable_refs(self):
        tab, s = self.open("click.html")
        text = s["snapshot"]
        for line in ['- heading "Clicks" [level=1]', '- text: "Things to press."']:
            self.assertIn(line, text.splitlines())
        add = ref(text, "button", "Add item")
        self.assertRegex(text, r'- checkbox "Remember me" \[ref=e\d+\] \[checked\]')
        self.assertRegex(text, r'- link "Go to blank" \[ref=e\d+\] → "/blank.html"')
        self.assertRegex(text, r'- combobox "Color" \[ref=e\d+\]: "Red"')
        ref(text, "clickable", "Open details")
        self.assertTrue(s["untrusted"])
        self.assertFalse(s["truncated"])
        self.assertEqual(s["refs"][add], {"role": "button", "name": "Add item"})

        again = self.c.call("page.snapshot", tab=tab)
        self.assertEqual(again["refs"], s["refs"])
        self.assertGreater(again["revision"], s["revision"])
        self.c.call("input.click", tab=tab, ref=add)
        after = self.c.call("page.snapshot", tab=tab)
        for r, v in s["refs"].items():
            self.assertEqual(after["refs"][r], v)

        brief = self.c.call("page.snapshot", tab=tab, interactive=True)
        self.assertNotIn("- text:", brief["snapshot"])
        self.assertIn('- heading "Clicks" [level=1]', brief["snapshot"])
        self.assertEqual(ref(brief["snapshot"], "button", "Add item"), add)

        short = self.c.call("page.snapshot", tab=tab, max_chars=120)
        self.assertTrue(short["truncated"])
        self.assertLessEqual(len(short["snapshot"]), 120)

    def test_stale_refs(self):
        tab, s = self.open("click.html")
        text = s["snapshot"]
        remove, rename, add = ref(text, "button", "Remove me"), ref(text, "button", "Rename me"), ref(text, "button", "Add item")
        self.c.call("input.click", tab=tab, ref=remove)
        e = self.fails("stale_ref", "input.click", tab=tab, ref=remove)
        self.assertEqual(e.applied, "no")

        o = self.c.call("input.click", tab=tab, ref=rename)["observation"]
        self.assertEqual(o["kind"], "diff")
        self.assertIn('button "Renamed"', o["text"])
        self.assertNotEqual(ref(o["text"], "button", "Renamed"), rename)   # a new meaning gets a new ref
        self.fails("stale_ref", "input.click", tab=tab, ref=rename)

        o = self.c.call("input.click", tab=tab, ref=ref(text, "link", "Go to blank"))["observation"]
        self.assertEqual(o["kind"], "full")                                 # another document
        self.assertIn('- text: "Nothing here."', o["text"])
        self.fails("stale_ref", "input.click", tab=tab, ref=add)
        back = self.c.call("page.navigate", tab=tab, action="back")
        self.assertTrue(back["url"].endswith("/click.html"))
        self.assertIn('button "Add item"', back["observation"]["text"])
        self.fails("stale_ref", "input.click", tab=tab, ref=add)            # refs die with their document

    # --- click, hover ---

    def test_click_delivered_and_not_hit(self):
        tab, s = self.open("click.html")
        text = s["snapshot"]
        r = self.c.call("input.click", tab=tab, ref=ref(text, "button", "Add item"))
        self.assertTrue(r["delivered"])
        o = r["observation"]
        self.assertEqual((o["kind"], o["base"]), ("diff", s["revision"]))
        self.assertTrue(o["settled"])
        self.assertIn('+    - text: "Item 1"', o["text"].splitlines())

        e = self.fails("not_hit", "input.click", tab=tab, ref=ref(text, "button", "Covered"))
        self.assertEqual(e.applied, "no")
        self.assertEqual(self.eval(tab, "document.title"), "Clicks")

        o = self.c.call("input.click", tab=tab, ref=ref(text, "clickable", "Open details"))["observation"]
        self.assertIn('"Details open"', o["text"])
        o = self.c.call("input.hover", tab=tab, ref=ref(text, "button", "Hover me"))["observation"]
        self.assertIn('"Hovered"', o["text"])

        listed = {t["tab"]: t for t in self.c.call("tabs.list")["tabs"]}
        self.assertFalse(listed[tab]["active"])                              # all of this in a background tab

    def test_page_opened_tabs_are_held(self):
        # What a page opens is the session's to work in (an agent clicks a link, the popup is the next page it
        # reads) but not abu's to close, even when the page is in a tab abu opened: held as claimed.
        tab, s = self.open("newtab.html")
        for name in ("New tab", "Without opener"):                # noopener: Chrome doesn't name the opener tab
            self.c.call("input.click", tab=tab, ref=ref(s["snapshot"], "link", name))
            new = self.event("tab.opened", tab=None, opener=tab)["tab"]
            listed = {t["tab"]: t for t in self.c.call("tabs.list")["tabs"]}
            self.assertEqual(listed[new]["held"], {"session": "e2e", "how": "claimed"}, name)
            self.assertIn("Nothing here.", self.c.call("page.snapshot", tab=new)["snapshot"])       # usable
            e = self.fails("not_opened", "tabs.close", tab=new)
            self.assertEqual(e.applied, "no")
            self.eval(new, "setTimeout(() => window.close(), 50); 1")                                 # the page closes its own tab
            self.event("tab.closed", new)

    def test_download_and_trusted_clicks(self):
        tab, s = self.open("click.html")
        text = s["snapshot"]
        r = self.c.call("input.click", tab=tab, ref=ref(text, "link", "Download inner"), expect_download=True)
        d = r["download"]
        self.assertEqual(d["attribution"], "likely")
        self.assertTrue(d["path"].endswith(".html"), d)

        x, y = self.eval(tab, "(() => { const r = add.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()")
        r = self.c.call("input.click", tab=tab, x=x, y=y)
        self.assertTrue(r["delivered"])
        self.assertIn('"Item 1"', r["observation"]["text"])
        r = self.c.call("input.click", tab=tab, ref=ref(text, "button", "Add item"), strategy="script")
        self.assertIn('"Item 2"', r["observation"]["text"])

    # --- observe: false ---

    def test_click_without_observation(self):
        tab, s = self.open("click.html")
        text = s["snapshot"]
        add = ref(text, "button", "Add item")
        r = self.c.call("input.click", tab=tab, ref=add, observe=False)
        self.assertEqual((r["delivered"], r["observation"]), (True, None))
        self.assertEqual(self.eval(tab, "list.children.length"), 1)
        for bad in ("false", 0, None):
            self.fails("bad_request", "input.click", tab=tab, ref=add, observe=bad)
        self.assertEqual(self.eval(tab, "list.children.length"), 1)
        e = self.fails("not_hit", "input.click", tab=tab, ref=ref(text, "button", "Covered"), observe=False)
        self.assertEqual(e.applied, "no")
        r = self.c.call("input.click", tab=tab, ref=ref(text, "link", "Download inner"), expect_download=True, observe=False)
        self.assertTrue(r["download"]["path"].endswith(".html"), r)
        r = self.c.call("input.click", tab=tab, ref=ref(text, "button", "Ask"), observe=False)
        self.assertEqual((r["dialog"]["type"], r["observation"]), ("confirm", None))
        self.c.call("dialog.answer", tab=tab, dialog=r["dialog"]["id"], accept=True)

    def test_type_without_observation(self):
        tab, s = self.open("form.html")
        msg = ref(s["snapshot"], "textbox", "Message")
        r = self.c.call("input.type", tab=tab, ref=msg, text="ping", submit=True, observe=False)
        self.assertEqual((r["check"], r["observation"]), ("ok", None))
        self.assertEqual(self.eval(tab, "sent.textContent"), "Sent: ping")
        r = self.c.call("input.type", tab=tab, ref=ref(s["snapshot"], "textbox", "Shouty"), text="hi", observe=False)
        self.assertEqual((r["check"], r["value"], r["observation"]), ("differs", "HI", None))
        self.fails("bad_request", "input.type", tab=tab, ref=msg, text="x", observe="no")
        self.assertEqual(self.eval(tab, "msg.value"), "ping")
        self.eval(tab, "document.body.insertAdjacentHTML('afterbegin', '<input id=day type=date aria-label=Day>'); 1")
        day = ref(self.c.call("page.snapshot", tab=tab)["snapshot"], "Date", "Day")
        r = self.c.call("input.type", tab=tab, ref=day, text="2024-12-31", observe=False)
        self.assertEqual((r["check"], r["observation"]), ("ok", None))
        self.assertEqual(self.eval(tab, "day.value"), "2024-12-31")

    def test_press_without_observation(self):
        tab, s = self.open("form.html")
        msg = ref(s["snapshot"], "textbox", "Message")
        self.c.call("input.type", tab=tab, ref=msg, text="pong")
        r = self.c.call("input.press", tab=tab, ref=msg, keys="Enter", observe=False)
        self.assertEqual(r["observation"], None)
        self.assertEqual(self.eval(tab, "sent.textContent"), "Sent: pong")
        self.fails("bad_request", "input.press", tab=tab, keys="Enter", observe=1)

        tab, s = self.open("agentfix.html")                             # a held-back submit is still reported
        email = ref(s["snapshot"], "textbox", "Email")
        self.c.call("input.type", tab=tab, ref=email, text="a@b.example", observe=False)
        r = self.c.call("input.press", tab=tab, ref=email, keys="Enter", observe=False)
        self.assertEqual(([f["name"] for f in r["invalid"]], r["observation"]), (["Name"], None))
        r = self.c.call("input.click", tab=tab, ref=ref(s["snapshot"], "button", "Place order"), observe=False)
        self.assertEqual([f["name"] for f in r["invalid"]], ["Name"])

    def test_observation_after_unobserved_actions(self):
        tab, s = self.open("click.html")
        add = ref(s["snapshot"], "button", "Add item")
        for _ in range(2):
            self.c.call("input.click", tab=tab, ref=add, observe=False)
        o = self.c.call("input.click", tab=tab, ref=add)["observation"]
        self.assertEqual((o["kind"], o["base"]), ("diff", s["revision"]))      # against what the session last saw
        for item in ("Item 1", "Item 2", "Item 3"):
            self.assertIn(f'+    - text: "{item}"', o["text"].splitlines())
        self.c.call("input.click", tab=tab, ref=ref(s["snapshot"], "link", "Go to blank"), observe=False)
        o = self.c.call("page.wait", tab=tab, text="Nothing here.")["observation"]
        self.assertEqual(o["kind"], "full")                                     # another document

    def test_wait_without_text_only_waits(self):
        tab, s = self.open("form.html")
        start = time.monotonic()
        r = self.c.call("page.wait", tab=tab, seconds=1.5)
        self.assertGreaterEqual(time.monotonic() - start, 1.4)
        self.assertEqual((r["met"], r["observation"]["kind"]), (True, "none"))
        self.fails("bad_request", "page.wait", tab=tab, gone=True)

    def test_observe_false_leaves_the_page_unread(self):
        tab, _ = self.open("form.html")
        r = self.c.call("page.navigate", tab=tab, url=self.b.url("newtab.html"), observe=False)
        self.assertEqual((r["observation"], r["url"]), (None, self.b.url("newtab.html")))
        r = self.c.call("page.wait", tab=tab, text="no such words", seconds=1, observe=False)
        self.assertEqual((r["met"], r["observation"]), (False, None))

    # --- typing ---

    def test_type_checks(self):
        tab, s = self.open("form.html")
        text = s["snapshot"]
        msg = ref(text, "textbox", "Message")
        r = self.c.call("input.type", tab=tab, ref=msg, text="see you at 6")
        self.assertEqual(r["check"], "ok")
        self.assertIn('textbox "Message" [ref=%s]: "see you at 6"' % msg, r["observation"]["text"])

        r = self.c.call("input.type", tab=tab, ref=ref(text, "textbox", "Shouty"), text="hello", submit=True)
        self.assertEqual((r["check"], r["value"]), ("differs", "HELLO"))
        self.assertEqual(self.eval(tab, "shouted.textContent"), "")         # no Enter when it didn't check out

        self.assertEqual(self.c.call("input.type", tab=tab, ref=ref(text, "textbox", "Single line"), text="one\ntwo")["check"], "lines")

        r = self.c.call("input.type", tab=tab, ref=ref(text, "textbox", "Password"), text="hunter2")
        self.assertEqual(r["check"], "ok")
        self.assertNotIn("value", r)
        self.assertNotIn("hunter2", json.dumps(r))
        self.assertNotIn("hunter2", self.c.call("page.snapshot", tab=tab)["snapshot"])
        self.assertIn('[ref=%s]: [password]' % ref(text, "textbox", "Password"), self.c.call("page.snapshot", tab=tab)["snapshot"])
        r = self.c.call("input.type", tab=tab, ref=ref(text, "textbox", "PIN"), text="123456")
        self.assertEqual(r["check"], "differs")
        self.assertNotIn("value", r)
        self.assertNotIn("1234", json.dumps(r))

        notes = ref(text, "textbox", "Notes")
        self.c.call("input.type", tab=tab, ref=notes, text="abc")
        self.assertEqual(self.c.call("input.type", tab=tab, ref=notes, text="def", replace=False)["check"], "ok")
        self.assertEqual(self.c.call("page.inspect", tab=tab, ref=notes)["value"], "abcdef")
        self.c.call("input.type", tab=tab, ref=notes, text="xyz")
        self.assertEqual(self.c.call("page.inspect", tab=tab, ref=notes)["value"], "xyz")

        chat = ref(text, "textbox", "Chat message")
        self.assertEqual(self.c.call("input.type", tab=tab, ref=chat, text="hi there")["check"], "ok")
        self.assertEqual(self.c.call("input.type", tab=tab, ref=chat, text=" again", replace=False)["check"], "ok")
        self.assertEqual(self.c.call("page.inspect", tab=tab, ref=chat)["value"], "hi there again")

        r = self.c.call("input.type", tab=tab, ref=msg, text="ping", submit=True)
        self.assertEqual(r["check"], "ok")
        self.assertEqual(self.eval(tab, "sent.textContent"), "Sent: ping")
        self.assertIn('"Sent: ping"', r["observation"]["text"])

    def test_click_when_the_button_moves_under_the_pointer(self):
        # The same bar, under a plain click: the whole press misses, so abu aims again and clicks once.
        # The hover's move is the first one; the second is the press's own.
        for nth in (1, 2):
            with self.subTest(nth=nth):
                tab, s = self.open(f"composer-shift.html?on=pointermove&nth={nth}")
                r = self.c.call("input.click", tab=tab, ref=ref(s["snapshot"], "button", "Go"), expect={"name": "Go"})
                self.assertTrue(r["delivered"])
                self.assertEqual(self.eval(tab, "sent.textContent"), "Clicked")
                self.assertEqual(self.eval(tab, "bar.style.height"), "56px")

    def test_a_press_that_partly_reached_its_button_is_not_sent_again(self):
        # A control that acts on pointerdown (and so never gets a mousedown), moved before the release: no retry.
        tab, s = self.open("composer-shift.html?on=pointerdown")
        self.fails("not_hit", "input.click", tab=tab, ref=ref(s["snapshot"], "button", "Menu"))
        self.assertEqual(self.eval(tab, "sent.textContent"), "Down")

    def test_type_when_the_field_moves_under_the_focusing_click(self):
        # Right after abu re-attaches, the browser's "started debugging" bar resizes the page: the click that
        # focuses the field can miss it. The text still goes into the field, so it is typed and sent.
        for on in ("pointermove", "pointerdown"):        # the whole click misses; only the release does
            with self.subTest(on=on):
                tab, s = self.open(f"composer-shift.html?on={on}")
                r = self.c.call("input.type", tab=tab, ref=ref(s["snapshot"], "textbox", "Message @Raja"),
                                text="hello", submit=True)
                self.assertEqual(r["check"], "ok")
                self.assertEqual(self.eval(tab, "sent.textContent"), "Sent: hello")

    def test_enter_after_type_refuses_text_the_page_rewrote(self):
        tab, s = self.open("rewrite.html")
        text = s["snapshot"]
        msg, draft = ref(text, "textbox", "Message"), ref(text, "textbox", "Draft")

        # The page turns ":smile:" into an emoji on `change`, which abu fires after reading the text back and
        # before the Enter: what the box holds then isn't what was read back, so no Enter.
        e = self.fails("expect_failed", "input.type", tab=tab, ref=msg, text=":smile: hi", submit=True)
        self.assertEqual((e.applied, e.data["guard"]), ("unknown", "value"))        # the text went in, the Enter didn't
        self.assertIn("rewrote", e.message)
        self.assertEqual(e.data.get("enter"), "not_pressed")
        self.assertEqual(self.eval(tab, "sent.textContent + '|' + msg.value"), "|😄 hi")
        # Text the page leaves alone still goes: same page, same flow.
        self.assertEqual(self.c.call("input.type", tab=tab, ref=msg, text="all good", submit=True)["check"], "ok")
        self.assertEqual(self.eval(tab, "sent.textContent"), "Sent: all good")

        # Enter as a separate press: the field is read again right before it, with or without the ref.
        self.eval(tab, "sent.textContent = ''")
        self.assertEqual(self.c.call("input.type", tab=tab, ref=msg, text=":smile: bye")["check"], "ok")
        for keys in ({"ref": msg}, {}):
            e = self.fails("expect_failed", "input.press", tab=tab, keys="Enter", expect={"field": msg, "value": ":smile: bye"}, **keys)
            self.assertEqual((e.applied, e.data["guard"]), ("no", "value"))
        self.assertEqual(self.eval(tab, "sent.textContent"), "")

        # A handler that rewrites between the check and the key itself (here on the modifier's keydown, which
        # comes first in Shift+Enter): the Enter is stopped in the page when its field no longer holds the text.
        for keys in ({"ref": draft}, {}):
            with self.subTest(keys=keys):
                self.assertEqual(self.c.call("input.type", tab=tab, ref=draft, text="typed")["check"], "ok")
                e = self.fails("expect_failed", "input.press", tab=tab, keys="Shift+Enter", expect={"field": draft, "value": "typed"}, **keys)
                self.assertEqual((e.applied, e.data["guard"]), ("unknown", "changed"))
                self.assertEqual(self.eval(tab, "sent2.textContent + '|' + draft.value"), "|rewritten")
                self.assertEqual(self.eval(tab, "released.textContent"), "")   # nor the release of the stopped key

        # A composer that sends and clears on the key-down: the release reaches it, and nothing counts as changed.
        chat = ref(text, "textbox", "Chat")
        self.c.call("input.type", tab=tab, ref=chat, text="hello")
        self.c.call("input.press", tab=tab, ref=chat, keys="Enter", expect={"field": chat, "value": "hello"})
        self.assertEqual(self.eval(tab, "sent3.textContent + '|' + chat.value + '|' + released.textContent"), "Sent: hello||chat ")

        # With submit, `enter` says when the Enter never reached the page. Stopped at the key-down: it says so.
        with self.subTest("key-down stopped"):
            e = self.fails("expect_failed", "input.type", tab=tab, ref=ref(text, "textbox", "Captured"), text="typed", submit=True)
            self.assertEqual((e.applied, e.data["guard"], e.data.get("enter")), ("unknown", "changed", "not_pressed"))
        # The page got the key-down and changed the field in it: only what followed was stopped, so it doesn't.
        e = self.fails("expect_failed", "input.type", tab=tab, ref=ref(text, "textbox", "Late"), text="typed", submit=True)
        self.assertEqual((e.applied, e.data["guard"]), ("unknown", "changed"))
        self.assertNotIn("enter", e.data)

    # --- keys, wheel, selects ---

    def test_press_scroll_select(self):
        tab, s = self.open("form.html")
        text = s["snapshot"]
        to, msg = ref(text, "textbox", "To"), ref(text, "textbox", "Message")
        self.c.call("input.type", tab=tab, ref=to, text="ann")
        e = self.fails("not_focused", "input.press", tab=tab, ref=msg, keys="Enter")
        self.assertEqual(e.applied, "no")
        self.assertEqual(self.eval(tab, "sent.textContent"), "")
        self.c.call("input.press", tab=tab, ref=to, keys="Control+A")
        self.c.call("input.press", tab=tab, ref=to, keys="Backspace")
        self.assertEqual(self.eval(tab, "to.value"), "")
        self.c.call("input.press", tab=tab, keys="Tab")
        self.assertEqual(self.eval(tab, "document.activeElement.id"), "msg")
        self.fails("bad_request", "input.press", tab=tab, keys="Hyper+Q")

        tab, s = self.open("click.html")
        text = s["snapshot"]
        self.assertFalse(self.c.call("input.scroll", tab=tab, direction="up")["moved"])
        self.assertTrue(self.c.call("input.scroll", tab=tab, direction="down")["moved"])
        self.assertGreater(self.eval(tab, "scrollY"), 100)
        self.assertTrue(self.c.call("input.scroll", tab=tab, direction="up", amount=5)["moved"])
        self.assertEqual(self.eval(tab, "scrollY"), 0)

        color = ref(text, "combobox", "Color")
        r = self.c.call("input.select", tab=tab, ref=color, values=["Green"])
        self.assertEqual(r["selected"], ["Green"])
        self.assertIn('"Color: g"', r["observation"]["text"])
        self.assertEqual(self.c.call("input.select", tab=tab, ref=color, values=["b"])["selected"], ["Blue"])
        e = self.fails("bad_request", "input.select", tab=tab, ref=color, values=["Purple"])
        self.assertEqual(e.applied, "no")

        # the far button is off-screen: clicking scrolls it into view first
        self.assertTrue(self.c.call("input.click", tab=tab, ref=ref(text, "button", "Bottom"))["delivered"])

    # --- guards and inspect ---

    def test_expect_guards(self):
        tab, s = self.open("form.html")
        text = s["snapshot"]
        send, msg, chat, post = (ref(text, "button", "Send"), ref(text, "textbox", "Message"),
                                 ref(text, "textbox", "Chat message"), ref(text, "button", "Post"))
        self.c.call("input.type", tab=tab, ref=msg, text="see you at 6")
        cases = [
            ({"url": "https://example.com/"}, "url"),
            ({"name": "Delete"}, "name"),
            ({"field": msg, "value": "see you at 7"}, "value"),
            ({"field": chat, "same_form": True}, "same_form"),
        ]
        for expect, guard in cases:
            e = self.fails("expect_failed", "input.click", tab=tab, ref=send, expect=expect)
            self.assertEqual((e.applied, e.data["guard"]), ("no", guard))
        self.assertEqual(self.eval(tab, "sent.textContent"), "")
        e = self.fails("expect_failed", "input.click", tab=tab, ref=ref(text, "button", "Go"),
                       expect={"field": ref(text, "textbox", "First"), "same_form": True})
        self.assertEqual(e.data["guard"], "same_form")

        self.c.call("input.click", tab=tab, ref=post, expect={"field": chat, "same_form": True, "name": "Post"})
        ok = {"url": self.b.url("form.html"), "name": "Send", "field": msg, "value": "see you at 6"}
        self.c.call("input.click", tab=tab, ref=send, expect=ok)      # (same_form isn't in it: Send's form has two text fields)
        self.assertEqual(self.eval(tab, "sent.textContent"), "Sent: see you at 6")

    def test_expect_title(self):
        tab, s = self.open("titles.html")
        send = ref(s["snapshot"], "button", "Send")
        for title in ("Chat with Bob", "chat with ann", ""):                      # exact: other chat, other case
            e = self.fails("expect_failed", "input.click", tab=tab, ref=send, expect={"title": title})
            self.assertEqual((e.applied, e.data["guard"], e.data["actual"]), ("no", "title", "Chat with Ann"))
            self.assertEqual(e.message, "the tab's title isn't the expected one")
        self.assertEqual(self.eval(tab, "sent.textContent"), "")
        self.assertTrue(self.c.call("input.click", tab=tab, ref=send, expect={"title": "Chat with Ann", "name": "Send"})["delivered"])
        self.assertEqual(self.eval(tab, "sent.textContent"), "sent to Chat with Ann")
        self.fails("expect_failed", "input.press", tab=tab, keys="Escape", expect={"title": "Chat with Bob"})

        # The title changes as the pointer arrives (nothing is pressed), or as the press lands (it is stopped).
        for button, applied, guard in (("Switch", "no", "title"), ("Late switch", "unknown", "changed")):
            tab, s = self.open("titles.html")
            e = self.fails("expect_failed", "input.click", tab=tab, ref=ref(s["snapshot"], "button", button), expect={"title": "Chat with Ann"})
            self.assertEqual((e.applied, e.data["guard"]), (applied, guard), button)
            self.assertEqual(self.eval(tab, "sent.textContent"), "")

    def test_same_form_composers(self):
        # same_form ties a button to the one message box it sends: they share a form or composer box that holds
        # exactly one text field. Hidden, disabled and non-text inputs don't count, nor does a search box elsewhere.
        sent = ("sent.textContent", "Sent: on my way")
        shapes = [
            # page, the message box, and the buttons that act on it with what each leaves on the page
            ("composer-plain.html", "Message", {"Send": sent}),
            ("composer-form.html", "Message", {"Send": sent, "Emoji": ("document.title", "emoji")}),  # inputs that don't count around it
            ("composer-div.html", "Type a message", {"Send": sent, "Attach": ("document.title", "attach")}),  # no form at all
        ]
        for page, box, buttons in shapes:
            for name, (probe, want) in buttons.items():
                with self.subTest(page=page, button=name):
                    tab, s = self.open(page)
                    text = s["snapshot"]
                    field = ref(text, "textbox", box)
                    self.assertEqual(self.c.call("input.type", tab=tab, ref=field, text="on my way")["check"], "ok")
                    r = self.c.call("input.click", tab=tab, ref=ref(text, "button", name),
                                    expect={"field": field, "value": "on my way", "same_form": True})
                    self.assertTrue(r["delivered"])
                    self.assertEqual(self.eval(tab, probe), want)

        # Two text fields in one form: which one does Send send? Refused, and the message says why.
        tab, s = self.open("composer-two.html")
        text = s["snapshot"]
        for name in ("Message", "To"):
            e = self.fails("expect_failed", "input.click", tab=tab, ref=ref(text, "button", "Send"),
                           expect={"field": ref(text, "textbox", name), "same_form": True})
            self.assertEqual((e.applied, e.data["guard"]), ("no", "same_form"))
            self.assertIn("2 text fields", e.message)
        self.assertEqual(self.eval(tab, "sent.textContent"), "")
        self.assertNotIn("form", self.c.call("page.inspect", tab=tab, ref=ref(text, "button", "Send")))

        # A box of another composer is another box (the search box on this page is not Send's).
        tab, s = self.open("composer-div.html")
        text = s["snapshot"]
        e = self.fails("expect_failed", "input.click", tab=tab, ref=ref(text, "button", "Send"),
                       expect={"field": ref(text, "textbox", "Search or start a new chat"), "same_form": True})
        self.assertEqual(e.data["guard"], "same_form")
        self.assertNotIn("text fields", e.message)
        self.assertEqual(self.eval(tab, "sent.textContent"), "")

    def test_same_form_is_about_the_guarded_field(self):
        # One showing text field in the form isn't enough: it has to be the guarded one.
        tab, s = self.open("composer-drafts.html?on=pointerdown")
        text = s["snapshot"]
        with self.subTest("swapped as the press lands, after every check"):
            e = self.fails("expect_failed", "input.click", tab=tab, ref=ref(text, "button", "Send"),
                           expect={"field": ref(text, "textbox", "Draft A"), "value": "on my way", "same_form": True})
            self.assertEqual((e.applied, e.data["guard"]), ("unknown", "changed"))
            self.assertEqual(self.eval(tab, "sent.textContent"), "")
        tab, s = self.open("composer-drafts.html")
        text = s["snapshot"]
        with self.subTest("swapped as the pointer arrives, before anything is pressed"):
            e = self.fails("stale_ref", "input.click", tab=tab, ref=ref(text, "button", "Send"),
                           expect={"field": ref(text, "textbox", "Draft A"), "value": "on my way", "same_form": True})
            self.assertEqual(e.applied, "no")
        with self.subTest("disabled by its fieldset, beside a live field"):
            e = self.fails("expect_failed", "input.click", tab=tab, ref=ref(text, "button", "Post"),
                           expect={"field": ref(text, "textbox", "Locked draft"), "same_form": True})
            self.assertEqual((e.applied, e.data["guard"]), ("no", "same_form"))
            self.assertIn("isn't the one text field", e.message)
        self.assertEqual(self.eval(tab, "sent.textContent"), "")

    def test_inspect(self):
        tab, s = self.open("form.html")
        text = s["snapshot"]
        ins = lambda role, name: self.c.call("page.inspect", tab=tab, ref=ref(text, role, name))
        search = ins("searchbox", "Search mail")
        self.assertEqual((search["role"], search["editable"], search["search"]), ("searchbox", True, True))
        msg, to, send = ins("textbox", "Message"), ins("textbox", "To"), ins("button", "Send")
        self.assertFalse(msg["search"])
        self.assertEqual(msg["value"], "")
        for who in (msg, to, send):
            self.assertNotIn("form", who)                              # a form with two text fields isn't one message box
        self.assertEqual(ins("textbox", "Chat message")["form"], ins("button", "Post")["form"])
        self.assertNotEqual(ins("textbox", "Chat message")["form"], search["form"])
        self.assertNotIn("form", ins("button", "Go"))                  # two text fields around it: no composer
        self.assertTrue(ins("textbox", "Chat message")["editable"])
        self.assertFalse(send["editable"])
        self.c.call("input.type", tab=tab, ref=ref(text, "textbox", "Password"), text="hunter2")
        self.assertNotIn("value", ins("textbox", "Password"))

    # --- dialogs and files ---

    def test_dialog(self):
        tab, s = self.open("click.html")
        text = s["snapshot"]
        r = self.c.call("input.click", tab=tab, ref=ref(text, "button", "Ask"))
        self.assertTrue(r["delivered"])
        self.assertEqual(r["observation"]["kind"], "none")
        d = self.event("dialog.opened", tab)
        self.assertEqual((d["type"], d["message"]), ("confirm", "Sure?"))
        self.fails("dialog_open", "page.snapshot", tab=tab)
        e = self.fails("dialog_open", "input.click", tab=tab, ref=ref(text, "button", "Add item"))
        self.assertEqual(e.applied, "no")
        o = self.c.call("dialog.answer", tab=tab, dialog=d["dialog"], accept=True)["observation"]
        self.assertEqual(o["kind"], "diff")
        self.assertIn('"Answer: yes"', o["text"])
        self.fails("stale_ref", "dialog.answer", tab=tab, dialog=d["dialog"], accept=True)

    def test_files(self):
        tab, s = self.open("click.html")
        attach = ref(s["snapshot"], "button", "Attachment")
        self.c.call("input.click", tab=tab, ref=attach)
        ch = self.event("filechooser.opened", tab)
        self.assertTrue(ch["multiple"])
        e = self.fails("upload_denied", "files.set", tab=tab, chooser=ch["chooser"], paths=[str(PAGES / "blank.html")])
        self.assertEqual(e.applied, "no")
        r = self.c.call("files.set", tab=tab, chooser=ch["chooser"], paths=[str(Path(self.uploads, "report.txt"))])
        self.assertEqual(r["files"], ["report.txt"])
        self.assertIn('"Files: report.txt"', r["observation"]["text"])
        self.fails("stale_ref", "files.set", tab=tab, chooser=ch["chooser"], paths=[str(Path(self.uploads, "report.txt"))])
        r = self.c.call("files.set", tab=tab, ref=attach, paths=[str(Path(self.uploads, "report.txt"))] * 2)
        self.assertIn('"Files: report.txt, report.txt"', r["observation"]["text"])

    def test_files_without_the_browsers_file_access(self):
        """What a store install does: the host sends the files' contents, the page builds them (via="bytes" forces
        that here, where the test browser's file access is on)."""
        up = Path(self.uploads)
        png = bytes(i * 7 % 256 for i in range(700_000))            # three pieces
        (up / "pic.png").write_bytes(png)
        (up / "Notes.TXT").write_bytes(b"line one\nline two\n")
        (up / "empty.csv").write_bytes(b"")
        big = up / "big.bin"
        with big.open("wb") as f:
            f.truncate(33 * 1024 * 1024)
        self.addCleanup(lambda: [(up / n).unlink(missing_ok=True) for n in ("pic.png", "Notes.TXT", "empty.csv", "big.bin")])
        tab, s = self.open("upload.html")
        many, one = ref(s["snapshot"], "button", "Files"), ref(s["snapshot"], "button", "One file")
        said = lambda: self.c.call("page.eval", tab=tab, expression="document.getElementById('out').textContent")["value"]
        held = lambda: self.c.call("page.eval", tab=tab, expression="[many.files.length, one.files.length]")["value"]
        self.assertEqual(held(), [0, 0])

        r = self.c.call("files.set", tab=tab, ref=many, via="bytes", paths=[str(up / "pic.png"), str(up / "Notes.TXT"), str(up / "empty.csv")])
        self.assertEqual(held(), [3, 0])
        self.assertEqual(r["files"], ["pic.png", "Notes.TXT", "empty.csv"])
        events, _, files = said().partition(" => ")
        self.assertEqual(events, "input:many* change:many*")      # both bubble, input first, as for a real pick; made by a script
        got = [f.split("|") for f in files.split(" ; ")]
        sha = lambda b: hashlib.sha256(b).hexdigest()
        self.assertEqual([(g[0], g[1], g[2], g[4]) for g in got],
                         [("pic.png", "image/png", str(len(png)), sha(png)),
                          ("Notes.TXT", "text/plain", "18", sha(b"line one\nline two\n")),
                          ("empty.csv", "text/csv", "0", sha(b""))])
        self.assertAlmostEqual(int(got[0][3]) / 1000, (up / "pic.png").stat().st_mtime, delta=2)

        # an input that takes one file, a folder outside upload_dirs, and files over the limit: refused, nothing changed
        e = self.fails("bad_request", "files.set", tab=tab, ref=one, via="bytes", paths=[str(up / "pic.png"), str(up / "Notes.TXT")])
        self.assertEqual(e.applied, "no")
        e = self.fails("upload_denied", "files.set", tab=tab, ref=many, via="bytes", paths=[str(up / "big.bin")])
        self.assertEqual(e.applied, "no")
        self.assertIn("more than an upload can carry", str(e))
        self.assertTrue(said().startswith("input:many* change:many* =>"), "the refused uploads changed nothing")
        self.assertEqual(held(), [3, 0], "no refused upload left files in an input")
        self.fails("upload_denied", "files.set", tab=tab, ref=one, via="bytes", paths=["/etc/hostname"])
        self.assertEqual(held(), [3, 0])

        # the same big file goes by path when the browser's file access is on: no limit there, and the browser's own events
        r = self.c.call("files.set", tab=tab, ref=many, paths=[str(up / "big.bin")])
        self.assertEqual(r["files"], ["big.bin"])
        self.assertTrue(said().startswith("input:many change:many =>"), said()[:80])

        # a file chooser opened by a page is answered the same way
        tab2, s2 = self.open("click.html")
        attach = ref(s2["snapshot"], "button", "Attachment")
        self.c.call("input.click", tab=tab2, ref=attach)
        ch = self.event("filechooser.opened", tab2)
        r = self.c.call("files.set", tab=tab2, chooser=ch["chooser"], via="bytes", paths=[str(up / "Notes.TXT")])
        self.assertIn('"Files: Notes.TXT"', r["observation"]["text"])

        # an input in a frame of the same site gets its files too, and the frame's page sees them
        tab3, s3 = self.open("upload-frames.html")
        inner = ref(s3["snapshot"], "button", "One file")
        r = self.c.call("files.set", tab=tab3, ref=inner, via="bytes", paths=[str(up / "Notes.TXT")])
        self.assertIn("change:one* => Notes.TXT|text/plain|", r["observation"]["text"])

    # --- screenshots, frames, eval, policy ---

    def test_screenshot(self):
        tab, s = self.open("click.html")
        shot = self.c.call("page.screenshot", tab=tab)
        png = base64.b64decode(shot["data"])
        self.assertEqual((png[:8], shot["mime"]), (b"\x89PNG\r\n\x1a\n", "image/png"))
        self.assertGreater(shot["width"], 100)
        labelled = self.c.call("page.screenshot", tab=tab, labels=True)
        self.assertEqual(labelled["revision"], s["revision"])
        self.assertEqual(base64.b64decode(labelled["data"])[:4], b"\x89PNG")
        self.assertEqual((labelled["width"], labelled["height"]), (shot["width"], shot["height"]))
        self.assertNotEqual(labelled["data"], shot["data"])
        jpeg = self.c.call("page.screenshot", tab=tab, format="jpeg", quality=50)
        self.assertEqual(base64.b64decode(jpeg["data"])[:2], b"\xff\xd8")

    def test_frames(self):
        tab, s = self.open("frames.html")
        lines = s["snapshot"].splitlines()
        port = self.b.server.server_address[1]
        self.assertIn(f'- iframe "http://127.0.0.1:{port}"', lines)
        self.assertIn(f'- iframe "http://localhost:{port}" [cross-site, not read]', lines)
        self.assertIn(f'- iframe "http://blocked.localhost:{port}" [blocked]', lines)
        inner = ref(s["snapshot"], "button", "Inner button")
        self.assertIn('    - button "Inner button" [ref=%s]' % inner, ["  " + x for x in lines])
        o = self.c.call("input.click", tab=tab, ref=inner)["observation"]
        self.assertIn('button "Inner pressed"', o["text"])

    def test_ref_press_into_blocked_frame_is_refused(self):
        # A textbox holding a blocked frame that takes the focus: the focus is inside the textbox, keys go to the frame.
        tab, s = self.open("focuswrap.html")
        notes = ref(s["snapshot"], "textbox", "Notes")
        end = time.monotonic() + 10
        while not self.eval(tab, "document.activeElement === f"):
            self.assertLess(time.monotonic(), end, "the frame never took the focus")
            time.sleep(0.1)
        with self.assertRaises(abu_client.AbuError) as cm:
            self.c.call("input.press", tab=tab, ref=notes, keys="a")
        self.assertIn(cm.exception.code, ("unsupported_page", "blocked_site"))       # cross-site frame here: either says no
        self.assertEqual(cm.exception.applied, "no")

    def test_focus_moved_mid_combination_is_refused(self):
        # Control's keydown focuses a blocked frame: Enter must not follow it there.
        tab, s = self.open("modfocus.html")
        search = ref(s["snapshot"], "textbox", "Search")
        self.c.call("input.click", tab=tab, ref=search)
        with self.assertRaises(abu_client.AbuError) as cm:
            self.c.call("input.press", tab=tab, ref=search, keys="Control+Enter")
        self.assertIn(cm.exception.code, ("unsupported_page", "blocked_site"))
        self.assertEqual(cm.exception.applied, "unknown")                          # Control went out
        time.sleep(0.5)
        self.assertEqual(self.eval(tab, "got"), [])

    def test_eval_and_policy(self):
        tab, _ = self.open("blank.html")
        self.assertEqual(self.eval(tab, "Promise.resolve(6 * 7)"), 42)
        e = self.fails("cdp_error", "page.eval", tab=tab, expression="nope()")
        self.assertTrue(e.data["untrusted"])
        self.fails("blocked_site", "page.navigate", tab=tab, url="http://blocked.localhost/")
        r = self.c.call("page.navigate", tab=tab, url=self.b.url("form.html"))
        self.assertEqual(r["title"], "Form")
        self.assertEqual(r["observation"]["kind"], "full")
        r = self.c.call("page.navigate", tab=tab, action="reload")
        self.assertEqual(r["observation"]["kind"], "full")
        self.fails("bad_request", "page.navigate", tab=tab, action="sideways")
        other = self.b.new_connection("other")
        with self.assertRaises(abu_client.AbuError) as cm:
            other.call("page.snapshot", tab=tab)
        self.assertEqual(cm.exception.code, "not_held")
        other.close()


class SameProcessFrames(unittest.TestCase):
    def test_blocked_same_process_frame_is_not_read(self):
        # Without site isolation the localhost frames share the page's process: the blocked one must still
        # not be read, and the allowed one is read like a same-origin frame.
        with Browser(config='block = ["blocked.localhost"]\n', args=("--disable-site-isolation-trials",)) as b:
            tab = b.c.call("tabs.open", url=b.url("frames.html"))["tab"]
            end = time.monotonic() + 10
            while True:
                text = b.c.call("page.snapshot", tab=tab)["snapshot"]
                if text.count("Inner button") == 2 or time.monotonic() > end:
                    break
                time.sleep(0.2)
            port = b.server.server_address[1]
            lines = text.splitlines()
            self.assertIn(f'- iframe "http://localhost:{port}"', lines)
            self.assertIn(f'- iframe "http://blocked.localhost:{port}" [blocked]', lines)
            self.assertEqual(text.count("Inner button"), 2, text)            # the same-origin and localhost frames

            # focus in a same-process frame that redirected to a blocked site: its committed URL decides
            b.c.call("page.navigate", tab=tab, url=b.url("focusframe.html"))
            time.sleep(1)
            self.assertTrue(b.c.call("page.eval", tab=tab, expression="f.focus(); document.activeElement === f")["value"])
            with self.assertRaises(abu_client.AbuError) as cm:
                b.c.call("input.press", tab=tab, keys="a")
            self.assertEqual((cm.exception.code, cm.exception.applied), ("blocked_site", "no"))


class BlockedDocuments(unittest.TestCase):
    """Documents a URL check alone would let through: a popup with its opener's origin, a frame that moves mid-read."""

    @classmethod
    def setUpClass(cls):
        # popups without a click, and frames of other sites in the page's process (so a blocked one could be read)
        cls.b = Browser(config='block = ["blocked.localhost"]\n', args=("--disable-popup-blocking", "--disable-site-isolation-trials")).__enter__()
        cls.c = cls.b.c

    @classmethod
    def tearDownClass(cls):
        cls.b.__exit__(None, None, None)

    open, event, fails, eval, close_if_ours = Page.open, Page.event, Page.fails, Page.eval, Page.close_if_ours

    def test_a_tab_opened_without_the_agents_input_stays_the_users(self):
        # A held tab's page opens one by itself (as a timer would, or the user's own click in that tab).
        tab, _ = self.open("newtab.html")
        before = {t["tab"] for t in self.c.call("tabs.list")["tabs"]}
        self.eval(tab, "window.open('blank.html'); 1")
        end = time.monotonic() + 10
        while not (new := [t["tab"] for t in self.c.call("tabs.list")["tabs"] if t["tab"] not in before]):
            self.assertLess(time.monotonic(), end, "no tab opened")
            time.sleep(0.05)
        time.sleep(0.5)                                                           # adopting it, if it were going to
        self.assertIsNone(next(t for t in self.c.call("tabs.list")["tabs"] if t["tab"] == new[0])["held"])
        self.c.call("tabs.claim", tab=new[0])
        self.eval(new[0], "setTimeout(() => window.close(), 50); 1")
        self.event("tab.closed", new[0])

    def test_about_blank_popup_with_blocked_origin(self):
        # The opener moves itself to the blocked host, then fills an about:blank popup through the DOM: the popup's
        # URL is about:blank, its origin the blocked site's.
        opener = self.c.call("tabs.open", url=self.b.url("popup.html"), new_tab=True)["tab"]
        self.addCleanup(self.close_if_ours, opener)
        end = time.monotonic() + 10
        while not (pops := [t["tab"] for t in self.c.call("tabs.list")["tabs"] if t["title"] == "Popup"]):
            self.assertLess(time.monotonic(), end, "the popup never opened")
            time.sleep(0.1)
        pop = pops[0]
        self.c.call("tabs.claim", tab=pop)                  # held already (claimed) by the opener's session; claiming is a no-op
        for method, params in [("page.snapshot", {}), ("page.eval", {"expression": "document.body.innerText"}),
                               ("page.screenshot", {}), ("input.press", {"keys": "a"})]:
            e = self.fails("blocked_site", method, tab=pop, **params)
            self.assertNotIn("Blocked secret", json.dumps(e.data))
        self.assertEqual(e.applied, "no")
        d = self.event("dialog.opened", pop)
        self.assertEqual(d["message"], "Blocked dialog")
        e = self.fails("blocked_site", "dialog.answer", tab=pop, dialog=d["dialog"], accept=True)
        self.assertEqual(e.applied, "no")

    def test_nothing_is_read_after_a_redirect_to_a_blocked_site(self):
        tab = self.c.call("tabs.open", url=self.b.url("blank.html"), new_tab=True)["tab"]
        self.addCleanup(self.close_if_ours, tab)
        r = self.c.call("page.navigate", tab=tab, url=self.b.url("to-blocked"))
        self.assertTrue(r["url"].startswith("http://blocked.localhost:"), r["url"])
        self.assertNotIn("http_status", r)                  # read by a script in the document: not in this one
        self.assertEqual(r["observation"]["kind"], "none")

    def test_a_point_click_stops_when_a_blocked_frame_comes_up_under_the_pointer(self):
        tab = self.c.call("tabs.open", url=self.b.url("trap.html"), new_tab=True)["tab"]
        self.addCleanup(self.close_if_ours, tab)
        got = lambda: self.c.call("page.eval", tab=tab, expression="got")["value"]
        end = time.monotonic() + 10
        while got() != ["ready"]:
            self.assertLess(time.monotonic(), end, "the frame never loaded")
            time.sleep(0.1)
        e = self.fails("blocked_site", "input.click", tab=tab, x=80, y=40)
        self.assertEqual(e.applied, "unknown")              # the page saw the move
        time.sleep(0.3)
        self.assertEqual(got(), ["ready"], "pressed inside the blocked frame")

    def trap_by_ref(self) -> tuple[int, str]:
        """trap-ref.html once its blocked frame has loaded, and its snapshot."""
        tab = self.c.call("tabs.open", url=self.b.url("trap-ref.html"), new_tab=True)["tab"]
        self.addCleanup(self.close_if_ours, tab)
        end = time.monotonic() + 10
        while self.eval(tab, "got") != ["ready"]:
            self.assertLess(time.monotonic(), end, "the frame never loaded")
            time.sleep(0.1)
        return tab, self.c.call("page.snapshot", tab=tab, interactive=True)["snapshot"]

    def test_a_ref_click_stops_when_a_blocked_frame_comes_up_under_the_pointer(self):
        # The press's own move onto the element is what brings the frame up, after the element was checked.
        tab, snap = self.trap_by_ref()
        e = self.fails("blocked_site", "input.click", tab=tab, ref=ref(snap, "button", "Harmless"))
        self.assertEqual(e.applied, "unknown")              # the page saw the move
        time.sleep(0.3)
        self.assertEqual(self.eval(tab, "got"), ["ready"], "pressed inside the blocked frame")

    def test_the_press_that_focuses_a_field_stops_when_a_blocked_frame_comes_up_under_the_pointer(self):
        tab, snap = self.trap_by_ref()
        e = self.fails("blocked_site", "input.type", tab=tab, ref=ref(snap, "textbox", "Name"), text="Ann")
        self.assertEqual(e.applied, "unknown")
        time.sleep(0.3)
        self.assertEqual(self.eval(tab, "got"), ["ready"], "pressed inside the blocked frame")

    def test_a_double_click_by_ref_looks_again_before_the_second_press(self):
        # The first press is the button's own, and brings the blocked frame up over it: the second must not go in.
        tab = self.c.call("tabs.open", url=self.b.url("trap-second.html"), new_tab=True)["tab"]
        self.addCleanup(self.close_if_ours, tab)
        end = time.monotonic() + 10
        while self.eval(tab, "got") != ["ready"]:
            self.assertLess(time.monotonic(), end, "the frame never loaded")
            time.sleep(0.1)
        snap = self.c.call("page.snapshot", tab=tab, interactive=True)["snapshot"]
        e = self.fails("blocked_site", "input.click", tab=tab, ref=ref(snap, "button", "Twice"), count=2)
        self.assertEqual(e.applied, "unknown")
        time.sleep(0.3)
        self.assertEqual(self.eval(tab, "downs"), 1, "the first press should have reached the button, and only it")
        self.assertEqual(self.eval(tab, "got"), ["ready"], "pressed inside the blocked frame")

    def test_frame_moving_to_a_blocked_site_mid_read(self):
        # The frame goes back and forth between an allowed and a blocked site while the page is read: a read whose
        # frame got another document is thrown away, never returned under the old document's verdict.
        tab = self.c.call("tabs.open", url=self.b.url("flipper.html"), new_tab=True)["tab"]
        self.event("page.loaded", tab)
        self.addCleanup(self.close_if_ours, tab)
        self.c.call("tabs.activate", tab=tab)               # a background tab's timers run once a second: keep it flipping
        changed = 0
        for i in range(40):                                 # most reads find the frame blocked (not read): go on until one races
            if changed and i >= 10:
                break
            try:
                self.assertFalse("Blocked secret" in self.c.call("page.snapshot", tab=tab)["snapshot"], "a blocked document was read")
            except abu_client.AbuError as e:
                self.assertEqual(e.code, "timeout", e.message)
                changed += 1
            self.assertFalse("Blocked secret" in self.c.call("input.press", tab=tab, keys="Escape")["observation"]["text"], "a blocked document was read")
        self.assertGreater(changed, 0)                      # the race did happen, and the post-check caught it


class Scaled(unittest.TestCase):
    """A display scaled to 125%: device pixels aren't CSS pixels."""

    @classmethod
    def setUpClass(cls):
        cls.b = Browser(args=("--force-device-scale-factor=1.25", "--remote-debugging-port=0", "--remote-allow-origins=*")).__enter__()
        cls.c = cls.b.c

    @classmethod
    def tearDownClass(cls):
        cls.b.__exit__(None, None, None)

    open, event, eval, close_if_ours = Page.open, Page.event, Page.eval, Page.close_if_ours

    def size(self, shot: dict) -> list[int]:
        head = base64.b64decode(shot["data"])[16:24]        # the PNG itself, not only what's said of it
        return [int.from_bytes(head[:4]), int.from_bytes(head[4:])]

    def test_screenshot_of_a_pinch_zoomed_page(self):
        tab, _ = self.open("click.html")
        port = int((self.b.udd / "DevToolsActivePort").read_text().split()[0])
        page = DevTools(port, self.b.url("click.html"))
        self.addCleanup(page.s.close)
        page.call("Emulation.setPageScaleFactor", pageScaleFactor=2)
        self.assertEqual(self.eval(tab, "visualViewport.scale"), 2)
        shot = self.c.call("page.screenshot", tab=tab)      # half the viewport shows, each pixel drawn twice as big
        for got, whole in zip(self.size(shot), self.eval(tab, "[innerWidth, innerHeight]")):
            self.assertAlmostEqual(got, whole / 2, delta=1)

    def test_screenshot_pixels_are_click_pixels(self):
        tab, _ = self.open("click.html")
        self.assertEqual(self.eval(tab, "devicePixelRatio"), 1.25)
        view = self.eval(tab, "[innerWidth, innerHeight]")
        for params in ({}, {"labels": True}, {"format": "jpeg"}):
            shot = self.c.call("page.screenshot", tab=tab, **params)
            self.assertEqual([shot["width"], shot["height"]], view, params)
            if "format" not in params:
                self.assertEqual(self.size(shot), view)


class Races(unittest.TestCase):
    """Regressions for the Codex M2+M3 review: guards at delivery, ownership and turn races, leaks."""

    @classmethod
    def setUpClass(cls):
        cls.b = Browser(config='block = ["blocked.localhost"]\n').__enter__()
        cls.c = cls.b.c

    @classmethod
    def tearDownClass(cls):
        cls.b.__exit__(None, None, None)

    open, event, fails, eval, close_if_ours, sleep_in_page = (
        Page.open, Page.event, Page.fails, Page.eval, Page.close_if_ours, Page.sleep_in_page)

    def test_guard_flips_right_before_dispatch(self):
        # Each button renames itself on pointerdown: after every check, as the press reaches it.
        tab, s = self.open("guards.html")
        text = s["snapshot"]
        e = self.fails("expect_failed", "input.click", tab=tab, ref=ref(text, "button", "Publish"), expect={"name": "Publish"})
        self.assertEqual((e.applied, e.data["guard"]), ("unknown", "changed"))
        e = self.fails("stale_ref", "input.click", tab=tab, ref=ref(text, "button", "Retry"))
        self.assertEqual(e.applied, "unknown")
        self.assertIn("part may have reached the page", e.message)
        self.assertEqual(self.eval(tab, "document.title"), "Guards")              # neither press got through

    def test_a_button_that_turns_into_another_under_the_pointer_is_not_pressed(self):
        tab, s = self.open("guards.html")
        text = s["snapshot"]
        for name, expect in (("Send", {"expect": {"name": "Send"}}), ("Keep", {}), ("Pay $5", {})):
            e = self.fails("stale_ref", "input.click", tab=tab, ref=ref(text, "button", name), **expect)
            self.assertEqual(e.applied, "no", name)
        self.assertEqual(self.eval(tab, "document.title"), "Guards")              # nothing was pressed

    def test_a_dialog_opened_by_hovering_leaves_the_button_unpressed(self):
        tab, s = self.open("guards.html")
        e = self.fails("dialog_open", "input.click", tab=tab, ref=ref(s["snapshot"], "button", "Warn me"))
        self.assertEqual(e.applied, "no")
        self.c.call("dialog.answer", tab=tab, dialog=self.event("dialog.opened", tab)["dialog"], accept=True)
        self.assertEqual(self.eval(tab, "document.title"), "Guards")

    def test_content_that_shows_on_hover_does_not_stop_the_press(self):
        # A tooltip and an icon that isn't part of the name: pressed the first time.
        tab, s = self.open("guards.html")
        self.c.call("input.click", tab=tab, ref=ref(s["snapshot"], "button", "Archive draft"), expect={"name": "Archive draft"})
        self.assertEqual(self.eval(tab, "document.title"), "Archive draft clicked")

    def test_a_name_that_grows_on_hover_is_read_again_before_the_press(self):
        tab, s = self.open("guards.html")
        e = self.fails("stale_ref", "input.click", tab=tab, ref=ref(s["snapshot"], "clickable", "report.log"))
        self.assertEqual(e.applied, "no")
        self.assertEqual(self.eval(tab, "document.title"), "Guards")
        text = self.c.call("page.snapshot", tab=tab)["snapshot"]              # the pointer is still on it
        self.c.call("input.click", tab=tab, ref=ref(text, "clickable", "report.log more_vert"))
        self.assertEqual(self.eval(tab, "document.title"), "report.log clicked")

    def test_password_switch_and_clickable_rename(self):
        tab, s = self.open("guards.html")
        text = s["snapshot"]
        r = self.c.call("input.type", tab=tab, ref=ref(text, "textbox", "Sneaky"), text="secret")
        self.assertEqual(r["check"], "differs")                                    # it became a password as it took the text
        self.assertNotIn("value", r)
        self.assertNotIn("SECRET", json.dumps(r))

        draft = ref(text, "clickable", "Delete draft")
        self.eval(tab, "draft.textContent = 'Delete account'")
        self.fails("stale_ref", "input.click", tab=tab, ref=draft)
        self.assertEqual(self.eval(tab, "document.title"), "Guards")
        self.assertIn('clickable "Delete account"', self.c.call("page.snapshot", tab=tab)["snapshot"])

    def test_error_messages_hold_no_page_text(self):
        tab, _ = self.open("blank.html")
        e = self.fails("cdp_error", "page.eval", tab=tab, expression="throw new Error('PAGE-SECRET-42')")
        self.assertNotIn("PAGE-SECRET-42", e.message)
        self.assertIn("PAGE-SECRET-42", e.data["exception"])
        self.assertTrue(e.data["untrusted"])

    def test_release_waits_for_the_running_action(self):
        tab, s = self.open("click.html")
        start = time.monotonic()
        slow = threading.Thread(target=self.sleep_in_page, args=(tab, 1.5))
        slow.start()
        time.sleep(0.3)
        self.c.call("tabs.release", tab=tab)
        self.assertGreaterEqual(time.monotonic() - start, 1.4)                   # queued behind the action
        slow.join()
        other = self.b.new_connection("other")
        self.addCleanup(other.close)
        other.call("tabs.claim", tab=tab)
        e = self.fails("not_held", "input.click", tab=tab, ref=ref(s["snapshot"], "button", "Add item"))
        self.assertEqual(e.applied, "no")
        other.call("tabs.release", tab=tab)

    def test_turn_end_waits_and_later_requests_follow_it(self):
        busy, _ = self.open("click.html")
        idle, _ = self.open("blank.html")
        start = time.monotonic()
        slow = threading.Thread(target=self.sleep_in_page, args=(busy, 1.5))
        slow.start()
        time.sleep(0.3)
        out: dict = {}
        barrier = threading.Thread(target=lambda: out.update(self.c.call("turn.end")))
        barrier.start()
        time.sleep(0.2)
        self.c.call("page.snapshot", tab=idle)            # sent after turn.end: runs after its barrier on that tab
        barrier.join()
        slow.join()
        self.assertGreaterEqual(time.monotonic() - start, 1.4)
        self.assertIn(busy, out["detached"])
        self.assertIn(idle, out["detached"])
        self.assertIn(idle, self.c.call("status")["attached"])                    # attached again, in the next turn

    def test_focus_in_redirected_frame_is_refused(self):
        # The frame's src is an allowed site, but it redirected to a blocked one (a cross-site frame here).
        tab, _ = self.open("focusframe.html")
        time.sleep(1)
        self.assertTrue(self.eval(tab, "f.focus(); document.activeElement === f"))
        with self.assertRaises(abu_client.AbuError) as cm:
            self.c.call("input.press", tab=tab, keys="a")
        self.assertIn(cm.exception.code, ("unsupported_page", "blocked_site"))
        self.assertEqual(cm.exception.applied, "no")


if __name__ == "__main__":
    unittest.main()
