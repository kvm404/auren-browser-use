//! `abu host`: the native messaging host. One per browser profile, started by the extension.
//!
//! Startup: learn which browser and profile we serve (identity), give the extension its policy, take that
//! identity's lock, then publish the socket and sidecar. From then on it relays: client requests to the
//! extension with our own ids and the client's session, responses back to the client that asked, and
//! events to the session's connections. It exits when the extension's port closes (stdin EOF) or when it
//! can't write to the extension any more.

use crate::config::{self, Config};
use crate::identity::{self, Browser, Identity};
use crate::proto;
use crate::uploads::{self, Opened, Stages};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io::{self, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_CLIENTS: usize = 16;
const MAX_IN_FLIGHT: usize = 32;
/// Files named in one `files.set`: each is held open while it is checked.
const MAX_PATHS: usize = 256;
const CLIENT_QUEUE: usize = 256;
/// Bytes waiting to be written to one client before it counts as too slow and is disconnected.
const CLIENT_BYTES: usize = 64 * 1024 * 1024;
const HELLO_WAIT: Duration = Duration::from_secs(10);
const STARTUP_WAIT: Duration = Duration::from_secs(15);
const HEARTBEAT: Duration = Duration::from_secs(20);
const LOCK_WAIT: Duration = Duration::from_secs(3);
const PROBE_TRIES: usize = 3;

/// Methods whose errors must say whether they may have acted (protocol.md, Messages).
fn acting(method: &str) -> bool {
    matches!(method, "tabs.open" | "tabs.close" | "page.navigate" | "files.set" | "dialog.answer") || method.starts_with("input.")
}

/// Only the host may send these to the extension.
const HOST_ONLY: &[&str] = &["identity.probe", "policy.set", "ping", "session.end"];
/// How long a session that asked for `release_on_close` may be without a connection before its tabs go back
/// to the user: long enough for its client to reconnect after a dropped connection.
const RELEASE_GRACE: Duration = Duration::from_secs(5);

/// An error reply; `applied: "no"` for methods that act, since the host refused before sending anything.
fn refuse(id: &Value, method: &str, code: &str, message: &str) -> Value {
    let mut e = proto::error(id, code, message);
    if acting(method) {
        e["error"]["applied"] = json!("no");
    }
    e
}

/// What goes out to one client: a bounded queue (in messages and bytes) drained by a writer thread.
#[derive(Clone)]
struct Outbox {
    tx: SyncSender<Arc<Vec<u8>>>,
    queued: Arc<AtomicUsize>,
    stream: Arc<UnixStream>,
    /// Set before the host shuts a client out for being too slow (not the client leaving).
    dropped: Arc<AtomicBool>,
}

impl Outbox {
    fn new(stream: UnixStream) -> (Outbox, Receiver<Arc<Vec<u8>>>) {
        let (tx, rx) = sync_channel(CLIENT_QUEUE);
        (Outbox { tx, queued: Arc::new(AtomicUsize::new(0)), stream: Arc::new(stream), dropped: Arc::new(AtomicBool::new(false)) }, rx)
    }

    /// Queues a serialized line. False (and the connection is shut) when the client can't keep up.
    fn push(&self, line: Arc<Vec<u8>>) -> bool {
        let n = line.len();
        if self.queued.fetch_add(n, Ordering::Relaxed) + n > CLIENT_BYTES || self.tx.try_send(line).is_err() {
            self.queued.fetch_sub(n, Ordering::Relaxed);
            self.dropped.store(true, Ordering::SeqCst);
            self.close();
            return false;
        }
        true
    }

    fn send(&self, v: &Value) -> bool {
        self.push(Arc::new(line(v)))
    }

    fn close(&self) {
        let _ = self.stream.shutdown(std::net::Shutdown::Both);
    }

    fn writer(&self, rx: Receiver<Arc<Vec<u8>>>) {
        let queued = self.queued.clone();
        let stream = self.stream.clone();
        std::thread::spawn(move || {
            for l in rx {
                let ok = (&*stream).write_all(&l).is_ok();
                queued.fetch_sub(l.len(), Ordering::Relaxed);
                if !ok {
                    break;
                }
            }
            let _ = stream.shutdown(std::net::Shutdown::Both);
        });
    }
}

fn line(v: &Value) -> Vec<u8> {
    let mut b = serde_json::to_vec(v).unwrap_or_default();
    b.push(b'\n');
    b
}

struct Client {
    session: String,
    out: Outbox,
}

struct Pending {
    client: u64,
    id: Value,
    method: String,
    in_flight: Arc<AtomicUsize>,
    /// The upload the extension reads from while this request runs: over when it answers.
    token: Option<String>,
}

/// The socket and sidecar we published, removed when we go (only if they are still ours). The Drop covers
/// startup errors; `Host::stop` covers the normal end, where threads still hold the host.
struct Published {
    sock: PathBuf,
    ino: u64,
    side: PathBuf,
    instance: String,
}

impl Published {
    fn remove(&self) {
        if fs::symlink_metadata(&self.sock).is_ok_and(|m| m.ino() == self.ino) {
            let _ = fs::remove_file(&self.sock);
        }
        let ours = fs::read(&self.side)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .is_some_and(|v| v["instance"] == self.instance.as_str());
        if ours {
            let _ = fs::remove_file(&self.side);
        }
    }
}

impl Drop for Published {
    fn drop(&mut self) {
        self.remove();
    }
}

struct Host {
    out: Mutex<io::Stdout>,
    pending: Mutex<HashMap<u64, Pending>>,
    clients: Mutex<HashMap<u64, Client>>,
    /// Sessions that asked for `release_on_close`, each with a generation that every hello and close of the
    /// session bumps: a grace timer ends the session only if nothing happened to it since the timer started.
    ending: Mutex<HashMap<String, u64>>,
    connections: AtomicUsize,
    next_id: AtomicU64,
    seq: AtomicU64,
    identity: Identity,
    policy: Value,
    extension: String,
    /// The extension's API (setup.rs): from 2 it can take a file's contents from the host.
    ext_api: u32,
    stages: Stages,
    published: Published,
}

impl Host {
    fn id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Writes to the extension. If that fails the extension is gone: the host stops.
    fn to_extension(&self, v: &Value) {
        if proto::write_frame(&mut *self.out.lock().unwrap(), v).is_err() {
            self.stop(1, "can't write to the extension any more");
        }
    }

    fn stop(&self, code: i32, why: &str) -> ! {
        if code != 0 {
            eprintln!("abu: {why}");
        }
        self.published.remove();
        std::process::exit(code)
    }

    fn send(&self, client: u64, v: &Value) {
        let out = self.clients.lock().unwrap().get(&client).map(|c| c.out.clone());
        if out.is_some_and(|o| !o.send(v)) {
            self.drop_client(client);
        }
    }

    /// A hello for `session`: a pending end is off. `release` marks the session as one that ends when it's gone.
    fn arrived(&self, session: &str, release: bool) {
        let mut ending = self.ending.lock().unwrap();
        if let Some(g) = ending.get_mut(session) {
            *g += 1;
        } else if release {
            ending.insert(session.to_owned(), 0);
        }
    }

    /// A connection of `session` closed by its client. If the session asked for `release_on_close` and has no
    /// connection and no new hello for RELEASE_GRACE, the extension is told it ended: it detaches from the
    /// session's tabs and lets go of them (opened ones stay open, as the user's).
    fn closed(self: &Arc<Self>, session: &str) {
        let generation = match self.ending.lock().unwrap().get_mut(session) {
            Some(g) => {
                *g += 1;
                *g
            }
            None => return,
        };
        let (host, session) = (self.clone(), session.to_owned());
        std::thread::spawn(move || {
            std::thread::sleep(RELEASE_GRACE);
            // Both locks held through the send: a hello can't slip in between the check and the end.
            let clients = host.clients.lock().unwrap();
            let mut ending = host.ending.lock().unwrap();
            if ending.get(&session) == Some(&generation) && !clients.values().any(|c| c.session == session) {
                ending.remove(&session);
                host.to_extension(&json!({"id": host.id(), "method": "session.end", "params": {}, "session": session}));
            }
        });
    }

    fn drop_client(&self, client: u64) {
        if let Some(c) = self.clients.lock().unwrap().remove(&client) {
            c.out.close();
        }
        self.pending.lock().unwrap().retain(|_, p| p.client != client);
        self.stages.drop_client(client);
    }

    /// A message from the extension: a request of its own, a response to route back, or an event to fan out.
    fn from_extension(self: &Arc<Self>, mut msg: Value) {
        if let Some(method) = msg.get("method").and_then(Value::as_str) {
            // Checked first: the extension's ids are its own and may equal one of ours.
            let (id, params) = (msg.get("id").cloned().unwrap_or(Value::Null), msg.get("params").cloned().unwrap_or(Value::Null));
            if method == "upload.read" {
                let host = self.clone();
                // A thread each: a slow disk must not hold up the relay.
                std::thread::spawn(move || {
                    host.to_extension(&match host.stages.read(&params) {
                        Ok(result) => json!({"id": id, "result": result}),
                        Err((code, message)) => proto::error(&id, code, message),
                    });
                });
            } else {
                self.to_extension(&proto::error(&id, "unknown_method", "no such method"));
            }
        } else if let Some(id) = msg.get("id").and_then(Value::as_u64) {
            let Some(p) = self.pending.lock().unwrap().remove(&id) else { return }; // a ping's answer
            p.in_flight.fetch_sub(1, Ordering::Relaxed);
            if let Some(t) = &p.token {
                self.stages.remove(t);
            }
            msg["id"] = p.id;
            if p.method == "status" {
                if let Some(r) = msg.get_mut("result").and_then(Value::as_object_mut) {
                    r.insert("identity".into(), json!(self.identity));
                }
            }
            self.send(p.client, &msg);
        } else if let Some(name) = msg.get("event").and_then(Value::as_str).map(str::to_owned) {
            let session = msg.as_object_mut().and_then(|m| m.remove("session"));
            let session = session.as_ref().and_then(Value::as_str);
            // Page and tab events name their session; only download events go to everyone.
            if session.is_none() && !name.starts_with("download.") {
                return;
            }
            msg["seq"] = json!(self.seq.fetch_add(1, Ordering::Relaxed) + 1);
            let shared = Arc::new(line(&msg));
            let targets: Vec<(u64, Outbox)> = self
                .clients
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, c)| session.is_none_or(|s| s == c.session))
                .map(|(k, c)| (*k, c.out.clone()))
                .collect();
            for (k, out) in targets {
                if !out.push(shared.clone()) {
                    self.drop_client(k);
                }
            }
        }
    }

    /// A request from a client that has said hello. Returns an immediate reply, or None once forwarded.
    fn request(&self, client: u64, session: &str, in_flight: &Arc<AtomicUsize>, req: &Value) -> Option<Value> {
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(Value::as_str).unwrap_or_default();
        let mut params = req.get("params").cloned().unwrap_or_else(|| json!({}));
        let no = |code: &str, message: &str| Some(refuse(&id, method, code, message));
        if method == "hello" {
            return no("bad_request", "hello was already sent on this connection");
        }
        if HOST_ONLY.contains(&method) {
            return no("unknown_method", "no such method");
        }
        if !params.is_object() {
            return no("bad_request", "params must be an object");
        }
        let mut opened = vec![];
        if method == "files.set" {
            params.as_object_mut().map(|o| o.remove("upload")); // the host alone says what the extension may read
            // Read now, not at startup: a change in `abu` setup applies without restarting the browser.
            let dirs = config::load().map(|c| c.upload_dirs);
            match dirs.and_then(|d| upload_paths(&d, &params)) {
                Ok(files) => {
                    params["paths"] = json!(files.iter().map(|f| &f.path).collect::<Vec<_>>());
                    opened = files;
                }
                Err(m) => return no("upload_denied", &m),
            }
        }
        if in_flight.load(Ordering::Relaxed) >= MAX_IN_FLIGHT {
            return no("busy", "too many requests in flight on this connection");
        }
        // An extension that can build files from what we send gets the files' details, and the means to read
        // them when they fit; it uses the browser's own file access instead when that is on.
        let mut token = None;
        if !opened.is_empty() && self.ext_api >= uploads::BYTES_API {
            token = uploads::fits(&opened).then(|| random_hex(16));
            params["upload"] = uploads::plan(&opened, token.as_deref());
        }
        let ext_id = self.id();
        let envelope = json!({"id": ext_id, "method": method, "params": params, "session": session});
        if serde_json::to_vec(&envelope).map_or(true, |b| b.len() > proto::MAX_TO_BROWSER) {
            return no("too_large", "the request is over the browser's 1 MiB message limit");
        }
        if let Some(t) = &token {
            if !self.stages.add(client, t, opened) {
                return no("busy", "too many uploads are being read at once");
            }
        }
        in_flight.fetch_add(1, Ordering::Relaxed);
        self.pending.lock().unwrap().insert(
            ext_id,
            Pending { client, id: id.clone(), method: method.into(), in_flight: in_flight.clone(), token },
        );
        self.to_extension(&envelope);
        None
    }

    /// The session and whether it asked for `release_on_close`, or the error to send.
    fn hello(&self, req: &Value) -> Result<(String, bool, Value), Value> {
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(Value::as_str).unwrap_or_default();
        if method != "hello" {
            return Err(refuse(&id, method, "no_hello", "send hello first"));
        }
        let session = req.pointer("/params/session").and_then(Value::as_str).unwrap_or_default();
        if session.is_empty() || session.len() > 64 || session.chars().any(char::is_control) {
            return Err(proto::error(&id, "bad_request", "hello needs a session name (1-64 characters)"));
        }
        let result = json!({
            "protocol": 1,
            "abu": env!("CARGO_PKG_VERSION"),
            "extension": self.extension,
            "identity": self.identity,
            "policy": self.policy,
        });
        let release = req.pointer("/params/release_on_close").and_then(Value::as_bool).unwrap_or(false);
        Ok((session.to_owned(), release, json!({"id": id, "result": result})))
    }
}

/// The files to upload, resolved (symlinks followed), each inside one of `dirs` (config's `upload_dirs`) and
/// opened: the checks are about the file held, not about a name that could point elsewhere a moment later.
fn upload_paths(dirs: &[String], params: &Value) -> Result<Vec<Opened>, String> {
    let paths = params.get("paths").and_then(Value::as_array).filter(|p| !p.is_empty());
    let paths = paths.ok_or("files.set needs paths: a list of files")?;
    if dirs.is_empty() {
        return Err("uploads are off: turn them on in `abu` setup (Uploads), or with `abu setup uploads downloads`".into());
    }
    if paths.len() > MAX_PATHS {
        return Err(format!("at most {MAX_PATHS} files in one upload"));
    }
    paths
        .iter()
        .map(|p| {
            let p = p.as_str().ok_or("paths must be strings")?;
            if !Path::new(p).is_absolute() {
                return Err("upload paths must be absolute".into());
            }
            let real = fs::canonicalize(p).map_err(|_| "a file to upload doesn't exist".to_owned())?;
            let inside = |at: &Path| dirs.iter().any(|d| at.starts_with(d));
            if !inside(&real) {
                return Err("a file to upload isn't inside the folders in upload_dirs".into());
            }
            let file = Opened::open(&real)?;
            // What was opened, not what was named: a folder above swapped for a link since the name was resolved
            // would have the open land elsewhere.
            if file.real_path().is_some_and(|at| at != real || !inside(&at)) || !file.is_at(&real) {
                return Err("a file to upload was replaced while it was checked".into());
            }
            identity::secure_path(&real, false).map_err(|e| format!("not uploading: another user could swap the file or a folder above it ({e})"))?;
            Ok(file)
        })
        .collect()
}

/// Runs the host until the extension goes away.
pub fn run() -> Result<(), String> {
    unsafe { libc::umask(0o077) };
    let started = Arc::new(AtomicBool::new(false));
    {
        let started = started.clone();
        std::thread::spawn(move || {
            std::thread::sleep(STARTUP_WAIT);
            if !started.load(Ordering::Relaxed) {
                eprintln!("abu: the extension didn't answer during startup");
                std::process::exit(1); // nothing is published yet; the kernel drops the lock
            }
        });
    }
    let config = config::load()?;
    let browser = which_browser()?;
    let mut stdin = BufReader::new(io::stdin());
    let mut out = io::stdout();
    let mut next = 1u64;

    let (profile, version, email, ext_api) = probe(&browser, &mut stdin, &mut out, &mut next)?;
    let identity = Identity::new(&browser, &profile, &email);
    let policy = policy_of(&config);
    // `about` is for the extension's popup only: whom it serves, and the build this abu ships (when the browser
    // runs another one, the extension needs reloading).
    let mut sent = policy.clone();
    sent["about"] = json!({"abu": env!("CARGO_PKG_VERSION"), "build": crate::setup::extension_build(),
        "api": crate::setup::API, "min_ext_api": crate::setup::MIN_EXTENSION_API,
        "browser": identity.browser_name, "profile": identity.profile_name});
    call(&mut stdin, &mut out, &mut next, "policy.set", sent)?;

    let dir = socket_dir()?;
    let lock = lock(&dir.join(format!("{}.lock", identity.key)))?;
    let sock = dir.join(format!("{}.sock", identity.key));
    let _ = fs::remove_file(&sock); // under the lock: a leftover from a host that died
    let listener = UnixListener::bind(&sock).map_err(|e| format!("can't listen on {}: {e}", sock.display()))?;
    let ino = fs::symlink_metadata(&sock).map_err(|e| e.to_string())?.ino();
    let published = Published { sock, ino, side: dir.join(format!("{}.json", identity.key)), instance: random_hex(8) };
    fs::set_permissions(&published.sock, fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    write_sidecar(&published.side, &identity, &published.instance)?;

    let host = Arc::new(Host {
        out: Mutex::new(out),
        pending: Mutex::new(HashMap::new()),
        clients: Mutex::new(HashMap::new()),
        ending: Mutex::new(HashMap::new()),
        connections: AtomicUsize::new(0),
        next_id: AtomicU64::new(next),
        seq: AtomicU64::new(0),
        identity,
        policy,
        extension: version,
        ext_api,
        stages: Stages::default(),
        published,
    });
    started.store(true, Ordering::Relaxed);
    {
        let host = host.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(HEARTBEAT);
            host.stages.sweep();
            host.to_extension(&json!({"id": host.id(), "method": "ping", "params": {}}));
        });
    }
    {
        let host = host.clone();
        std::thread::spawn(move || accept(host, listener));
    }
    let _lock = lock;
    loop {
        match proto::read_frame(&mut stdin) {
            Ok(Some(msg)) => host.from_extension(msg),
            Ok(None) => host.stop(0, ""),
            Err(e) => host.stop(1, &format!("bad message from the extension: {e}")),
        }
    }
}

fn policy_of(c: &Config) -> Value {
    json!({"allow": c.allow, "block": c.block, "upload_dirs": c.upload_dirs, "idle_detach": c.idle_detach, "cursor": c.cursor})
}

/// The browser that started us. `ABU_HOST_BROWSER=<kind>:<user-data-dir>` stands in for the parent process
/// in tests (the test harness is the "browser").
fn which_browser() -> Result<Browser, String> {
    if let Ok(v) = std::env::var("ABU_HOST_BROWSER") {
        let (k, udd) = v.split_once(':').ok_or("ABU_HOST_BROWSER is <kind>:<user-data-dir>")?;
        let kind = identity::kind(k).ok_or_else(|| format!("unknown browser kind {k}"))?;
        return Ok(identity::browser_with(kind, Some(udd), std::process::id()));
    }
    identity::browser_above(std::process::id())
}

/// One request to the extension during startup, before the relay runs: waits for its answer.
fn call(stdin: &mut impl Read, out: &mut impl Write, next: &mut u64, method: &str, params: Value) -> Result<Value, String> {
    let id = *next;
    *next += 1;
    proto::write_frame(out, &json!({"id": id, "method": method, "params": params})).map_err(|e| e.to_string())?;
    loop {
        let msg = proto::read_frame(stdin)
            .map_err(|e| format!("bad message from the extension: {e}"))?
            .ok_or("the extension went away during startup")?;
        if msg.get("id").and_then(Value::as_u64) != Some(id) {
            continue; // an early event: nobody is listening yet
        }
        if let Some(e) = msg.get("error") {
            return Err(format!("the extension refused {method}: {e}"));
        }
        return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
    }
}

/// Finds our profile: the extension stores a fresh nonce, we look for the one folder holding it. A LevelDB
/// record can be split across a block boundary, so a miss is retried with a new nonce.
fn probe(b: &Browser, stdin: &mut impl Read, out: &mut impl Write, next: &mut u64) -> Result<(String, String, String, u32), String> {
    let mut last = String::new();
    for _ in 0..PROBE_TRIES {
        let nonce = random_hex(16);
        let r = call(stdin, out, next, "identity.probe", json!({"nonce": nonce}))?;
        let version = r.get("version").and_then(Value::as_str).unwrap_or_default().to_owned();
        let email = r.get("email").and_then(Value::as_str).unwrap_or_default().to_owned();
        let api = r.get("api").and_then(Value::as_u64).map_or(0, |n| n as u32); // an older extension doesn't say
        for _ in 0..3 {
            match identity::profile_holding(&b.user_data_dir, &nonce) {
                Ok(p) => return Ok((p, version, email, api)),
                Err(e) if e.contains("several") => return Err(e),
                Err(e) => last = e,
            }
            std::thread::sleep(Duration::from_millis(30));
        }
    }
    Err(last)
}

/// The socket folder: created 0700; refused if it's a symlink, not a folder, someone else's or open to others.
fn socket_dir() -> Result<PathBuf, String> {
    let dir = identity::socket_dir();
    match fs::DirBuilder::new().mode(0o700).create(&dir) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(format!("can't create {}: {e}", dir.display())),
    }
    if !identity::private_dir(&dir) {
        return Err(format!("{} must be a folder of this user's with mode 0700: refusing to use it", dir.display()));
    }
    Ok(dir)
}

/// The identity's exclusive lock, waited for briefly (an old host may still be exiting).
fn lock(path: &Path) -> Result<fs::File, String> {
    let f = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|e| format!("can't open {}: {e}", path.display()))?;
    if !f.metadata().is_ok_and(|m| m.file_type().is_file()) {
        return Err(format!("{} isn't a plain file: refusing to use it", path.display()));
    }
    let start = Instant::now();
    loop {
        if unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(f);
        }
        if start.elapsed() > LOCK_WAIT {
            return Err(format!("another abu host already serves this profile ({})", path.display()));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Writes the sidecar atomically: a fresh temporary file (never following a link), then a rename.
fn write_sidecar(path: &Path, identity: &Identity, instance: &str) -> Result<(), String> {
    let mut v = json!(identity);
    v["pid"] = json!(std::process::id());
    v["instance"] = json!(instance);
    v["started"] = json!(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs()));
    let tmp = path.with_extension("json.tmp");
    let _ = fs::remove_file(&tmp);
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&tmp)
        .map_err(|e| e.to_string())?;
    f.write_all(&serde_json::to_vec_pretty(&v).unwrap()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

fn accept(host: Arc<Host>, listener: UnixListener) {
    let next = AtomicU64::new(1);
    for stream in listener.incoming().flatten() {
        if peer_uid(&stream) != Some(unsafe { libc::getuid() }) {
            continue;
        }
        // Reserve a slot before spawning anything, so silent connections count too.
        if host.connections.fetch_add(1, Ordering::Relaxed) >= MAX_CLIENTS {
            host.connections.fetch_sub(1, Ordering::Relaxed);
            let mut s = stream;
            let _ = proto::write_line(&mut s, &proto::error(&Value::Null, "busy", "too many clients"));
            continue;
        }
        let client = next.fetch_add(1, Ordering::Relaxed);
        let host = host.clone();
        std::thread::spawn(move || {
            let end = serve(&host, client, stream);
            host.drop_client(client);
            host.connections.fetch_sub(1, Ordering::Relaxed);
            if let Some(session) = end {
                host.closed(&session);
            }
        });
    }
}

/// One client connection: hello (within HELLO_WAIT), then requests until it closes. Returns the session if
/// the client closed it; not if the host dropped it (too slow), so a live agent that reconnects keeps its tabs.
fn serve(host: &Host, client: u64, stream: UnixStream) -> Option<String> {
    let (Ok(read_half), Ok(write_half)) = (stream.try_clone(), stream.try_clone()) else { return None };
    let mut reader = BufReader::new(read_half);
    let (out, rx) = Outbox::new(write_half);
    out.writer(rx);
    let in_flight = Arc::new(AtomicUsize::new(0));
    let mut session: Option<String> = None;
    let _ = stream.set_read_timeout(Some(HELLO_WAIT));
    loop {
        let req = match proto::read_line(&mut reader, proto::MAX_TO_BROWSER) {
            Ok(Some(v)) => v,
            Ok(None) => break,
            Err(e) if e.to_string() == "line too long" => {
                out.send(&proto::error(&Value::Null, "too_large", "the request is over the 1 MiB limit"));
                break;
            }
            Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                if out.send(&proto::error(&Value::Null, "bad_request", e.to_string())) {
                    continue;
                }
                break;
            }
            Err(_) => break, // a read error, or no hello in time
        };
        let id_ok = req.get("id").is_some_and(|i| i.is_u64() || i.is_i64() || i.is_string());
        let reply = if !id_ok || !req.get("method").is_some_and(Value::is_string) {
            let id = req.get("id").cloned().unwrap_or(Value::Null);
            Some(proto::error(&id, "bad_request", "a request needs an id (number or string) and a method"))
        } else {
            match &session {
                None => match host.hello(&req) {
                    Ok((s, release, reply)) => {
                        let _ = stream.set_read_timeout(None);
                        host.arrived(&s, release);
                        host.clients.lock().unwrap().insert(client, Client { session: s.clone(), out: out.clone() });
                        session = Some(s);
                        Some(reply)
                    }
                    Err(e) => Some(e),
                },
                Some(s) => host.request(client, s, &in_flight, &req),
            }
        };
        if reply.is_some_and(|r| !out.send(&r)) {
            break;
        }
        if session.is_some() && !host.clients.lock().unwrap().contains_key(&client) {
            break; // disconnected for being too slow
        }
    }
    out.close();
    session.filter(|_| !out.dropped.load(Ordering::SeqCst))
}

#[cfg(target_os = "linux")]
fn peer_uid(s: &UnixStream) -> Option<u32> {
    let mut cred = libc::ucred { pid: 0, uid: 0, gid: 0 };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let r = unsafe {
        libc::getsockopt(s.as_raw_fd(), libc::SOL_SOCKET, libc::SO_PEERCRED, (&raw mut cred).cast(), &mut len)
    };
    (r == 0).then_some(cred.uid)
}

#[cfg(not(target_os = "linux"))]
fn peer_uid(s: &UnixStream) -> Option<u32> {
    let (mut uid, mut gid) = (0, 0);
    (unsafe { libc::getpeereid(s.as_raw_fd(), &mut uid, &mut gid) } == 0).then_some(uid)
}

/// `n` random bytes as hex, from the kernel.
pub fn random_hex(n: usize) -> String {
    let mut buf = vec![0u8; n];
    let ok = fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut buf)).is_ok();
    assert!(ok, "no /dev/urandom");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}
