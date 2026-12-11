"""End-to-end harness: a throwaway Chromium with the extension and the real `abu host`.

Everything lives in a fresh temp folder: user-data-dir, HOME and every XDG_* variable (the socket folder
included), and the native messaging manifest (under the user-data-dir, where a custom-data-dir Chromium
looks). Test pages are served from tests/e2e/pages on 127.0.0.1. Only processes started here are stopped.

    with Browser() as b:                 # headless; Browser(headed=True) for app windows; extensions=(more,)
        tab = b.c.call("tabs.open", url=b.url("form.html"))["tab"]
"""

from __future__ import annotations

import functools
import http.server
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
import abu_client  # noqa: E402

ABU = ROOT / "target" / "debug" / "abu"
EXT = ROOT / "extension" / "dist"
PAGES = Path(__file__).resolve().parent / "pages"
FIXTURES = Path(__file__).resolve().parent / "fixtures"
EXT_ID = "donbilffiffmfmjlggnbhllhgelpdpim"
REAL_RUNTIME_DIR = os.environ.get("XDG_RUNTIME_DIR", "")      # before a Browser overrides it, for a relative WAYLAND_DISPLAY
CHROMIUM = shutil.which("chromium") or shutil.which("chromium-browser")


class _Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.path.startswith("/to-landed"):      # 302 to blank.html?landed, like localhost:3000 → /login
            self.send_response(302)
            self.send_header("Location", "/blank.html?landed")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.path.startswith("/to-blocked"):     # 302 to a host the tests that use it block
            self.send_response(302)
            self.send_header("Location", f"http://blocked.localhost:{self.server.server_address[1]}/blank.html")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.path.startswith("/slow"):           # nothing at all for 2 s, then a page
            time.sleep(2)
            body = b"<!doctype html><title>Slow page</title><h1>Slow page</h1><button>Slow button</button>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except BrokenPipeError:                 # the tab was closed first
                pass
            return
        if self.path.startswith("/api"):            # JSON after ?ms= milliseconds: {"n": ?n=}
            q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            time.sleep(int(q.get("ms", ["0"])[0]) / 1000)
            body = json.dumps({"n": int(q.get("n", ["0"])[0])}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except BrokenPipeError:                 # the tab was closed first
                pass
            return
        if self.path.startswith("/download"):       # a file to save, whatever the query
            body = b"a file\n"
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", 'attachment; filename="file.bin"')
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()


class Browser:
    def __init__(self, headed: bool = False, session: str = "e2e", config: str = "", args: tuple[str, ...] = (),
                 extensions: tuple[Path, ...] = ()):
        self.headed, self.session, self.config, self.args, self.extensions = headed, session, config, args, extensions
        self.procs: list[subprocess.Popen] = []

    def __enter__(self) -> "Browser":
        assert CHROMIUM, "chromium isn't installed"
        assert ABU.exists(), "build abu first: cargo build -j2"
        assert (EXT / "manifest.json").exists(), "build the extension first: (cd extension && node build.mjs)"
        self.dir = Path(tempfile.mkdtemp(prefix="abu-e2e-"))
        home = self.dir / "home"
        self.env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_DATA_HOME": str(home / ".local/share"),
            "XDG_CACHE_HOME": str(home / ".cache"),
            "XDG_STATE_HOME": str(home / ".local/state"),
            "XDG_RUNTIME_DIR": str(self.dir / "run"),
        }
        for k in ("DISPLAY", "WAYLAND_DISPLAY", "XDG_SESSION_TYPE"):
            if self.headed and k in os.environ:
                self.env[k] = os.environ[k]
        wayland = self.env.get("WAYLAND_DISPLAY", "")
        if wayland and not wayland.startswith("/"):     # it's relative to the real XDG_RUNTIME_DIR, overridden below
            self.env["WAYLAND_DISPLAY"] = os.path.join(REAL_RUNTIME_DIR, wayland)
        (self.dir / "run").mkdir(mode=0o700)
        if self.config:
            (home / ".config/abu").mkdir(parents=True)
            (home / ".config/abu/config.toml").write_text(self.config)
        self.udd = self.dir / "udd"
        (self.udd / "NativeMessagingHosts").mkdir(parents=True)
        (self.udd / "NativeMessagingHosts" / "dev.auren.abu.json").write_text(json.dumps({
            "name": "dev.auren.abu", "description": "abu e2e", "path": str(ABU), "type": "stdio",
            "allowed_origins": [f"chrome-extension://{EXT_ID}/"]}))
        handler = functools.partial(_Quiet, directory=str(PAGES))
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.launch("about:blank")
        os.environ["XDG_RUNTIME_DIR"] = self.env["XDG_RUNTIME_DIR"]     # for abu_client discovery
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and not abu_client.connections():
            time.sleep(0.1)
        hosts = abu_client.connections()
        assert hosts, "the extension never connected to abu host"
        self.host = hosts[0]
        self.c = abu_client.Connection(self.host, self.session)
        return self

    def launch(self, *args: str) -> subprocess.Popen:
        """Starts Chromium on this user-data-dir (a second launch hands its args to the running one)."""
        cmd = [CHROMIUM, f"--user-data-dir={self.udd}", "--no-first-run", "--no-default-browser-check",
               "--disable-features=DisableLoadExtensionCommandLineSwitch", f"--load-extension={','.join(map(str, (EXT, *self.extensions)))}",
               "--password-store=basic", "--disable-background-networking"]
        if not self.headed:
            cmd.append("--headless=new")
        p = subprocess.Popen(cmd + list(self.args) + list(args), env=self.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                             start_new_session=True)
        self.procs.append(p)
        return p

    def app_window(self, url: str) -> None:
        """Opens `url` as an --app window (headed only), like an Omarchy web app."""
        assert self.headed, "app windows need Browser(headed=True)"
        self.launch(f"--app={url}").wait(timeout=10)

    def url(self, page: str) -> str:
        return f"http://127.0.0.1:{self.server.server_address[1]}/{page}"

    def abu(self, *args: str, timeout: float = 60) -> subprocess.CompletedProcess:
        """Runs the abu binary with this browser's environment (never the real HOME or sockets)."""
        return subprocess.run([str(ABU), *args], env=self.env, capture_output=True, text=True, timeout=timeout, stdin=subprocess.DEVNULL)

    def new_connection(self, session: str) -> abu_client.Connection:
        return abu_client.Connection(self.host, session)

    def __exit__(self, *exc) -> None:
        try:
            self.c.close()
        except Exception:
            pass
        for p in reversed(self.procs):
            if p.poll() is None:
                os.killpg(p.pid, signal.SIGTERM)
                try:
                    p.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    os.killpg(p.pid, signal.SIGKILL)
        self.server.shutdown()
        self.server.server_close()
        for _ in range(5):                      # Chromium's last writes can race the first removal
            shutil.rmtree(self.dir, ignore_errors=True)
            if not self.dir.exists():
                break
            time.sleep(0.5)
