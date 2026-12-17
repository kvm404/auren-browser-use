//! Integration tests for `abu host`: each test runs the real binary and plays the browser extension on its
//! stdio (native messaging frames) and the clients on its Unix socket (NDJSON). Every test lives in its own
//! throwaway HOME / XDG tree, so nothing here touches real browser folders or the real runtime dir.

use serde_json::{Value, json};
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

const EXTENSION_ID: &str = "donbilffiffmfmjlggnbhllhgelpdpim";
/// The ID the Chrome Web Store gave the listed extension.
const STORE_EXTENSION_ID: &str = "bmmgmgfkcpleokihmkckkpmfkipageam";
const WAIT: Duration = Duration::from_secs(5);

// ---------------------------------------------------------------- sandbox

/// A fresh folder tree for one test, removed on drop.
struct Sandbox {
    root: PathBuf,
}

impl Sandbox {
    fn new() -> Sandbox {
        static N: AtomicU32 = AtomicU32::new(0);
        let root = std::env::temp_dir().join(format!("abu-host-test-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        let _ = fs::remove_dir_all(&root);
        for d in ["home", "config", "data", "cache", "state", "run", "udd"] {
            fs::create_dir_all(root.join(d)).unwrap();
        }
        fs::set_permissions(root.join("run"), fs::Permissions::from_mode(0o700)).unwrap();
        Sandbox { root }
    }

    fn udd(&self) -> PathBuf {
        self.root.join("udd")
    }

    fn abu_dir(&self) -> PathBuf {
        self.root.join("run").join("abu")
    }

    fn write_config(&self, text: &str) {
        let dir = self.root.join("config").join("abu");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("config.toml"), text).unwrap();
    }

    /// Files in the socket folder with this extension, if any.
    fn abu_files(&self, ext: &str) -> Vec<PathBuf> {
        let Ok(rd) = fs::read_dir(self.abu_dir()) else { return vec![] };
        let mut v: Vec<PathBuf> = rd.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|e| e == ext)).collect();
        v.sort();
        v
    }

    /// Waits for the host's socket (its `.sock` and `.json` both exist).
    fn wait_socket(&self) -> PathBuf {
        let end = Instant::now() + WAIT;
        loop {
            if let (Some(s), Some(_)) = (self.abu_files("sock").first(), self.abu_files("json").first()) {
                return s.clone();
            }
            assert!(Instant::now() < end, "no socket appeared in {}", self.abu_dir().display());
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn command(&self) -> Command {
        let r = &self.root;
        let mut c = Command::new(env!("CARGO_BIN_EXE_abu"));
        c.arg("host")
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()))
            .env("HOME", r.join("home"))
            .env("XDG_CONFIG_HOME", r.join("config"))
            .env("XDG_DATA_HOME", r.join("data"))
            .env("XDG_CACHE_HOME", r.join("cache"))
            .env("XDG_STATE_HOME", r.join("state"))
            .env("XDG_RUNTIME_DIR", r.join("run"))
            .env("ABU_HOST_BROWSER", format!("chromium:{}", r.join("udd").display()))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        c
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

// ---------------------------------------------------------------- native messaging

fn write_frame(w: &mut impl Write, v: &Value) {
    let b = serde_json::to_vec(v).unwrap();
    w.write_all(&(b.len() as u32).to_ne_bytes()).unwrap();
    w.write_all(&b).unwrap();
    w.flush().unwrap();
}

fn read_frame(r: &mut impl Read) -> Option<Value> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len).ok()?;
    let mut buf = vec![0u8; u32::from_ne_bytes(len) as usize];
    r.read_exact(&mut buf).ok()?;
    Some(serde_json::from_slice(&buf).expect("host sent invalid JSON"))
}

/// The host process, seen from the extension's side.
struct Ext {
    child: Child,
    stdin: Option<ChildStdin>,
    frames: Receiver<Value>,
    stderr: Receiver<String>,
    /// What the probe answer says the extension's API is.
    api: Option<u32>,
}

impl Ext {
    fn spawn(sb: &Sandbox) -> Ext {
        let mut child = sb.command().spawn().expect("can't start abu");
        let mut out = child.stdout.take().unwrap();
        let mut err = child.stderr.take().unwrap();
        let (tx, frames) = channel();
        std::thread::spawn(move || {
            while let Some(v) = read_frame(&mut out) {
                if tx.send(v).is_err() {
                    break;
                }
            }
        });
        let (etx, stderr) = channel();
        std::thread::spawn(move || {
            let mut s = String::new();
            let _ = err.read_to_string(&mut s);
            let _ = etx.send(s);
        });
        Ext { stdin: child.stdin.take(), child, frames, stderr, api: None }
    }

    /// Spawns the host and completes its startup (probe, policy). Returns the host and the `policy.set` params.
    fn start(sb: &Sandbox) -> (Ext, Value) {
        Ext::start_as(sb, EXTENSION_ID)
    }

    /// `start` with the extension installed under `id`.
    fn start_as(sb: &Sandbox, id: &str) -> (Ext, Value) {
        Ext::start_with(sb, id, None)
    }

    /// `start_as` with an extension that says its API is `api` (an older one says nothing).
    fn start_with(sb: &Sandbox, id: &str, api: Option<u32>) -> (Ext, Value) {
        let mut ext = Ext::spawn(sb);
        ext.api = api;
        ext.answer_probe_as(sb, id);
        let policy = ext.recv();
        assert_eq!(policy["method"], "policy.set", "expected policy.set after identity, got {policy}");
        ext.reply(&policy, json!({}));
        (ext, policy["params"].clone())
    }

    /// Plays the extension's identity step: stores the nonce in profile "Profile 2" and describes the profile.
    fn answer_probe(&mut self, sb: &Sandbox) {
        self.answer_probe_as(sb, EXTENSION_ID);
    }

    fn answer_probe_as(&mut self, sb: &Sandbox, id: &str) {
        let probe = self.recv();
        assert_eq!(probe["method"], "identity.probe");
        let nonce = probe["params"]["nonce"].as_str().expect("probe without a nonce");
        let store = sb.udd().join("Profile 2").join("Local Extension Settings").join(id);
        fs::create_dir_all(&store).unwrap();
        fs::write(store.join("000003.log"), format!("\x01\x02{nonce}\x03")).unwrap();
        fs::write(
            sb.udd().join("Local State"),
            json!({"profile": {"info_cache": {"Profile 2": {"name": "Work", "user_name": "w@example.com"}}}}).to_string(),
        )
        .unwrap();
        let mut answer = json!({"version": "0.1.0", "email": ""});
        if let Some(api) = self.api {
            answer["api"] = json!(api);
        }
        self.reply(&probe, answer);
    }

    fn send(&mut self, v: &Value) {
        write_frame(self.stdin.as_mut().expect("stdin already closed"), v);
    }

    fn reply(&mut self, request: &Value, result: Value) {
        self.send(&json!({"id": request["id"], "result": result}));
    }

    fn recv(&mut self) -> Value {
        self.frames.recv_timeout(WAIT).expect("the host sent nothing to the extension in time")
    }

    /// Asserts the host sends nothing to the extension for a moment.
    fn expect_quiet(&mut self) {
        match self.frames.recv_timeout(Duration::from_millis(300)) {
            Err(RecvTimeoutError::Timeout) => {}
            other => panic!("the host sent something unexpected to the extension: {other:?}"),
        }
    }

    /// Waits for the process to exit; returns its exit code and what it wrote to stderr.
    fn wait_exit(&mut self) -> (Option<i32>, String) {
        let end = Instant::now() + WAIT + Duration::from_secs(2);
        loop {
            if let Some(st) = self.child.try_wait().unwrap() {
                let err = self.stderr.recv_timeout(WAIT).unwrap_or_default();
                return (st.code(), err);
            }
            assert!(Instant::now() < end, "the host didn't exit in time");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

impl Drop for Ext {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

// ---------------------------------------------------------------- clients

struct Client {
    r: BufReader<UnixStream>,
    w: UnixStream,
}

impl Client {
    fn connect(sb: &Sandbox) -> Client {
        let w = UnixStream::connect(sb.wait_socket()).expect("can't connect to the host socket");
        w.set_read_timeout(Some(WAIT)).unwrap();
        w.set_write_timeout(Some(WAIT)).unwrap();
        Client { r: BufReader::new(w.try_clone().unwrap()), w }
    }

    /// Connects and says hello with this session.
    fn open(sb: &Sandbox, session: &str) -> Client {
        let mut c = Client::connect(sb);
        let reply = c.call(json!({"id": "h", "method": "hello", "params": {"session": session}}));
        assert!(reply.get("result").is_some(), "hello failed: {reply}");
        c
    }

    fn send(&mut self, v: &Value) {
        let mut b = serde_json::to_vec(v).unwrap();
        b.push(b'\n');
        self.w.write_all(&b).unwrap();
    }

    /// The next line, or None on end of stream. Panics on a read timeout.
    fn next_line(&mut self) -> Option<Value> {
        let mut line = String::new();
        match self.r.read_line(&mut line) {
            Ok(0) => None,
            Ok(_) => Some(serde_json::from_str(&line).expect("host sent invalid JSON to a client")),
            Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {
                panic!("timed out waiting for the host")
            }
            // The host closes with unread input still queued, which a peer may see as a reset.
            Err(e) if e.kind() == io::ErrorKind::ConnectionReset => None,
            Err(e) => panic!("socket error: {e}"),
        }
    }

    fn recv(&mut self) -> Value {
        self.next_line().expect("the host closed the connection")
    }

    fn call(&mut self, v: Value) -> Value {
        self.send(&v);
        self.recv()
    }

    /// Asserts that nothing arrives for a moment.
    fn expect_quiet(&mut self) {
        self.w.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
        let mut line = String::new();
        match self.r.read_line(&mut line) {
            Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {}
            other => panic!("expected silence, got {other:?} {line:?}"),
        }
        self.w.set_read_timeout(Some(WAIT)).unwrap();
    }
}

fn code(reply: &Value) -> &str {
    reply["error"]["code"].as_str().unwrap_or_else(|| panic!("not an error: {reply}"))
}

// ---------------------------------------------------------------- tests

#[test]
fn startup_publishes_socket_and_sidecar() {
    let sb = Sandbox::new();
    let (ext, policy) = Ext::start(&sb);
    // Uploads default to ~/Downloads (the sandbox's).
    assert!(policy["upload_dirs"][0].as_str().unwrap().ends_with("/home/Downloads"), "{policy}");
    assert_eq!(policy["upload_dirs"].as_array().unwrap().len(), 1);
    assert_eq!((&policy["allow"], &policy["block"], &policy["idle_detach"]), (&json!([]), &json!([]), &json!(30)));
    assert_eq!(policy["cursor"], true, "the agent cursor is on unless config.toml turns it off");

    let sock = sb.wait_socket();
    let name = sock.file_name().unwrap().to_str().unwrap();
    let hash = name.strip_prefix("chromium@").and_then(|n| n.strip_suffix(".profile-2.sock")).unwrap_or_else(|| panic!("odd socket name {name}"));
    assert!(!hash.is_empty() && hash.chars().all(|c| c.is_ascii_hexdigit()), "hash part of {name}");

    let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&sock), 0o600, "socket mode");
    assert_eq!(mode(&sb.abu_dir()), 0o700, "socket folder mode");

    let side: Value = serde_json::from_slice(&fs::read(sock.with_extension("json")).unwrap()).unwrap();
    assert_eq!(side["profile_dir"], "Profile 2");
    assert_eq!(side["profile_name"], "Work");
    assert_eq!(side["email"], "w@example.com");
    assert_eq!(side["browser"], "chromium");
    assert_eq!(side["pid"], ext.child.id());
    assert!(side["instance"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(side["started"].as_u64().is_some_and(|t| t > 0));
}

#[test]
fn an_extension_from_the_store_is_identified_like_the_unpacked_one() {
    let sb = Sandbox::new();
    let (ext, _) = Ext::start_as(&sb, STORE_EXTENSION_ID);
    let sock = sb.wait_socket();
    let side: Value = serde_json::from_slice(&fs::read(sock.with_extension("json")).unwrap()).unwrap();
    assert_eq!((&side["profile_dir"], &side["profile_name"], &side["email"]), (&json!("Profile 2"), &json!("Work"), &json!("w@example.com")));
    let mut c = Client::connect(&sb);
    let r = c.call(json!({"id": 1, "method": "hello", "params": {"session": "auren", "client": "test"}}));
    assert_eq!(r["result"]["identity"]["profile_dir"], "Profile 2");
    drop(ext);
}

#[test]
fn hello_handshake() {
    let sb = Sandbox::new();
    sb.write_config("block = [\"bank.com\"]\n");
    let (_ext, _) = Ext::start(&sb);
    let mut c = Client::connect(&sb);

    let r = c.call(json!({"id": 1, "method": "tabs.list", "params": {}}));
    assert_eq!(code(&r), "no_hello");
    assert_eq!(r["id"], 1);

    let r = c.call(json!({"id": 2, "method": "hello", "params": {}}));
    assert_eq!(code(&r), "bad_request");
    let r = c.call(json!({"id": 3, "method": "hello", "params": {"session": ""}}));
    assert_eq!(code(&r), "bad_request");

    // The failed attempts leave the connection able to say hello properly.
    let r = c.call(json!({"id": 4, "method": "hello", "params": {"session": "auren", "client": "test"}}));
    assert_eq!(r["id"], 4);
    let res = &r["result"];
    assert_eq!(res["protocol"], 1);
    assert_eq!(res["extension"], "0.1.0");
    assert_eq!(res["identity"]["profile_dir"], "Profile 2");
    assert_eq!(res["identity"]["profile_name"], "Work");
    assert_eq!(res["identity"]["email"], "w@example.com");
    assert_eq!(res["policy"]["block"], json!(["bank.com"]));
    assert_eq!(res["policy"]["idle_detach"], 30);

    let r = c.call(json!({"id": 5, "method": "hello", "params": {"session": "auren"}}));
    assert_eq!(code(&r), "bad_request", "a second hello");
}

#[test]
fn relay_rewrites_ids_and_adds_session() {
    let sb = Sandbox::new();
    let (mut ext, _) = Ext::start(&sb);
    let mut c = Client::open(&sb, "s1");

    c.send(&json!({"id": "a1", "method": "tabs.list", "params": {"window": 3}}));
    let req = ext.recv();
    assert!(req["id"].is_u64(), "the host's id is numeric: {req}");
    assert_eq!(req["method"], "tabs.list");
    assert_eq!(req["params"], json!({"window": 3}));
    assert_eq!(req["session"], "s1");

    ext.reply(&req, json!({"tabs": []}));
    let r = c.recv();
    assert_eq!(r, json!({"id": "a1", "result": {"tabs": []}}));

    // Params pass through untouched, whatever the method knows of them (turn.end's keep_cancel).
    c.send(&json!({"id": "t1", "method": "turn.end", "params": {"keep_cancel": true}}));
    let req = ext.recv();
    assert_eq!((req["method"].as_str(), &req["params"]), (Some("turn.end"), &json!({"keep_cancel": true})));
    ext.reply(&req, json!({"detached": []}));
    assert_eq!(c.recv(), json!({"id": "t1", "result": {"detached": []}}));

    // An error comes back the same way, under the client's id.
    c.send(&json!({"id": 9, "method": "page.snapshot", "params": {"tab": 1}}));
    let req = ext.recv();
    ext.send(&json!({"id": req["id"], "error": {"code": "not_held", "message": "no"}}));
    let r = c.recv();
    assert_eq!(r["id"], 9);
    assert_eq!(code(&r), "not_held");
}

#[test]
fn concurrent_clients_get_their_own_responses() {
    let sb = Sandbox::new();
    let (mut ext, _) = Ext::start(&sb);
    let mut c1 = Client::open(&sb, "s1");
    let mut c2 = Client::open(&sb, "s2");

    // Same client id on both connections, in flight together.
    c1.send(&json!({"id": "x", "method": "tabs.list", "params": {"who": 1}}));
    c2.send(&json!({"id": "x", "method": "tabs.list", "params": {"who": 2}}));
    let (a, b) = (ext.recv(), ext.recv());
    assert_ne!(a["id"], b["id"], "the host must use distinct ids");
    let by_session = |s: &str| if a["session"] == s { a.clone() } else { b.clone() };
    let (r1, r2) = (by_session("s1"), by_session("s2"));
    assert_eq!(r1["params"]["who"], 1);
    assert_eq!(r2["params"]["who"], 2);

    // Answer out of order.
    ext.reply(&r2, json!({"for": "s2"}));
    ext.reply(&r1, json!({"for": "s1"}));
    assert_eq!(c1.recv(), json!({"id": "x", "result": {"for": "s1"}}));
    assert_eq!(c2.recv(), json!({"id": "x", "result": {"for": "s2"}}));
}

#[test]
fn status_gets_the_identity() {
    let sb = Sandbox::new();
    let (mut ext, _) = Ext::start(&sb);
    let mut c = Client::connect(&sb);
    let hello = c.call(json!({"id": 1, "method": "hello", "params": {"session": "s"}}));

    c.send(&json!({"id": 2, "method": "status", "params": {}}));
    let req = ext.recv();
    assert_eq!(req["method"], "status");
    assert!(req["params"].get("identity").is_none(), "the extension's request carries no identity");
    ext.reply(&req, json!({"extension": "0.1.0", "file_access": false, "attached": [], "sessions": {}}));

    let r = c.recv();
    assert_eq!(r["id"], 2);
    assert_eq!(r["result"]["identity"], hello["result"]["identity"]);
    assert_eq!(r["result"]["file_access"], false);

    // Other methods' results are left alone.
    c.send(&json!({"id": 3, "method": "tabs.list", "params": {}}));
    let req = ext.recv();
    ext.reply(&req, json!({"tabs": []}));
    assert!(c.recv()["result"].get("identity").is_none());
}

#[test]
fn events_go_to_their_session_with_increasing_seq() {
    let sb = Sandbox::new();
    let (mut ext, _) = Ext::start(&sb);
    let mut c1 = Client::open(&sb, "s1");
    let mut c2 = Client::open(&sb, "s2");

    ext.send(&json!({"event": "page.loaded", "session": "s1", "params": {"tab": 7, "url": "https://example.com/"}}));
    ext.send(&json!({"event": "download.finished", "params": {"id": 1}}));
    ext.send(&json!({"event": "tab.closed", "session": "s1", "params": {"tab": 7}}));

    let e1 = c1.recv();
    assert_eq!(e1["event"], "page.loaded");
    assert_eq!(e1["params"]["tab"], 7);
    assert!(e1.get("session").is_none(), "the session is stripped: {e1}");
    let e2 = c1.recv();
    assert_eq!(e2["event"], "download.finished");
    let e3 = c1.recv();
    assert_eq!(e3["event"], "tab.closed");
    let (s1, s2, s3) = (e1["seq"].as_u64().unwrap(), e2["seq"].as_u64().unwrap(), e3["seq"].as_u64().unwrap());
    assert!(s1 < s2 && s2 < s3, "seq must increase: {s1} {s2} {s3}");

    // s2 saw only the sessionless event, with the same seq.
    let d = c2.recv();
    assert_eq!(d["event"], "download.finished");
    assert_eq!(d["seq"], e2["seq"]);
    c2.expect_quiet();
}

#[test]
fn host_only_methods_and_policy() {
    let sb = Sandbox::new();
    sb.write_config("block = [\"bank.com\"]\nupload_dirs = []\n");
    let (mut ext, policy) = Ext::start(&sb);
    assert_eq!(policy["block"], json!(["bank.com"]));
    let mut c = Client::open(&sb, "s1");

    // Clients can't reach the host-only methods (a client must not replace the enforced policy).
    for (i, method) in ["policy.set", "identity.probe", "ping"].into_iter().enumerate() {
        let r = c.call(json!({"id": i, "method": method, "params": {"allow": []}}));
        assert_eq!(code(&r), "unknown_method", "{method}");
    }
    // Uploads are off without upload_dirs; refused by the host with applied "no".
    let r = c.call(json!({"id": "u", "method": "files.set", "params": {"tab": 1, "ref": "e1", "paths": ["/etc/hostname"]}}));
    assert_eq!(code(&r), "upload_denied");
    assert_eq!(r["error"]["applied"], "no");
    ext.expect_quiet();

    // Site lists are the extension's to enforce (with the browser's own URL parser): forwarded as is.
    c.send(&json!({"id": "ok", "method": "tabs.open", "params": {"url": "https://login.bank.com/"}}));
    let req = ext.recv();
    assert_eq!(req["method"], "tabs.open");

    // A page event without a session is dropped, not broadcast.
    ext.send(&json!({"event": "page.loaded", "params": {"tab": 1}}));
    c.expect_quiet();
}

#[test]
fn acting_errors_before_hello_say_applied_no() {
    let sb = Sandbox::new();
    let (_ext, _) = Ext::start(&sb);
    let mut c = Client::connect(&sb);
    let r = c.call(json!({"id": 1, "method": "tabs.open", "params": {"url": "https://example.com/"}}));
    assert_eq!(code(&r), "no_hello");
    assert_eq!(r["error"]["applied"], "no");
}

#[test]
fn oversized_requests_are_refused_and_the_host_keeps_serving() {
    let sb = Sandbox::new();
    let (mut ext, _) = Ext::start(&sb);

    // Over the 1 MiB line limit: the host answers too_large (no usable id) and closes that connection.
    let mut big = Client::open(&sb, "big");
    let text = "x".repeat(1_153_434); // ~1.1 MiB
    let line = json!({"id": "huge", "method": "tabs.list", "params": {"t": text}});
    let mut bytes = serde_json::to_vec(&line).unwrap();
    bytes.push(b'\n');
    let _ = big.w.write_all(&bytes); // the host may hang up before it has read it all
    let r = big.next_line();
    if let Some(r) = r {
        assert_eq!(code(&r), "too_large");
        assert_eq!(r["id"], Value::Null);
    }
    assert!(big.next_line().is_none(), "the connection closes after a line that is too long");

    // A line that fits the socket limit but is over 1 MiB once wrapped for the extension: too_large, and
    // the connection stays usable.
    let mut c = Client::open(&sb, "s1");
    let base = json!({"id": "a", "method": "tabs.list", "params": {"t": ""}}).to_string().len();
    let pad = "y".repeat(1024 * 1024 - 1 - base); // the line, newline included, is exactly 1 MiB
    let r = c.call(json!({"id": "a", "method": "tabs.list", "params": {"t": pad}}));
    assert_eq!(code(&r), "too_large");
    assert_eq!(r["id"], "a");
    ext.expect_quiet();

    // Other clients are unaffected, and so is the one that was refused.
    c.send(&json!({"id": "b", "method": "tabs.list", "params": {}}));
    let req = ext.recv();
    ext.reply(&req, json!({"tabs": []}));
    assert_eq!(c.recv()["id"], "b");
    let mut d = Client::open(&sb, "s2");
    d.send(&json!({"id": "c", "method": "tabs.list", "params": {}}));
    let req = ext.recv();
    ext.reply(&req, json!({"tabs": []}));
    assert_eq!(d.recv()["id"], "c");
}

#[test]
fn second_host_for_the_same_profile_is_refused() {
    let sb = Sandbox::new();
    let (mut first, _) = Ext::start(&sb);

    let mut second = Ext::spawn(&sb);
    second.answer_probe(&sb); // the lock comes after identity and policy
    let policy = second.recv();
    assert_eq!(policy["method"], "policy.set");
    second.reply(&policy, json!({}));
    let t = Instant::now();
    let (exit, err) = second.wait_exit();
    assert!(t.elapsed() < Duration::from_secs(6), "gave up too late");
    assert!(exit.is_some_and(|c| c != 0), "exit code {exit:?}");
    assert!(err.contains("another abu host"), "stderr: {err}");

    // The first host is untouched.
    let mut c = Client::open(&sb, "s1");
    c.send(&json!({"id": 1, "method": "tabs.list", "params": {}}));
    let req = first.recv();
    first.reply(&req, json!({"tabs": []}));
    assert_eq!(c.recv()["id"], 1);
}

#[test]
fn closing_stdin_shuts_the_host_down_cleanly() {
    let sb = Sandbox::new();
    let (mut ext, _) = Ext::start(&sb);
    let c = Client::open(&sb, "s1");
    assert_eq!(sb.abu_files("sock").len(), 1);
    assert_eq!(sb.abu_files("json").len(), 1);

    drop(ext.stdin.take());
    let (exit, err) = ext.wait_exit();
    assert_eq!(exit, Some(0), "stderr: {err}");
    assert!(sb.abu_files("sock").is_empty(), "socket left behind");
    assert!(sb.abu_files("json").is_empty(), "sidecar left behind");
    assert!(UnixStream::connect(sb.abu_dir().join("nothing")).is_err());
    let _ = c.w.shutdown(std::net::Shutdown::Both);
}

#[test]
fn bad_config_stops_the_host_before_probing() {
    let sb = Sandbox::new();
    sb.write_config("blok = [\"bank.com\"]\n");
    let mut ext = Ext::spawn(&sb);
    let (exit, err) = ext.wait_exit();
    assert!(exit.is_some_and(|c| c != 0), "exit code {exit:?}");
    assert!(err.contains("config.toml"), "stderr: {err}");
    // No probe was sent: the stdout pipe closed without a single frame.
    assert!(matches!(ext.frames.recv_timeout(WAIT), Err(RecvTimeoutError::Disconnected)));
    assert!(sb.abu_files("sock").is_empty());
}

#[test]
fn an_agent_session_ends_only_when_it_stays_gone() {
    let sb = Sandbox::new();
    let (mut ext, _) = Ext::start(&sb);
    let open = |s: &str, release: bool| {
        let mut c = Client::connect(&sb);
        let r = c.call(json!({"id": "h", "method": "hello", "params": {"session": s, "release_on_close": release}}));
        assert!(r.get("result").is_some(), "hello failed: {r}");
        c
    };
    let sleep = |s: f32| std::thread::sleep(Duration::from_secs_f32(s));
    // The next frame that isn't the host's keepalive ping, within `wait`.
    let next = |ext: &mut Ext, wait: Duration| -> Option<Value> {
        let end = Instant::now() + wait;
        loop {
            let v = ext.frames.recv_timeout(end.saturating_duration_since(Instant::now())).ok()?;
            if v["method"] != "ping" {
                return Some(v);
            }
            ext.reply(&v, json!({}));
        }
    };
    let quiet = |ext: &mut Ext| assert_eq!(next(ext, Duration::from_millis(300)), None);
    let expect_end = |ext: &mut Ext, s: &str| {
        let end = next(ext, Duration::from_secs(8)).expect("no session.end");
        assert_eq!((end["method"].as_str(), end["session"].as_str()), (Some("session.end"), Some(s)), "{end}");
        ext.reply(&end, json!({"released": []}));
    };
    // A client can't end a session itself.
    let mut c = open("cli", false);
    assert_eq!(code(&c.call(json!({"id": 1, "method": "session.end", "params": {}}))), "unknown_method");
    drop(c);

    // Gone, back after 1 s, gone again at 4 s: the first timer is stale, so the end comes 5 s after the
    // second close, not at 5 s. A plain client never ends its session.
    drop(open("a", true));
    sleep(1.0);
    let a = open("a", true);
    drop(open("auren", false));
    sleep(3.0);
    drop(a);
    sleep(3.0); // 7 s in: past the first timer
    quiet(&mut ext);
    expect_end(&mut ext, "a");
    quiet(&mut ext);

    // An agent and a plain connection share a name: the end waits for the last of them, whichever kind.
    let b = open("b", true);
    let plain = open("b", false);
    drop(b);
    sleep(6.0);
    quiet(&mut ext);
    drop(plain);
    expect_end(&mut ext, "b");
    quiet(&mut ext);
}

#[test]
fn a_slow_agent_dropped_by_the_host_keeps_its_session() {
    let sb = Sandbox::new();
    let (mut ext, _) = Ext::start(&sb);
    let mut c = Client::connect(&sb);
    let r = c.call(json!({"id": "h", "method": "hello", "params": {"session": "slow", "release_on_close": true}}));
    assert!(r.get("result").is_some(), "hello failed: {r}");
    // The client reads nothing while its events pile up, until the host shuts it out.
    let pad = "x".repeat(16 * 1024);
    for _ in 0..600 {
        ext.send(&json!({"event": "page.changed", "session": "slow", "params": {"pad": pad}}));
    }
    std::thread::sleep(Duration::from_secs(7));
    loop {
        match ext.frames.recv_timeout(Duration::from_millis(300)) {
            Ok(v) if v["method"] == "ping" => ext.reply(&v, json!({})),
            Ok(v) => panic!("the host ended a session it dropped itself: {v}"),
            Err(_) => break,
        }
    }
    // It was really dropped: reading on, the stream ends.
    c.w.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let mut n = 0;
    while c.next_line().is_some() {
        n += 1;
    }
    assert!(n < 600, "the host never dropped the slow client");
}

// ---------------------------------------------------------------- uploads through the extension

/// A folder of ours to upload from, in the config, with one file in it.
fn upload_folder(sb: &Sandbox, name: &str, bytes: &[u8]) -> PathBuf {
    let dir = sb.root.join("home").join("up");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join(name), bytes).unwrap();
    sb.write_config(&format!("upload_dirs = [{:?}]\n", dir.display().to_string()));
    fs::canonicalize(dir.join(name)).unwrap()
}

#[test]
fn an_extension_that_can_build_files_reads_them_from_the_host_in_pieces() {
    let sb = Sandbox::new();
    let data: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
    let file = upload_folder(&sb, "Report.PDF", &data);
    let (mut ext, _) = Ext::start_with(&sb, EXTENSION_ID, Some(2));
    let mut c = Client::open(&sb, "s1");
    c.send(&json!({"id": "u", "method": "files.set", "params": {"tab": 1, "ref": "e1", "paths": [file]}}));
    let req = ext.recv();
    assert_eq!(req["method"], "files.set");
    let up = &req["params"]["upload"];
    let token = up["token"].as_str().expect("a token for files that fit");
    assert_eq!((up["files"][0]["name"].as_str(), up["files"][0]["type"].as_str(), up["files"][0]["size"].as_u64()), (Some("Report.PDF"), Some("application/pdf"), Some(data.len() as u64)));
    assert_eq!((up["chunk"].as_u64(), req["params"]["paths"][0].as_str()), (Some(262_144), file.to_str()));

    // The extension pulls the file: its ids are its own (this one equals none of the host's), and answers come back by id.
    let mut got = Vec::new();
    loop {
        ext.send(&json!({"id": 5000 + got.len(), "method": "upload.read", "params": {"token": token, "file": 0, "offset": got.len()}}));
        let r = ext.recv();
        assert_eq!(r["id"], json!(5000 + got.len()), "{r}");
        got.extend(base64_decode(r["result"]["data"].as_str().unwrap_or_else(|| panic!("{r}"))));
        if r["result"]["eof"] == true {
            break;
        }
    }
    assert_eq!(got, data);
    // Methods of its own that the host doesn't have are refused, not taken for a response.
    ext.send(&json!({"id": 1, "method": "upload.write", "params": {}}));
    assert_eq!(code(&ext.recv()), "unknown_method");

    ext.reply(&req, json!({"files": ["Report.PDF"]}));
    assert_eq!(c.next_line().unwrap()["result"]["files"], json!(["Report.PDF"]));
    // The request is answered: the files can't be read any more.
    ext.send(&json!({"id": 9, "method": "upload.read", "params": {"token": token, "file": 0, "offset": 0}}));
    assert_eq!(code(&ext.recv()), "upload_denied");
}

#[test]
fn files_the_extension_can_not_take_in_pieces_go_by_path_only() {
    // an older extension says no API; a newer one gets the files' details but no token when they are too big
    let sb = Sandbox::new();
    let file = upload_folder(&sb, "a.txt", b"hello");
    let (mut ext, _) = Ext::start_with(&sb, EXTENSION_ID, None);
    let mut c = Client::open(&sb, "s1");
    // a client can't make up the plan: whatever it sends as `upload` is dropped
    c.send(&json!({"id": "u", "method": "files.set", "params": {"tab": 1, "ref": "e1", "paths": [file], "upload": {"token": "made-up"}}}));
    let req = ext.recv();
    assert!(req["params"].get("upload").is_none(), "{req}");
    ext.reply(&req, json!({"files": ["a.txt"]}));
    c.next_line().unwrap();
    drop(ext);

    let sb = Sandbox::new();
    let file = upload_folder(&sb, "big.bin", b"");
    fs::OpenOptions::new().write(true).open(&file).unwrap().set_len(33 * 1024 * 1024).unwrap();
    let (mut ext, _) = Ext::start_with(&sb, EXTENSION_ID, Some(2));
    let mut c = Client::open(&sb, "s1");
    c.send(&json!({"id": "u", "method": "files.set", "params": {"tab": 1, "ref": "e1", "paths": [file]}}));
    let req = ext.recv();
    let up = &req["params"]["upload"];
    assert!(up.get("token").is_none(), "{up}");
    assert_eq!((up["limit"].as_u64(), up["files"][0]["size"].as_u64()), (Some(32 * 1024 * 1024), Some(33 * 1024 * 1024)));
    ext.reply(&req, json!({}));
    c.next_line().unwrap();
}

#[test]
fn a_client_that_leaves_ends_its_uploads() {
    let sb = Sandbox::new();
    let file = upload_folder(&sb, "a.txt", b"hello");
    let (mut ext, _) = Ext::start_with(&sb, EXTENSION_ID, Some(2));
    let mut c = Client::open(&sb, "s1");
    c.send(&json!({"id": "u", "method": "files.set", "params": {"tab": 1, "ref": "e1", "paths": [file]}}));
    let req = ext.recv();
    let token = req["params"]["upload"]["token"].as_str().unwrap().to_owned();
    drop(c);
    std::thread::sleep(Duration::from_millis(300));
    ext.send(&json!({"id": 1, "method": "upload.read", "params": {"token": token, "file": 0, "offset": 0}}));
    assert_eq!(code(&ext.recv()), "upload_denied");
}

#[test]
fn a_files_set_names_a_bounded_number_of_files() {
    let sb = Sandbox::new();
    let file = upload_folder(&sb, "a.txt", b"hello");
    let (_ext, _) = Ext::start_with(&sb, EXTENSION_ID, Some(2));
    let mut c = Client::open(&sb, "s1");
    c.send(&json!({"id": "u", "method": "files.set", "params": {"tab": 1, "ref": "e1", "paths": vec![file; 257]}}));
    let r = c.next_line().unwrap();
    assert_eq!(code(&r), "upload_denied", "{r}");
    assert!(r["error"]["message"].as_str().unwrap().contains("at most 256"), "{r}");
}

fn base64_decode(s: &str) -> Vec<u8> {
    const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let (mut out, mut acc, mut bits) = (vec![], 0u32, 0);
    for b in s.bytes().filter(|b| *b != b'=') {
        acc = acc << 6 | A.iter().position(|a| *a == b).expect("base64") as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    out
}
