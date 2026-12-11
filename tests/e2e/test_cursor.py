"""The agent's cursor: drawn where abu acts, and invisible to abu itself (snapshots, hit tests, diffs, screenshots).

A second DevTools client (Chromium's --remote-debugging-port, on the throwaway browser) takes the screenshots that
show what a person sees; abu's own page.screenshot must not show the cursor.
"""

import base64
import json
import os
import re
import socket
import struct
import time
import unittest
import urllib.request
import zlib

from harness import Browser

SESSION = "cursor-agent-7"
INK = (0x4D, 0x62, 0xCC)                                    # the cursor's colour (cursor.ts)


def ref(snapshot: str, role: str, name: str) -> str:
    m = re.search(re.escape(f"- {role} {json.dumps(name)} [ref=") + r"(e\d+)\]", snapshot)
    assert m, f"no {role} {name!r} in:\n{snapshot}"
    return m.group(1)


def png_pixels(data: bytes) -> tuple[int, int, list[bytes]]:
    """Width, height and rows (RGB or RGBA bytes) of an 8-bit PNG: enough for a screenshot."""
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    pos, idat, w = 8, b"", 0
    while pos < len(data):
        n, kind = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + n]
        if kind == b"IHDR":
            w, h, depth, color = struct.unpack(">IIBB", body[:10])
            assert depth == 8 and color in (2, 6), (depth, color)
            bpp = 3 if color == 2 else 4
        elif kind == b"IDAT":
            idat += body
        pos += 12 + n
    raw, rows, prev, stride = zlib.decompress(idat), [], bytearray(w * bpp), w * bpp
    for y in range(h):
        f, line = raw[y * (stride + 1)], bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for i in range(stride):
            a = line[i - bpp] if i >= bpp else 0
            b, c = prev[i], prev[i - bpp] if i >= bpp else 0
            if f == 1:
                line[i] = (line[i] + a) & 255
            elif f == 2:
                line[i] = (line[i] + b) & 255
            elif f == 3:
                line[i] = (line[i] + (a + b) // 2) & 255
            elif f == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        rows.append(bytes(line))
        prev = line
    return w, h, [r if bpp == 3 else b"".join(r[i:i + 3] for i in range(0, len(r), 4)) for r in rows]


def ink_pixels(png: bytes, x: float, y: float, scale: float = 1, radius: int = 40) -> list[tuple]:
    """The pixels of the cursor's colour within `radius` CSS px of (x, y), as (dx, dy, rgb) from it."""
    w, h, rows = png_pixels(png)
    cx, cy, r = int(x * scale), int(y * scale), int(radius * scale)
    found = []
    for yy in range(max(0, cy - r), min(h, cy + r)):
        row = rows[yy]
        for xx in range(max(0, cx - r), min(w, cx + r)):
            p = row[xx * 3:xx * 3 + 3]
            if all(abs(p[i] - INK[i]) < 40 for i in range(3)):
                found.append((xx - cx, yy - cy, tuple(p)))
    return found


class DevTools:
    """A bare DevTools websocket client for one page target (stdlib only)."""

    def __init__(self, port: int, url: str):
        targets = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list"))
        ws = next(t["webSocketDebuggerUrl"] for t in targets if t["type"] == "page" and t["url"] == url)
        path = ws.split(f"127.0.0.1:{port}", 1)[1]
        self.s = socket.create_connection(("127.0.0.1", port), timeout=20)
        key = base64.b64encode(os.urandom(16)).decode()
        self.s.sendall(f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                       f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode())
        head = b""
        while b"\r\n\r\n" not in head:
            head += self.s.recv(1)
        assert b" 101 " in head.split(b"\r\n")[0], head
        self.next = 0

    def _read(self, n: int) -> bytes:
        out = b""
        while len(out) < n:
            chunk = self.s.recv(n - len(out))
            assert chunk, "devtools closed"
            out += chunk
        return out

    def _message(self) -> dict:
        data = b""
        while True:
            b0, b1 = self._read(2)
            n = b1 & 127
            if n == 126:
                n = struct.unpack(">H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", self._read(8))[0]
            data += self._read(n)
            if b0 & 0x80:
                return json.loads(data)

    def call(self, method: str, **params) -> dict:
        self.next += 1
        body = json.dumps({"id": self.next, "method": method, "params": params}).encode()
        mask = os.urandom(4)
        n = len(body)
        head = bytes([0x81]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n) if n < 65536
                                else bytes([0x80 | 127]) + struct.pack(">Q", n))
        self.s.sendall(head + mask + bytes(c ^ mask[i % 4] for i, c in enumerate(body)))
        while True:
            m = self._message()
            if m.get("id") == self.next:
                assert "error" not in m, m
                return m["result"]

    def screenshot(self) -> bytes:
        return base64.b64decode(self.call("Page.captureScreenshot", format="png")["data"])

    def close(self):
        self.s.close()


def devtools_port(b: Browser) -> int:
    path = b.udd / "DevToolsActivePort"
    end = time.monotonic() + 10
    while not path.exists() and time.monotonic() < end:
        time.sleep(0.1)
    return int(path.read_text().split()[0])


class Cursor(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.b = Browser(session=SESSION, args=("--remote-debugging-port=0",)).__enter__()
        cls.c = cls.b.c

    @classmethod
    def tearDownClass(cls):
        cls.b.__exit__(None, None, None)

    def open(self, page: str = "cursor.html", active: bool = False) -> tuple[int, str]:
        tab = self.c.call("tabs.open", url=self.b.url(page), active=active, new_tab=True)["tab"]
        self.addCleanup(lambda: self.c.call("tabs.close", tab=tab))
        return tab, self.c.call("page.snapshot", tab=tab)["snapshot"]

    def eval(self, tab: int, expression: str):
        return self.c.call("page.eval", tab=tab, expression=expression)["value"]

    def centre(self, tab: int, element: str) -> tuple[float, float]:
        return tuple(self.eval(tab, f"(() => {{ const r = {element}.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; }})()"))

    def test_cursor_shows_and_stays_out_of_abus_way(self):
        tab, before = self.open(active=True)               # the cursor really is drawn where the points are
        self.assertFalse(self.eval(tab, "!!document.querySelector('[abu-cursor]')"))          # nothing before an action
        big = ref(before, "button", "Press here")

        # a hover changes nothing in the page: no diff, settled at once, and the snapshot reads the same
        t0 = time.monotonic()
        r = self.c.call("input.hover", tab=tab, ref=big)
        self.assertLess(time.monotonic() - t0, 1.5)
        self.assertEqual((r["observation"]["kind"], r["observation"]["settled"]), ("none", True))
        self.assertEqual(self.eval(tab, "(() => { const h = document.querySelector('[abu-cursor]'); "
                                        "return [h.getAttribute('aria-hidden'), h.matches(':popover-open'), getComputedStyle(h).pointerEvents]; })()"),
                         ["true", True, "none"])
        self.assertEqual(self.c.call("page.snapshot", tab=tab)["snapshot"], before)
        self.assertEqual(self.c.call("page.snapshot", tab=tab, find="cursor-agent")["found"], 0)

        # the click's diff is the page's change only
        r = self.c.call("input.click", tab=tab, ref=big)
        self.assertTrue(r["delivered"])
        obs = r["observation"]
        self.assertEqual(obs["kind"], "diff")
        changed = [line for line in obs["text"].splitlines() if line[:1] in "+-"]
        self.assertEqual(sorted(c.replace(' ', '') for c in changed), ['+-text:"1"', '--text:"0"'], obs["text"])
        self.assertNotIn(SESSION, obs["text"])

        # points under the arrow and just past it still hit the button (it lets the pointer through)
        x, y = self.centre(tab, "big")
        time.sleep(0.6)                                                                 # the glide is over
        for dx, dy in [(4, 9), (30, 28)]:
            self.assertTrue(self.c.call("input.click", tab=tab, x=x + dx, y=y + dy)["delivered"])
        self.assertEqual(self.eval(tab, "n.textContent"), "3")
        self.assertEqual(self.eval(tab, "document.querySelectorAll('[abu-cursor]').length"), 1)

    def test_screenshots_leave_it_out(self):
        tab, snap = self.open(active=True)                  # a background tab doesn't run the animation it's left on
        dt = DevTools(devtools_port(self.b), self.b.url("cursor.html"))
        self.addCleanup(dt.close)
        scale = self.eval(tab, "devicePixelRatio")
        x, y = self.centre(tab, "big")
        def inked(png):                                     # cursor-coloured pixels around the button's middle
            return set(ink_pixels(png, x, y, scale))

        def shot():
            return base64.b64decode(self.c.call("page.screenshot", tab=tab)["data"])

        page = inked(shot())                                # the bare page: CI renders blue edges on its text
        self.c.call("input.click", tab=tab, ref=ref(snap, "button", "Press here"))
        self.assertEqual(inked(shot()) - page, set())       # right after the click
        time.sleep(0.8)
        self.assertGreater(len(inked(dt.screenshot()) - page), 30)                          # what a person sees
        self.assertEqual(inked(shot()) - page, set())
        self.assertGreater(len(inked(dt.screenshot()) - page), 30)                          # and it's back after

    def test_new_document_gets_it_back(self):
        tab, snap = self.open()
        self.c.call("input.click", tab=tab, ref=ref(snap, "button", "Press here"))
        self.c.call("page.navigate", tab=tab, action="reload")
        self.assertFalse(self.eval(tab, "!!document.querySelector('[abu-cursor]')"))
        snap = self.c.call("page.snapshot", tab=tab)["snapshot"]
        self.c.call("input.type", tab=tab, ref=ref(snap, "textbox", "Note"), text="hello")
        self.assertEqual(self.eval(tab, "note.value"), "hello")
        self.assertEqual(self.eval(tab, "document.querySelectorAll('[abu-cursor]').length"), 1)
        r = self.c.call("input.scroll", tab=tab, direction="down")
        self.assertTrue(r["moved"])
        self.assertEqual(r["observation"]["kind"], "none")

    def test_off_in_config(self):
        with Browser(config="cursor = false\n") as b:
            self.assertFalse(b.c.hello["policy"]["cursor"])
            tab = b.c.call("tabs.open", url=b.url("cursor.html"))["tab"]
            snap = b.c.call("page.snapshot", tab=tab)["snapshot"]
            self.assertTrue(b.c.call("input.click", tab=tab, ref=ref(snap, "button", "Press here"))["delivered"])
            b.c.call("page.screenshot", tab=tab)
            self.assertFalse(b.c.call("page.eval", tab=tab, expression="!!document.querySelector('[abu-cursor]')")["value"])


if __name__ == "__main__":
    unittest.main()
