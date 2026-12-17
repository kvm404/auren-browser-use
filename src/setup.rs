//! Setting abu up: which browsers are installed, whether each can start abu and has the extension, and what
//! to do about what's missing. `scan()` reads the machine; everything below it takes explicit paths.

use crate::client::{Conn, connections};
use crate::identity::{self, EXTENSION_ID, EXTENSION_IDS, HOST_NAME, Kind, Profile, STORE_EXTENSION_ID, STORE_URL};
use serde_json::{Value, json};
use std::ffi::OsStr;
use std::fmt;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// How long one status probe may wait on a host, per read or write: a hung host frees its slot after this.
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

const EXTENSION_FILES: [(&str, &[u8]); 9] = [
    ("manifest.json", include_bytes!("../extension/dist/manifest.json")),
    ("background.js", include_bytes!("../extension/dist/background.js")),
    ("popup.html", include_bytes!("../extension/dist/popup.html")),
    ("popup.css", include_bytes!("../extension/dist/popup.css")),
    ("popup.js", include_bytes!("../extension/dist/popup.js")),
    ("icon-16.png", include_bytes!("../extension/dist/icon-16.png")),
    ("icon-32.png", include_bytes!("../extension/dist/icon-32.png")),
    ("icon-48.png", include_bytes!("../extension/dist/icon-48.png")),
    ("icon-128.png", include_bytes!("../extension/dist/icon-128.png")),
];

/// What a browser's native messaging manifest for abu says.
#[derive(Debug, Clone, PartialEq)]
pub enum Manifest {
    Missing,
    Ok,
    /// Starts this abu, but allows a different extension ID.
    Outdated,
    /// Starts another program (the path it names).
    Elsewhere(String),
    Unreadable(String),
}

impl Manifest {
    pub fn label(&self) -> &'static str {
        match self {
            Manifest::Ok => "Registered",
            Manifest::Missing => "Not registered",
            Manifest::Outdated => "Registered for a different extension ID",
            Manifest::Elsewhere(_) => "Starts another program",
            Manifest::Unreadable(_) => "Not a valid host entry",
        }
    }
}

/// Our extension in one profile.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Ext {
    Missing,
    Disabled,
    /// Enabled; `ours` when it loads from abu's unpacked folder.
    On { ours: bool },
    /// Enabled, and it is the Chrome Web Store's (its own ID): the browser updates it.
    Store,
}

impl Ext {
    /// The ID of this install's extension (the pinned one when there is none).
    pub fn id(self) -> &'static str {
        if self == Ext::Store { STORE_EXTENSION_ID } else { EXTENSION_ID }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProfileState {
    pub profile: Profile,
    pub ext: Ext,
    pub connected: bool,
    /// "Allow access to file URLs", known only while connected.
    pub file_access: Option<bool>,
    /// Connected, and what the extension and this abu make of each other's versions.
    pub fit: Fit,
    /// The extension updates itself (it came from the store), so reloading its files would not help.
    pub self_updating: bool,
    /// Both copies of the extension (the unpacked one and the store's) are on in this profile. A profile's host
    /// takes one lock, so only one copy connects and the other keeps reconnecting.
    pub twin: bool,
}

impl ProfileState {
    /// Connected with "Allow access to file URLs" off, in a copy that has the switch. A copy the browser updates
    /// (the store's, or one a policy installed) has none: the browser shows it only to unpacked extensions and to
    /// ones with file-matching permissions, which the store would not approve just for that. What is connected
    /// says which it is (`self_updating`); the browser's preferences may still list another entry.
    pub fn file_switch_off(&self) -> bool {
        self.connected && self.file_access == Some(false) && !self.self_updating
    }

    /// Connected to a copy the browser updates: uploads that read a file from disk can't work in it, and no
    /// switch can change that.
    pub fn store_cant_read_files(&self) -> bool {
        self.connected && self.file_access == Some(false) && self.self_updating
    }

    pub fn label(&self) -> &'static str {
        match (self.connected, self.ext) {
            (true, _) => "Connected",
            (_, Ext::On { .. } | Ext::Store) => "Loaded, not connected",
            (_, Ext::Disabled) => "Turned off",
            (_, Ext::Missing) => "Not loaded",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct BrowserState {
    pub kind: &'static Kind,
    /// The command that starts it, when one is on PATH.
    pub command: Option<String>,
    pub user_data_dir: PathBuf,
    pub manifest_path: PathBuf,
    pub manifest: Manifest,
    /// A folder a running browser was started with, not the default one.
    pub custom: bool,
    /// Why abu can't be set up for it (sandboxed builds).
    pub unsupported: Option<String>,
    pub profiles: Vec<ProfileState>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Scan {
    pub browsers: Vec<BrowserState>,
    pub ext_dir: PathBuf,
    pub config_path: PathBuf,
    /// What uploads are set to (`None` while config.toml is broken), and `upload_dirs` as written.
    pub uploads: Option<crate::config::Uploads>,
    pub upload_dirs: Vec<String>,
    /// The installed agents and whether abu is in their MCP settings.
    pub agents: Vec<crate::agents::Agent>,
    /// Why config.toml didn't load.
    pub config_error: Option<String>,
    /// Why abu couldn't find its own path.
    pub binary_error: Option<String>,
}

/// A live connection, as far as setup cares.
#[derive(Debug, Clone, Default)]
pub struct Live {
    pub browser: String,
    pub user_data_dir: String,
    pub profile_dir: String,
    pub file_access: Option<bool>,
    /// The extension build it runs, if it said.
    pub extension: Option<String>,
    /// The extension's API, and the oldest abu API it works with (an older extension says neither).
    pub api: Option<u32>,
    pub min_host_api: Option<u32>,
    /// How it was installed: `development` for an unpacked one, `normal` from the store.
    pub install: Option<String>,
}

/// The contract between the extension and abu (docs/protocol.md, "Versions"). `API` rises when the messages between
/// them change; `MIN_EXTENSION_API` is the oldest extension API this abu still works with. The extension has the
/// same rules in extension/src/compat.ts.
pub const API: u32 = 1;
pub const MIN_EXTENSION_API: u32 = 0;

/// What to do when the extension is from the store (it updates itself) and older than this abu needs.
const STORE_REMEDY: &str = "Your browser updates it by itself. To do it now, open chrome://extensions, turn on Developer mode and click Update.";
/// What to do when both copies of the extension are on in one profile.
pub const TWIN_REMEDY: &str = "Turn off or remove the unpacked one in chrome://extensions (the store copy updates itself).";
/// What to do when abu is older than the extension needs. The browser starts abu, so it must start it again.
const ABU_REMEDY: &str = "Update abu on this computer (see Updating in the README), then restart the browser so it starts the new one.";

/// What an abu and the extension it is connected to make of each other's versions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fit {
    Fine,
    UpdateExtension,
    UpdateAbu,
}

impl Live {
    /// An extension from the store (or installed by policy) updates itself on the browser's schedule.
    pub fn updates_itself(&self) -> bool {
        matches!(self.install.as_deref(), Some("normal" | "admin"))
    }

    /// An unpacked extension, or one that doesn't say how it was installed, updates only when its files are
    /// reloaded, so it must also be the exact build this abu ships; one from the store only has to fit the API.
    pub fn fit(&self) -> Fit {
        self.fit_with(API, MIN_EXTENSION_API)
    }

    fn fit_with(&self, api: u32, min_extension_api: u32) -> Fit {
        let answered = self.extension.is_some() || self.api.is_some() || self.min_host_api.is_some() || self.install.is_some();
        if !answered {
            return Fit::Fine; // the probe got no answer: nothing is known
        }
        let other_build = self.extension.as_deref().is_some_and(|b| b != extension_build());
        if self.min_host_api.unwrap_or(0) > api {
            Fit::UpdateAbu
        } else if self.api.unwrap_or(0) < min_extension_api || (!self.updates_itself() && other_build) {
            Fit::UpdateExtension
        } else {
            Fit::Fine
        }
    }
}

/// The extension build this abu carries (build.mjs stamps it into the manifest's version_name).
pub fn extension_build() -> String {
    let m: Value = serde_json::from_slice(EXTENSION_FILES[0].1).unwrap_or_default();
    m["version_name"].as_str().or(m["version"].as_str()).unwrap_or_default().to_owned()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    Error,
    Action,
    Info,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Problem {
    pub level: Level,
    pub text: String,
    pub fix: String,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Status {
    Connected,
    Ready,
    NeedsSetup,
    Error,
    Unsupported,
}

impl Status {
    pub fn label(self) -> &'static str {
        match self {
            Status::Connected => "connected",
            Status::Ready => "ready",
            Status::NeedsSetup => "needs setup",
            Status::Error => "error",
            Status::Unsupported => "unsupported",
        }
    }
}

#[derive(Debug)]
pub enum RegisterError {
    /// The manifest isn't ours (starts another program, or isn't a usable manifest); pass `force` to replace it.
    Foreign(Manifest),
    Io(String),
}

impl fmt::Display for RegisterError {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            RegisterError::Foreign(Manifest::Elsewhere(p)) => write!(f, "the host entry starts {p}, not this abu"),
            RegisterError::Foreign(Manifest::Unreadable(e)) => write!(f, "the host entry isn't usable ({e})"),
            RegisterError::Foreign(_) => f.write_str("the host entry isn't ours"),
            RegisterError::Io(e) => f.write_str(e),
        }
    }
}

// ---- reading the machine ----

/// abu's own absolute path, which the browser's host entry must name.
pub fn this_binary() -> Result<PathBuf, String> {
    std::env::current_exe().and_then(std::fs::canonicalize).map_err(|e| format!("can't tell where abu is installed ({e})"))
}

/// `$XDG_DATA_HOME/abu/extension`.
pub fn extension_dir() -> PathBuf {
    let base = match std::env::var_os("XDG_DATA_HOME") {
        Some(v) if Path::new(&v).is_absolute() => PathBuf::from(v),
        _ => identity::home().join(".local/share"),
    };
    base.join("abu").join("extension")
}

/// The path with the home folder written as `~`.
pub fn tilde(p: &Path) -> String {
    match p.strip_prefix(identity::home()) {
        Ok(rest) if identity::home() != Path::new("/") => format!("~/{}", rest.display()),
        _ => p.display().to_string(),
    }
}

pub fn scan() -> Scan {
    let (me, binary_error) = match this_binary() {
        Ok(p) => (p, None),
        Err(e) => (PathBuf::new(), Some(e)),
    };
    let ext_dir = extension_dir();
    let path = std::env::var_os("PATH").unwrap_or_default();
    let live = live_hosts();
    let mut browsers = vec![];
    for k in identity::KINDS {
        let found = k.commands.iter().find_map(|c| on_path(c, &path).map(|p| (c.to_string(), p)));
        let unsupported = unsupported_reason(k, found.as_ref().map(|f| f.1.as_path()), &identity::home(), Path::new("/"));
        let command = found.map(|f| f.0);
        let default = identity::default_user_data_dir(k);
        // Listed when it's installed, or when its folder shows abu was set up in it (a browser started
        // some other way than PATH); a folder a removed browser left behind is not.
        if command.is_some() || unsupported.is_some() || default.is_dir() {
            let b = inspect(k, command.clone(), unsupported.clone(), default.clone(), &me, &ext_dir, &live);
            if command.is_some() || unsupported.is_some() || b.manifest != Manifest::Missing || b.profiles.iter().any(|p| p.connected || p.ext != Ext::Missing) {
                browsers.push(b);
            }
        }
        for dir in custom_dirs(&live, k, &default) {
            let mut b = inspect(k, command.clone(), unsupported.clone(), dir, &me, &ext_dir, &live);
            b.custom = true;
            browsers.push(b);
        }
    }
    let config_path = crate::config::path();
    let (uploads, upload_dirs, config_error) = match crate::config::load().and_then(|_| crate::config::written()) {
        Ok(c) => (Some(crate::config::Uploads::of(&c.upload_dirs)), c.upload_dirs, None),
        Err(e) => (None, vec![], Some(e)),
    };
    let agents = crate::agents::scan(&identity::home(), &path, &me);
    Scan { browsers, ext_dir, config_path, uploads, upload_dirs, agents, config_error, binary_error }
}

/// Folders of live connections of `kind` that aren't its default one (the browser was started with --user-data-dir).
fn custom_dirs(live: &[Live], kind: &Kind, default: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = vec![];
    for l in live.iter().filter(|l| l.browser == kind.key && !l.user_data_dir.is_empty()) {
        let d = PathBuf::from(&l.user_data_dir);
        if !same_dir(&d, default) && !out.iter().any(|o| same_dir(o, &d)) {
            out.push(d);
        }
    }
    out
}

pub(crate) fn on_path(cmd: &str, path: &OsStr) -> Option<PathBuf> {
    std::env::split_paths(path)
        .map(|d| d.join(cmd))
        .find(|p| p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0))
}

/// Live connections, each asked once for its file-access setting (a host that doesn't answer in time is
/// listed without it).
fn live_hosts() -> Vec<Live> {
    let hosts = connections();
    let (tx, rx) = mpsc::channel();
    for (i, h) in hosts.iter().cloned().enumerate() {
        let tx = tx.clone();
        std::thread::spawn(move || {
            let status = Conn::connect_within(&h, "abu-setup", "abu-setup", PROBE_TIMEOUT).and_then(|mut c| c.call("status", json!({})));
            let status = status.ok();
            let get = |k: &str| status.as_ref().map(|r| r[k].clone()).unwrap_or_default();
            let num = |k: &str| get(k).as_u64().and_then(|n| u32::try_from(n).ok());
            let _ = tx.send((i, (get("file_access").as_bool(), get("extension").as_str().map(str::to_owned), num("api"), num("min_host_api"), get("install").as_str().map(str::to_owned))));
        });
    }
    drop(tx);
    let mut access = vec![(None, None, None, None, None); hosts.len()];
    let deadline = Instant::now() + PROBE_TIMEOUT;
    while let Ok((i, v)) = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        access[i] = v;
    }
    hosts
        .into_iter()
        .zip(access)
        .map(|(h, (file_access, extension, api, min_host_api, install))| Live {
            browser: h.browser,
            user_data_dir: h.user_data_dir,
            profile_dir: h.profile_dir,
            file_access,
            extension,
            api,
            min_host_api,
            install,
        })
        .collect()
}

fn same_dir(a: &Path, b: &Path) -> bool {
    std::fs::canonicalize(a).unwrap_or_else(|_| a.into()) == std::fs::canonicalize(b).unwrap_or_else(|_| b.into())
}

/// Everything about one installed browser. `command` starts it; `unsupported` says why abu can't serve it.
pub fn inspect(
    kind: &'static Kind,
    command: Option<String>,
    unsupported: Option<String>,
    user_data_dir: PathBuf,
    me: &Path,
    ext_dir: &Path,
    live: &[Live],
) -> BrowserState {
    let manifest_path = user_data_dir.join("NativeMessagingHosts").join(format!("{HOST_NAME}.json"));
    let profiles = identity::profiles(&user_data_dir)
        .into_iter()
        .map(|profile| {
            let hit = live.iter().find(|l| {
                l.browser == kind.key && l.profile_dir == profile.dir && same_dir(Path::new(&l.user_data_dir), &user_data_dir)
            });
            let dir = user_data_dir.join(&profile.dir);
            let ext = ext_state(&dir, ext_dir);
            let fit = hit.map_or(Fit::Fine, Live::fit);
            let twin = both_on(&dir, ext_dir);
            ProfileState { profile, ext, connected: hit.is_some(), file_access: hit.and_then(|l| l.file_access), fit, self_updating: hit.is_some_and(Live::updates_itself), twin }
        })
        .collect();
    BrowserState {
        kind,
        unsupported,
        command,
        manifest: manifest_state(&manifest_path, me),
        custom: false,
        manifest_path,
        user_data_dir,
        profiles,
    }
}

fn flatpak_id(key: &str) -> Option<&'static str> {
    Some(match key {
        "chromium" => "org.chromium.Chromium",
        "chrome" => "com.google.Chrome",
        "brave" => "com.brave.Browser",
        "edge" => "com.microsoft.Edge",
        "vivaldi" => "com.vivaldi.Vivaldi",
        _ => return None,
    })
}

/// Sandboxed builds (Flatpak, Snap) can't start a program outside their sandbox. `root` is `/` outside tests.
pub fn unsupported_reason(kind: &Kind, cmd: Option<&Path>, home: &Path, root: &Path) -> Option<String> {
    let flatpak = [root.join("var/lib/flatpak"), home.join(".local/share/flatpak")];
    let snap = [root.join("snap"), root.join("var/lib/snapd/snap")];
    let real = cmd.map(|c| std::fs::canonicalize(c).unwrap_or_else(|_| c.into()));
    let under = |roots: &[PathBuf]| [cmd, real.as_deref()].into_iter().flatten().any(|p| roots.iter().any(|r| p.starts_with(r)));
    let why = |what: &str| Some(format!("{what} build: sandboxed builds can't start a native host outside the sandbox. Use a regular install."));
    if under(&flatpak) {
        return why("Flatpak");
    }
    if under(&snap) || (cmd == Some(root.join("usr/bin/chromium-browser").as_path()) && root.join("snap/chromium").exists()) {
        return why("Snap");
    }
    // No regular command: a Flatpak app folder is all there is of this browser.
    let id = flatpak_id(kind.key).filter(|_| cmd.is_none())?;
    (home.join(".var/app").join(id).is_dir() || flatpak.iter().any(|r| r.join("app").join(id).is_dir())).then(|| why("Flatpak")).flatten()
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn expected_origins() -> Value {
    Value::Array(EXTENSION_IDS.iter().map(|id| json!(format!("chrome-extension://{id}/"))).collect())
}

pub fn manifest_state(path: &Path, me: &Path) -> Manifest {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Manifest::Missing,
        Err(e) => return Manifest::Unreadable(e.to_string()),
    };
    let Ok(v) = serde_json::from_slice::<Value>(&bytes) else { return Manifest::Unreadable("it isn't valid JSON".into()) };
    if v["name"] != HOST_NAME {
        return Manifest::Unreadable(format!("it doesn't name the host {HOST_NAME}"));
    }
    let target = v["path"].as_str().unwrap_or("");
    if target.is_empty() {
        return Manifest::Unreadable("it names no program".into());
    }
    if !Path::new(target).is_absolute() || !same_dir(Path::new(target), me) {
        return Manifest::Elsewhere(target.to_owned());
    }
    if v["type"] == "stdio" && v["allowed_origins"] == expected_origins() { Manifest::Ok } else { Manifest::Outdated }
}

/// Our extension in a profile folder, under either ID. An enabled one wins over a turned-off one, and the
/// unpacked one over the store's if both are enabled.
pub fn ext_state(profile_dir: &Path, ext_dir: &Path) -> Ext {
    let mut found = Ext::Missing;
    for id in EXTENSION_IDS {
        match ext_state_of(profile_dir, ext_dir, id) {
            Ext::Disabled => found = Ext::Disabled,
            Ext::Missing => {}
            on => return on,
        }
    }
    found
}

/// Both copies of the extension are enabled in a profile folder. An unpacked one whose folder is gone doesn't
/// count: the browser can't load it.
fn both_on(profile_dir: &Path, ext_dir: &Path) -> bool {
    EXTENSION_IDS.iter().all(|id| matches!(ext_state_of(profile_dir, ext_dir, id), Ext::On { .. } | Ext::Store))
        && !installed(profile_dir, EXTENSION_ID).is_some_and(|(_, p)| p.is_absolute() && !p.join("manifest.json").is_file())
}

/// One extension ID in a profile folder: Secure Preferences first (where unpacked extensions are kept), then Preferences.
fn ext_state_of(profile_dir: &Path, ext_dir: &Path, id: &str) -> Ext {
    let Some((e, path)) = installed(profile_dir, id) else { return Ext::Missing };
    let reasons = match &e["disable_reasons"] {
        Value::Number(n) => n.as_i64() != Some(0),
        Value::Array(a) => !a.is_empty(),
        _ => false,
    };
    if reasons || e["state"].as_i64() == Some(0) {
        Ext::Disabled
    } else if id == STORE_EXTENSION_ID {
        Ext::Store
    } else {
        Ext::On { ours: same_dir(&path, ext_dir) }
    }
}

/// The browser's record of an installed extension, and where its files are. Removing one can leave its entry
/// behind, empty: only an installed one records a path.
fn installed(profile_dir: &Path, id: &str) -> Option<(Value, PathBuf)> {
    ["Secure Preferences", "Preferences"].iter().find_map(|file| {
        let v = read_json(&profile_dir.join(file))?;
        let e = v.pointer(&format!("/extensions/settings/{id}"))?;
        let path = PathBuf::from(e["path"].as_str()?);
        Some((e.clone(), path))
    })
}

// ---- doing things ----

/// Writes a file next to its final name, then renames it over: readers never see half a file. The temporary
/// name is unique and opened with create_new, so a planted file or link there is never written through.
fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.subsec_nanos());
    let tmp = path.with_file_name(format!(".{name}.{}.{nanos}.{}.tmp", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed)));
    let result = (|| {
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&tmp)?;
        f.write_all(bytes)?;
        f.set_permissions(std::fs::Permissions::from_mode(0o644))?; // whatever the umask said
        drop(f);
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// A folder we may write into: ours, not a symlink, writable by nobody else. Missing folders (and missing
/// parents) are created, then held to the same rule; existing parents must pass `identity::secure_path`.
fn safe_dir(dir: &Path) -> io::Result<()> {
    let bad = |why: &str| io::Error::other(format!("{} {why}", dir.display()));
    if let Some(parent) = dir.parent() {
        if std::fs::symlink_metadata(parent).is_err() {
            safe_dir(parent)?;
        } else {
            // Existing parents, as written (links followed and checked): whoever can rename or replace one
            // could redirect everything below it.
            identity::secure_path(parent, true).map_err(|e| bad(&format!("is below a folder others can change ({e})")))?;
        }
    }
    if std::fs::symlink_metadata(dir).is_err() {
        std::fs::DirBuilder::new().mode(0o755).create(dir).map_err(|e| bad(&format!("can't be created: {e}")))?;
    }
    let m = std::fs::symlink_metadata(dir)?;
    if m.file_type().is_symlink() {
        Err(bad("is a symlink: replace it with a real folder, then try again"))
    } else if !m.is_dir() {
        Err(bad("isn't a folder: move it away, then try again"))
    } else if m.uid() != unsafe { libc::getuid() } {
        Err(bad("belongs to another user: give it back with chown, then try again"))
    } else if m.mode() & 0o022 != 0 {
        Err(bad("can be written by others: run chmod go-w on it, then try again"))
    } else {
        Ok(())
    }
}

/// Writes the manifest that lets the browser start `me`. Refuses to replace a manifest that isn't ours
/// (another program, or one abu can't make sense of) unless `force`.
pub fn register(manifest_path: &Path, me: &Path, force: bool) -> Result<(), RegisterError> {
    if let (false, m @ (Manifest::Elsewhere(_) | Manifest::Unreadable(_))) = (force, manifest_state(manifest_path, me)) {
        return Err(RegisterError::Foreign(m));
    }
    let manifest = json!({
        "name": HOST_NAME,
        "description": "Auren Browser Use: lets local agents work in this browser",
        "path": me,
        "type": "stdio",
        "allowed_origins": expected_origins(),
    });
    let io = |e: io::Error| RegisterError::Io(format!("can't write {}: {e}", manifest_path.display()));
    safe_dir(manifest_path.parent().unwrap_or(Path::new("."))).map_err(io)?;
    write_atomic(manifest_path, &serde_json::to_vec_pretty(&manifest).unwrap()).map_err(io)
}

/// Writes the embedded extension into `dir`, touching only files whose content differs. True if any changed.
pub fn unpack(dir: &Path) -> io::Result<bool> {
    safe_dir(dir)?;
    let mut changed = false;
    for (name, bytes) in EXTENSION_FILES {
        let p = dir.join(name);
        if std::fs::read(&p).ok().as_deref() != Some(bytes) {
            write_atomic(&p, bytes).map_err(|e| io::Error::other(format!("can't write {}: {e}", p.display())))?;
            changed = true;
        }
    }
    Ok(changed)
}

/// How to add abu to a profile: from the Chrome Web Store, or unpacked where the store can't be used.
pub fn load_steps(dir: &Path) -> Vec<String> {
    vec![
        format!("Open {STORE_URL}"),
        "Click Add to Chrome (your browser may put its own name there), then Add extension.".into(),
        format!("No Web Store? In chrome://extensions turn on Developer mode, click Load unpacked and pick {}.", tilde(dir)),
    ]
}

/// The page that walks the user through a step in the browser. Browsers don't open chrome:// addresses
/// given on the command line, so abu opens this local page there and puts the address on the clipboard.
const GUIDE: &str = include_str!("guide.html");

/// Which part of the guide to show.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Guide {
    Load,
    TurnOn,
    Reload,
    FileAccess,
}

impl Guide {
    fn anchor(self) -> &'static str {
        match self {
            Guide::Load => "load",
            Guide::TurnOn => "turnon",
            Guide::Reload => "reload",
            Guide::FileAccess => "files",
        }
    }

    /// The address the user pastes for this step; `id` is the extension's, for its details page.
    pub fn page(self, id: &str) -> String {
        match self {
            Guide::Load => STORE_URL.into(),
            Guide::FileAccess => format!("chrome://extensions/?id={id}"),
            Guide::TurnOn | Guide::Reload => "chrome://extensions".into(),
        }
    }
}

/// Writes the guide next to the extension folder; its file URL.
fn write_guide(ext_dir: &Path, id: &str) -> io::Result<String> {
    let dir = serde_json::to_string(&ext_dir.to_string_lossy()).unwrap().replace("</", "<\\/");
    let html = GUIDE.replace("{{ID}}", id).replace("{{DIR}}", &dir).replace("{{STORE}}", STORE_URL);
    let path = ext_dir.parent().ok_or_else(|| io::Error::other("the extension folder has no parent"))?.join("setup.html");
    write_atomic(&path, html.as_bytes())?;
    let enc: String = path
        .to_string_lossy()
        .bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"/-._~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect();
    Ok(format!("file://{enc}"))
}

/// The one thing to do next for a browser. The setup screen's Enter and `abu setup <browser>` both do it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Next {
    /// Nothing: it's connected, or ready for when it starts.
    Done,
    /// Sandboxed build: abu can't work with it.
    Unsupported,
    /// Write the host entry so the browser can start abu.
    Register,
    /// It has no profile yet: start it (on its extensions page, to load the extension right away).
    Start,
    /// The host entry starts another program: replace it, once the user says so.
    Replace,
    /// Both copies of the extension are on in this profile: the user removes the unpacked one.
    RemoveCopy(usize),
    /// Add the extension to this profile (index into `profiles`).
    Load(usize),
    /// The extension is turned off in this profile.
    TurnOn(usize),
    /// The profile runs an older build: click Reload.
    Reload(usize),
    /// Connected, but "Allow access to file URLs" is off: uploads need it.
    FileAccess(usize),
}

impl BrowserState {
    /// A profile with something wrong that `next` has no guide for: its index, step name and remedy. Both copies of
    /// the extension being on comes first, then versions that don't fit in a connected profile. (An unpacked
    /// extension that needs a reload has `Next::Reload`.)
    pub fn manual_step(&self) -> Option<(usize, &'static str, &'static str)> {
        let twin = self.profiles.iter().position(|p| p.twin).map(|i| (i, "remove_one_copy", TWIN_REMEDY));
        twin.or_else(|| {
            self.profiles.iter().enumerate().find_map(|(i, p)| match (p.fit, p.self_updating) {
                (Fit::UpdateAbu, _) => Some((i, "update_abu", ABU_REMEDY)),
                (Fit::UpdateExtension, true) => Some((i, "update_extension", STORE_REMEDY)),
                _ => None,
            })
        })
    }

    /// The next step. `after`: the profile the last Load was for, so Enter again moves on to the next one.
    pub fn next(&self, after: Option<usize>) -> Next {
        if self.unsupported.is_some() {
            return Next::Unsupported;
        }
        match self.manifest {
            Manifest::Ok => {}
            Manifest::Missing | Manifest::Outdated => return Next::Register,
            Manifest::Elsewhere(_) | Manifest::Unreadable(_) => return Next::Replace,
        }
        if self.profiles.is_empty() {
            return Next::Start;
        }
        let find = |f: &dyn Fn(&ProfileState) -> bool| -> Option<usize> {
            let n = self.profiles.len();
            let start = after.map_or(0, |a| a + 1);
            (0..n).map(|i| (start + i) % n).find(|&i| f(&self.profiles[i]))
        };
        // Two copies first: anything else could be done to the one that is about to go.
        if let Some(i) = find(&|p| p.twin) {
            return Next::RemoveCopy(i);
        }
        // A connected profile that needs something first, then the rest; loading comes before turning on.
        if let Some(i) = find(&|p| p.fit == Fit::UpdateExtension && !p.self_updating) {
            return Next::Reload(i);
        }
        if let Some(i) = find(&|p| p.file_switch_off()) {
            return Next::FileAccess(i);
        }
        if self.connected() == 0 {
            if let Some(i) = find(&|p| p.ext == Ext::Missing) {
                return Next::Load(i);
            }
            if let Some(i) = find(&|p| p.ext == Ext::Disabled) {
                return Next::TurnOn(i);
            }
        }
        Next::Done
    }

    /// The address the user pastes for `step` in one profile: its details page is that profile's extension's.
    pub fn guide_page(&self, profile: Option<usize>, step: Guide) -> String {
        step.page(profile.and_then(|i| self.profiles.get(i)).map_or(EXTENSION_ID, |p| p.ext.id()))
    }

    /// Opens the guide for `step` in one profile (`None`: the browser's default), with the address to paste
    /// on the clipboard. Starts the browser if it isn't running; a running one opens a window in that profile.
    /// True if the clipboard was set.
    pub fn open_guide(&self, profile: Option<usize>, step: Guide, ext_dir: &Path) -> Result<bool, String> {
        let cmd = self.command.as_ref().ok_or_else(|| format!("abu can't find the command that starts {}", self.name()))?;
        let id = profile.and_then(|i| self.profiles.get(i)).map_or(EXTENSION_ID, |p| p.ext.id());
        let url = write_guide(ext_dir, id).map_err(|e| format!("can't write the setup guide: {e}"))? + "#" + step.anchor();
        let mut c = std::process::Command::new(cmd);
        if self.custom {
            c.arg(format!("--user-data-dir={}", self.user_data_dir.display()));
        }
        if let Some(i) = profile {
            c.arg(format!("--profile-directory={}", self.profiles.get(i).ok_or("no such profile")?.profile.dir));
        }
        c.arg(url);
        spawn_detached(&mut c).map_err(|e| format!("can't start {cmd}: {e}"))?;
        Ok(copy(&self.guide_page(profile, step)))
    }
}

fn spawn_detached(c: &mut std::process::Command) -> std::io::Result<()> {
    use std::os::unix::process::CommandExt;
    let mut child = c
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// Puts `text` on the clipboard (wl-copy, xclip or xsel, whichever there is). False if none worked.
pub fn copy(text: &str) -> bool {
    use std::io::Write;
    let path = std::env::var_os("PATH").unwrap_or_default();
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
    let tools: [(&str, &[&str], bool); 3] =
        [("wl-copy", &[], wayland), ("xclip", &["-selection", "clipboard"], true), ("xsel", &["--clipboard", "--input"], true)];
    tools.iter().filter(|(t, _, ok)| *ok && on_path(t, &path).is_some()).any(|(t, args, _)| {
        let child = std::process::Command::new(t)
            .args(*args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
        child.is_ok_and(|mut c| {
            let wrote = c.stdin.take().is_some_and(|mut i| i.write_all(text.as_bytes()).is_ok());
            wrote && c.wait().is_ok_and(|s| s.success())
        })
    })
}

// ---- what's wrong, and what to do ----

impl BrowserState {
    pub fn name(&self) -> &'static str {
        self.kind.name
    }

    /// The name as listed: a browser started on its own folder is told apart from the default one.
    pub fn title(&self) -> String {
        if self.custom { format!("{} (custom)", self.kind.name) } else { self.kind.name.into() }
    }

    fn count(&self, f: impl Fn(&ProfileState) -> bool) -> usize {
        self.profiles.iter().filter(|p| f(p)).count()
    }

    pub fn connected(&self) -> usize {
        self.count(|p| p.connected)
    }

    pub fn problems(&self, ext_dir: &Path) -> Vec<Problem> {
        let name = self.name();
        let mut out = Vec::new();
        let mut add = |level, text: String, fix: String| out.push(Problem { level, text, fix });
        if let Some(why) = &self.unsupported {
            add(Level::Info, why.clone(), String::new());
            return out;
        }
        let register = format!("Run: abu setup {}", self.kind.key);
        match &self.manifest {
            Manifest::Ok => {}
            Manifest::Missing => add(Level::Action, format!("Not registered: {name} can't start abu yet"), register),
            Manifest::Outdated => add(Level::Action, format!("{name} allows a different extension than this abu's"), register),
            Manifest::Elsewhere(p) => add(
                Level::Error,
                format!("{name} starts another program for abu: {p}"),
                format!("Run: abu setup {} --force (it replaces the entry)", self.kind.key),
            ),
            Manifest::Unreadable(e) => add(
                Level::Error,
                format!("The host entry {} isn't usable: {e}", tilde(&self.manifest_path)),
                format!("Run: abu setup {} --force (it writes a fresh one)", self.kind.key),
            ),
        }
        let total = self.profiles.len();
        let which = |n: usize, one: &ProfileState| match n {
            1 => one.profile.name.clone(),
            n if n == total => format!("all {total} profiles"),
            n => format!("{n} of {total} profiles"),
        };
        let pick = |f: &dyn Fn(&ProfileState) -> bool| -> Option<(usize, &ProfileState)> {
            self.profiles.iter().find(|p| f(p)).map(|p| (self.count(|q| f(q)), p))
        };
        if let Some((n, p)) = pick(&|p| p.ext == Ext::Missing) {
            add(
                Level::Action,
                format!("Extension not loaded in {}", which(n, p)),
                format!("Run: abu setup {}", self.kind.key),
            );
        }
        if let Some((n, p)) = pick(&|p| p.ext == Ext::Disabled) {
            add(Level::Action, format!("Extension turned off in {}", which(n, p)), "Turn on Auren Browser Use in chrome://extensions.".into());
        }
        if let Some((n, p)) = pick(&|p| p.ext == (Ext::On { ours: false }) && !p.twin) {
            add(
                Level::Info,
                format!("Extension loads from another folder in {}", which(n, p)),
                format!("It works, but won't update with abu. To switch, remove it and load {}.", tilde(ext_dir)),
            );
        }
        if let Some((n, p)) = pick(&|p| p.twin) {
            add(Level::Action, format!("Both copies of the extension are on in {}: only one can connect", which(n, p)), TWIN_REMEDY.into());
        }
        if let Some((n, p)) = pick(&|p| p.fit == Fit::UpdateExtension && !p.self_updating) {
            add(
                Level::Action,
                format!("Extension older than this abu in {}", which(n, p)),
                format!("Run abu setup {} (it updates the extension's files), then click Reload on Auren Browser Use in chrome://extensions.", self.kind.key),
            );
        }
        if let Some((n, p)) = pick(&|p| p.fit == Fit::UpdateExtension && p.self_updating) {
            add(Level::Action, format!("Extension older than this abu in {}", which(n, p)), STORE_REMEDY.into());
        }
        if let Some((n, p)) = pick(&|p| p.fit == Fit::UpdateAbu) {
            add(Level::Action, format!("abu older than the extension in {}", which(n, p)), ABU_REMEDY.into());
        }
        if let Some((n, p)) = pick(&|p| p.file_switch_off()) {
            add(
                Level::Action,
                format!("Connected, but file access is off in {}", which(n, p)),
                "Turn on Allow access to file URLs for Auren Browser Use in chrome://extensions, needed for uploads.".into(),
            );
        }
        if let Some((n, p)) = pick(&|p| p.store_cant_read_files()) {
            add(
                Level::Info,
                format!("Uploads from disk don't work in {} yet", which(n, p)),
                "The store copy has no Allow access to file URLs switch. To upload now, remove it there and load the unpacked copy from abu's folder (abu setup).".into(),
            );
        }
        out.sort_by_key(|p| p.level);
        out
    }

    pub fn status(&self, ext_dir: &Path) -> Status {
        if self.unsupported.is_some() {
            Status::Unsupported
        } else if self.problems(ext_dir).iter().any(|p| p.level == Level::Error) {
            Status::Error
        } else if self.manifest != Manifest::Ok {
            Status::NeedsSetup
        } else if self.connected() > 0 {
            Status::Connected
        } else if self.profiles.iter().any(|p| matches!(p.ext, Ext::On { .. } | Ext::Store)) {
            Status::Ready
        } else {
            Status::NeedsSetup
        }
    }
}

impl Scan {
    pub fn connected(&self) -> usize {
        self.browsers.iter().map(BrowserState::connected).sum()
    }

    /// Problems that aren't about one browser.
    pub fn general_problems(&self) -> Vec<Problem> {
        let mut out = vec![];
        if let Some(e) = &self.binary_error {
            out.push(Problem { level: Level::Error, text: format!("abu {e}"), fix: "Run abu from its installed path.".into() });
        }
        if let Some(e) = &self.config_error {
            out.push(Problem {
                level: Level::Error,
                text: format!("Config problem: {e}"),
                fix: "Fix that file. abu won't start in any browser while it is broken.".into(),
            });
        }
        out
    }

    /// Something is connected and nothing is broken.
    pub fn healthy(&self) -> bool {
        self.connected() > 0
            && self.browsers.iter().all(|b| b.status(&self.ext_dir) != Status::Error)
            && self.general_problems().iter().all(|p| p.level != Level::Error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("abu-setup-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn guide_page_names_the_folder_safely() {
        let d = tmp("guide").join("my data</script>");
        std::fs::create_dir_all(&d).unwrap();
        let url = write_guide(&d.join("extension"), EXTENSION_ID).unwrap();
        assert!(url.starts_with("file:///") && url.ends_with("/my%20data%3C/script%3E/setup.html"), "{url}");
        let html = std::fs::read_to_string(d.join("setup.html")).unwrap();
        assert!(!html.contains("{{") && html.contains(EXTENSION_ID));
        assert!(html.contains(r#"my data<\/script>/extension""#), "the path stays inside its string");
        assert_eq!(html.matches("</script>").count(), 1);
        // the details page of a store install is the store ID's
        write_guide(&d.join("extension"), STORE_EXTENSION_ID).unwrap();
        let html = std::fs::read_to_string(d.join("setup.html")).unwrap();
        assert!(html.contains(&format!("chrome://extensions/?id={STORE_EXTENSION_ID}")) && !html.contains(EXTENSION_ID));
        assert_eq!(Guide::FileAccess.page(STORE_EXTENSION_ID), format!("chrome://extensions/?id={STORE_EXTENSION_ID}"));
        assert_eq!(Guide::Load.page(STORE_EXTENSION_ID), STORE_URL);
        assert!(html.contains(&format!("href=\"{STORE_URL}\"")) && STORE_URL.ends_with(STORE_EXTENSION_ID));
    }

    #[test]
    fn existing_parents_must_be_secure() {
        use std::os::unix::fs::PermissionsExt;
        let t = tmp("parents");
        let open = t.join("open");
        fs::create_dir_all(&open).unwrap();
        fs::set_permissions(&open, fs::Permissions::from_mode(0o777)).unwrap();
        let err = safe_dir(&open.join("ext")).unwrap_err().to_string();
        assert!(err.contains("below a folder others can change"), "{err}");
        assert!(!open.join("ext").exists());
        let fine = t.join("fine");
        fs::create_dir_all(&fine).unwrap();
        fs::set_permissions(&fine, fs::Permissions::from_mode(0o755)).unwrap();
        safe_dir(&fine.join("a/b/ext")).unwrap();
    }

    fn brave() -> &'static Kind {
        identity::kind("brave").unwrap()
    }

    /// A folder abu accepts to write into (what a browser makes), whatever the umask.
    fn mkdir(p: &Path) {
        fs::create_dir_all(p).unwrap();
        fs::set_permissions(p, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn manifest_states() {
        let d = tmp("manifest");
        let (m, me) = (d.join("NativeMessagingHosts/dev.auren.abu.json"), d.join("abu"));
        fs::write(&me, "").unwrap();
        assert_eq!(manifest_state(&m, &me), Manifest::Missing);
        register(&m, &me, false).unwrap();
        assert_eq!(manifest_state(&m, &me), Manifest::Ok);
        assert_eq!(fs::metadata(&m).unwrap().permissions().mode() & 0o777, 0o644);
        let v: Value = read_json(&m).unwrap();
        assert_eq!(v["name"], HOST_NAME);
        let both = json!([format!("chrome-extension://{EXTENSION_ID}/"), format!("chrome-extension://{STORE_EXTENSION_ID}/")]);
        assert_eq!(v["allowed_origins"], both, "the unpacked extension and the store's");
        // Another extension ID is allowed too: not ok.
        let mut other = v.clone();
        other["allowed_origins"] = json!(["chrome-extension://x/", format!("chrome-extension://{EXTENSION_ID}/"), format!("chrome-extension://{STORE_EXTENSION_ID}/")]);
        fs::write(&m, other.to_string()).unwrap();
        assert_eq!(manifest_state(&m, &me), Manifest::Outdated);
        // An entry from before the store's ID existed names only the pinned one: outdated, and abu setup rewrites it.
        let mut old = v.clone();
        old["allowed_origins"] = json!([format!("chrome-extension://{EXTENSION_ID}/")]);
        fs::write(&m, old.to_string()).unwrap();
        assert_eq!(manifest_state(&m, &me), Manifest::Outdated);
        register(&m, &me, false).unwrap();
        assert_eq!(manifest_state(&m, &me), Manifest::Ok);
        assert_eq!(read_json(&m).unwrap()["allowed_origins"], both);
        other["path"] = json!("/opt/other/abu");
        fs::write(&m, other.to_string()).unwrap();
        assert_eq!(manifest_state(&m, &me), Manifest::Elsewhere("/opt/other/abu".into()));
        // A relative path never names us, even if it would resolve to us from here.
        other["path"] = json!("abu");
        fs::write(&m, other.to_string()).unwrap();
        assert_eq!(manifest_state(&m, &me), Manifest::Elsewhere("abu".into()));
        // Ours but with a stale field: outdated. Not our name, or no program: not ours.
        let mut stale = v.clone();
        stale["type"] = json!("pipe");
        fs::write(&m, stale.to_string()).unwrap();
        assert_eq!(manifest_state(&m, &me), Manifest::Outdated);
        let mut renamed = v.clone();
        renamed["name"] = json!("com.example.other");
        fs::write(&m, renamed.to_string()).unwrap();
        assert!(matches!(manifest_state(&m, &me), Manifest::Unreadable(_)));
        let mut empty = v.clone();
        empty["path"] = json!("");
        fs::write(&m, empty.to_string()).unwrap();
        assert!(matches!(manifest_state(&m, &me), Manifest::Unreadable(_)));
        fs::write(&m, "{nope").unwrap();
        assert!(matches!(manifest_state(&m, &me), Manifest::Unreadable(_)));
    }

    #[test]
    fn register_keeps_another_programs_manifest() {
        let d = tmp("register");
        let (m, me) = (d.join("Host/dev.auren.abu.json"), d.join("abu"));
        mkdir(m.parent().unwrap());
        fs::write(&m, json!({"name": HOST_NAME, "path": "/opt/other/abu", "type": "stdio"}).to_string()).unwrap();
        let before = fs::read(&m).unwrap();
        assert!(matches!(register(&m, &me, false), Err(RegisterError::Foreign(Manifest::Elsewhere(p))) if p == "/opt/other/abu"));
        assert_eq!(fs::read(&m).unwrap(), before);
        // A manifest abu can't make sense of isn't ours to replace either.
        for junk in ["{nope", "[]", "{\"name\": \"dev.auren.abu\"}"] {
            fs::write(&m, junk).unwrap();
            assert!(matches!(register(&m, &me, false), Err(RegisterError::Foreign(Manifest::Unreadable(_)))), "{junk}");
            assert_eq!(fs::read_to_string(&m).unwrap(), junk);
        }
        register(&m, &me, true).unwrap();
        assert_eq!(manifest_state(&m, &me), Manifest::Ok);
        // Ours, even if stale, is rewritten without force. No temporary file is left behind.
        fs::write(&m, json!({"name": HOST_NAME, "path": me, "type": "stdio", "allowed_origins": ["chrome-extension://x/"]}).to_string()).unwrap();
        register(&m, &me, false).unwrap();
        assert_eq!(manifest_state(&m, &me), Manifest::Ok);
        assert_eq!(fs::read_dir(m.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn writes_only_into_folders_that_are_ours_alone() {
        let d = tmp("safe");
        let me = d.join("abu");
        // A symlinked extension folder is refused, and nothing lands in its target.
        let (target, link) = (d.join("elsewhere"), d.join("ext-link"));
        mkdir(&target);
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let e = unpack(&link).unwrap_err().to_string();
        assert!(e.contains("symlink") && e.contains("ext-link"), "{e}");
        assert_eq!(fs::read_dir(&target).unwrap().count(), 0);
        // So is a folder others can write to, for the extension and for the manifest.
        let open = d.join("open");
        mkdir(&open);
        fs::set_permissions(&open, fs::Permissions::from_mode(0o775)).unwrap();
        assert!(unpack(&open).unwrap_err().to_string().contains("chmod go-w"));
        let m = open.join("dev.auren.abu.json");
        assert!(matches!(register(&m, &me, true), Err(RegisterError::Io(e)) if e.contains("chmod go-w")));
        assert!(!m.exists());
        // A symlinked NativeMessagingHosts folder is refused too.
        let hosts = d.join("browser/NativeMessagingHosts");
        mkdir(&d.join("browser"));
        std::os::unix::fs::symlink(&target, &hosts).unwrap();
        assert!(matches!(register(&hosts.join("dev.auren.abu.json"), &me, false), Err(RegisterError::Io(e)) if e.contains("symlink")));
        // Missing folders are created, mode 0755 at most, and then work.
        let fresh = d.join("a/b/extension");
        assert!(unpack(&fresh).unwrap());
        assert_eq!(fs::metadata(&fresh).unwrap().permissions().mode() & 0o022, 0);
    }

    #[test]
    fn temporary_files_are_unique_and_cleaned_up() {
        let d = tmp("atomic");
        let f = d.join("out.json");
        // A squatter on the old fixed temporary name changes nothing.
        std::os::unix::fs::symlink(d.join("victim"), d.join(".out.json.tmp")).unwrap();
        write_atomic(&f, b"one").unwrap();
        write_atomic(&f, b"two").unwrap();
        assert_eq!(fs::read(&f).unwrap(), b"two");
        assert!(!d.join("victim").exists());
        assert_eq!(fs::read_dir(&d).unwrap().count(), 2);
        // A failed rename (the destination is a folder) removes its temporary file.
        let dir_dest = d.join("dest");
        fs::create_dir(&dir_dest).unwrap();
        assert!(write_atomic(&dir_dest, b"x").is_err());
        assert_eq!(fs::read_dir(&d).unwrap().count(), 3);
    }

    #[test]
    fn this_binary_is_absolute() {
        assert!(this_binary().unwrap().is_absolute());
    }

    #[test]
    fn an_older_extension_build_is_flagged() {
        let d = tmp("outdated");
        let (udd, me, ext) = (d.join("brave"), d.join("abu"), d.join("ext"));
        fs::create_dir_all(udd.join("Default")).unwrap();
        fs::write(udd.join("Local State"), json!({"profile": {"info_cache": {"Default": {"name": "Personal"}}}}).to_string()).unwrap();
        let live = |v: &str| [Live { browser: "brave".into(), user_data_dir: udd.display().to_string(), profile_dir: "Default".into(), file_access: Some(true), extension: Some(v.into()), ..Default::default() }];
        let flagged = |v: &str| inspect(brave(), None, None, udd.clone(), &me, &ext, &live(v)).problems(&ext).iter().any(|p| p.text.starts_with("Extension older than this abu"));
        assert!(flagged("0.1.0 build 000000000000"));
        assert!(!flagged(&extension_build()));
        assert!(extension_build().contains(" build "), "{}", extension_build());
    }

    #[test]
    fn an_unpacked_extension_must_be_this_build_and_a_store_one_only_fit_the_api() {
        let live = |build: &str, api: Option<u32>, min: Option<u32>, install: Option<&str>| Live {
            extension: Some(build.into()),
            api,
            min_host_api: min,
            install: install.map(Into::into),
            ..Default::default()
        };
        let (mine, other) = (extension_build(), "0.1.0 build 000000000000");
        // unpacked, or an install it can't place: the exact build
        assert_eq!(live(&mine, Some(1), Some(0), Some("development")).fit(), Fit::Fine);
        assert_eq!(live(other, Some(1), Some(0), Some("development")).fit(), Fit::UpdateExtension);
        assert_eq!(live(other, None, None, None).fit(), Fit::UpdateExtension); // an older extension says nothing
        // from the store or by policy: any build that fits the API
        assert_eq!(live(other, Some(1), Some(0), Some("normal")).fit(), Fit::Fine);
        assert_eq!(live(other, Some(1), Some(0), Some("admin")).fit(), Fit::Fine);
        // the API decides for both
        assert_eq!(live(&mine, Some(0), Some(0), Some("normal")).fit_with(1, 1), Fit::UpdateExtension);
        assert_eq!(live(&mine, None, None, Some("normal")).fit_with(1, 1), Fit::UpdateExtension);
        assert_eq!(live(&mine, Some(1), Some(2), Some("normal")).fit_with(1, 0), Fit::UpdateAbu);
        assert_eq!(live(&mine, Some(1), Some(2), Some("development")).fit_with(1, 0), Fit::UpdateAbu);
        assert_eq!(live(&mine, Some(1), Some(1), Some("normal")).fit_with(1, 0), Fit::Fine);
        // no answer from the extension: nothing to say; an answer without its build is still judged on the API
        assert_eq!(Live::default().fit(), Fit::Fine);
        let no_build = |api: Option<u32>, min: Option<u32>, install: Option<&str>| Live { api, min_host_api: min, install: install.map(Into::into), ..Default::default() };
        assert_eq!(no_build(Some(1), Some(2), Some("normal")).fit_with(1, 0), Fit::UpdateAbu);
        assert_eq!(no_build(Some(0), Some(0), Some("normal")).fit_with(1, 1), Fit::UpdateExtension);
        assert_eq!(no_build(Some(1), Some(0), Some("development")).fit_with(1, 0), Fit::Fine); // no build to compare
    }

    #[test]
    fn a_connected_browser_with_versions_that_dont_fit_names_its_remedy() {
        let p = |fit, self_updating| ProfileState {
            profile: Profile { dir: "Default".into(), name: "Personal".into(), email: String::new() },
            ext: Ext::On { ours: true },
            connected: true,
            file_access: Some(true),
            fit,
            self_updating,
            twin: false,
        };
        let b = |profiles: Vec<ProfileState>| BrowserState {
            kind: brave(),
            command: None,
            user_data_dir: PathBuf::from("/nonexistent/brave"),
            manifest_path: PathBuf::from("/nonexistent/brave/NativeMessagingHosts/dev.auren.abu.json"),
            manifest: Manifest::Ok,
            custom: false,
            unsupported: None,
            profiles,
        };
        assert_eq!(b(vec![p(Fit::Fine, false)]).manual_step(), None);
        assert_eq!(b(vec![p(Fit::UpdateExtension, false)]).manual_step(), None); // that one has Next::Reload
        assert_eq!(b(vec![p(Fit::UpdateExtension, true)]).manual_step().map(|(i, s, _)| (i, s)), Some((0, "update_extension")));
        let two = b(vec![p(Fit::Fine, false), p(Fit::UpdateAbu, false)]);
        assert_eq!(two.manual_step().map(|(i, s, _)| (i, s)), Some((1, "update_abu")));
        assert!(two.manual_step().unwrap().2.contains("restart the browser"));
        // both copies of the extension on comes before a version that doesn't fit, even in a later profile
        let twin = b(vec![p(Fit::Fine, false), ProfileState { twin: true, ..p(Fit::UpdateAbu, false) }]);
        assert_eq!(twin.manual_step().map(|(i, s, _)| (i, s)), Some((1, "remove_one_copy")));
        let both = b(vec![p(Fit::UpdateAbu, false), ProfileState { twin: true, ..p(Fit::Fine, false) }]);
        assert_eq!(both.manual_step().map(|(i, s, r)| (i, s, r)), Some((1, "remove_one_copy", TWIN_REMEDY)));
    }

    #[test]
    fn the_problems_say_which_side_to_update() {
        let d = tmp("sides");
        let (udd, me, ext) = (d.join("brave"), d.join("abu"), d.join("ext"));
        fs::create_dir_all(udd.join("Default")).unwrap();
        fs::write(udd.join("Local State"), json!({"profile": {"info_cache": {"Default": {"name": "Personal"}}}}).to_string()).unwrap();
        let said = |l: Live| -> Vec<String> {
            let l = [Live { browser: "brave".into(), user_data_dir: udd.display().to_string(), profile_dir: "Default".into(), ..l }];
            inspect(brave(), None, None, udd.clone(), &me, &ext, &l).problems(&ext).into_iter().map(|p| p.text).collect()
        };
        let store = |build: &str, min_host_api: u32| Live { extension: Some(build.into()), api: Some(API), min_host_api: Some(min_host_api), install: Some("normal".into()), ..Default::default() };
        // another build from the store is fine; the same extension asking for a newer abu is not
        assert!(!said(store("0.1.0 build 000000000000", 0)).iter().any(|t| t.starts_with("Extension older")));
        assert!(said(store(&extension_build(), API + 1)).iter().any(|t| t.starts_with("abu older than the extension")));
        // an unpacked one on another build is told to reload
        let unpacked = Live { extension: Some("0.1.0 build 000000000000".into()), install: Some("development".into()), ..Default::default() };
        assert!(said(unpacked).iter().any(|t| t.starts_with("Extension older than this abu")));
    }

    #[test]
    fn config_and_binary_errors_are_errors_not_uploads_off() {
        let d = tmp("general");
        let (me, ext) = (d.join("abu"), d.join("ext"));
        let b = inspect(brave(), None, None, d.join("brave"), &me, &ext, &[]);
        let mut scan = Scan { browsers: vec![b], ext_dir: ext, config_path: d.join("config.toml"), uploads: None, upload_dirs: vec![], agents: vec![], config_error: None, binary_error: None };
        assert!(scan.general_problems().is_empty());
        scan.config_error = Some(format!("{}: unknown field `blok`", scan.config_path.display()));
        let p = scan.general_problems();
        assert_eq!(p.len(), 1);
        assert!(p[0].level == Level::Error && p[0].text.contains("config.toml: unknown field") && !p[0].fix.is_empty());
        scan.config_error = None;
        scan.binary_error = Some("can't tell where abu is installed (denied)".into());
        assert!(scan.general_problems().iter().any(|p| p.level == Level::Error && p.fix.contains("installed path")));
        assert!(!scan.healthy());
    }

    #[test]
    fn custom_folders_of_running_browsers_are_found() {
        let live = |dir: &str| Live { browser: "brave".into(), user_data_dir: dir.into(), profile_dir: "Default".into(), ..Default::default() };
        let default = Path::new("/nonexistent/default/brave");
        let l = [live("/nonexistent/default/brave"), live("/nonexistent/custom"), live("/nonexistent/custom"), live("")];
        assert_eq!(custom_dirs(&l, brave(), default), vec![PathBuf::from("/nonexistent/custom")]);
        assert!(custom_dirs(&l, identity::kind("chrome").unwrap(), default).is_empty());
    }

    #[test]
    fn unpack_writes_only_what_differs() {
        let d = tmp("unpack").join("abu/extension");
        assert!(unpack(&d).unwrap());
        assert_eq!(fs::read(d.join("background.js")).unwrap(), EXTENSION_FILES[1].1);
        let before = fs::metadata(d.join("manifest.json")).unwrap().modified().unwrap();
        assert!(!unpack(&d).unwrap());
        assert_eq!(fs::metadata(d.join("manifest.json")).unwrap().modified().unwrap(), before);
        fs::write(d.join("background.js"), "old").unwrap();
        assert!(unpack(&d).unwrap());
        assert_eq!(fs::read(d.join("background.js")).unwrap(), EXTENSION_FILES[1].1);
    }

    fn settings(entry: Value) -> String {
        settings_for(EXTENSION_ID, entry)
    }

    fn settings_for(id: &str, entry: Value) -> String {
        json!({"extensions": {"settings": {id: entry}}}).to_string()
    }

    #[test]
    fn extension_state_from_preferences() {
        let d = tmp("ext");
        let ext = d.join("data/abu/extension");
        assert_eq!(ext_state(&d, &ext), Ext::Missing);
        fs::write(d.join("Preferences"), json!({"extensions": {"settings": {"other": {}}}}).to_string()).unwrap();
        assert_eq!(ext_state(&d, &ext), Ext::Missing);
        fs::write(d.join("Preferences"), settings(json!({}))).unwrap(); // what removing it leaves behind
        assert_eq!(ext_state(&d, &ext), Ext::Missing);
        fs::write(d.join("Preferences"), settings(json!({"path": "/elsewhere", "state": 1}))).unwrap();
        assert_eq!(ext_state(&d, &ext), Ext::On { ours: false });
        // Secure Preferences wins.
        fs::create_dir_all(&ext).unwrap();
        fs::write(d.join("Secure Preferences"), settings(json!({"path": ext, "state": 1, "disable_reasons": 0}))).unwrap();
        assert_eq!(ext_state(&d, &ext), Ext::On { ours: true });
        fs::write(d.join("Secure Preferences"), settings(json!({"path": ext, "state": 1, "disable_reasons": 1}))).unwrap();
        assert_eq!(ext_state(&d, &ext), Ext::Disabled);
        fs::write(d.join("Secure Preferences"), settings(json!({"path": ext, "state": 0}))).unwrap();
        assert_eq!(ext_state(&d, &ext), Ext::Disabled);
    }

    #[test]
    fn extension_state_of_a_store_install() {
        let d = tmp("ext-store");
        let ext = d.join("data/abu/extension");
        let store = |entry: Value| settings_for(STORE_EXTENSION_ID, entry);
        // From the store its files sit in the browser's own folder, never in abu's: still ours to talk to.
        fs::write(d.join("Preferences"), store(json!({"path": "bmmgmgfkcpleokihmkckkpmfkipageam/0.1.1_0", "state": 1}))).unwrap();
        assert_eq!(ext_state(&d, &ext), Ext::Store);
        assert_eq!(Ext::Store.id(), STORE_EXTENSION_ID);
        assert_eq!(Ext::On { ours: true }.id(), EXTENSION_ID);
        fs::write(d.join("Preferences"), store(json!({"path": "1.0_0", "state": 1, "disable_reasons": [1]}))).unwrap();
        assert_eq!(ext_state(&d, &ext), Ext::Disabled);
        // Both installed: an enabled one wins over a turned-off one, whichever it is...
        fs::write(d.join("Secure Preferences"), settings(json!({"path": "/elsewhere", "state": 1}))).unwrap();
        assert_eq!(ext_state(&d, &ext), Ext::On { ours: false });
        fs::write(d.join("Secure Preferences"), settings(json!({"path": "/elsewhere", "state": 0}))).unwrap();
        fs::write(d.join("Preferences"), store(json!({"path": "1.0_0", "state": 1}))).unwrap();
        assert_eq!(ext_state(&d, &ext), Ext::Store);
        // ...and with both enabled, the unpacked one.
        fs::write(d.join("Secure Preferences"), settings(json!({"path": "/elsewhere", "state": 1}))).unwrap();
        assert_eq!(ext_state(&d, &ext), Ext::On { ours: false });
    }

    #[test]
    fn inspect_a_browser_and_list_its_problems() {
        let d = tmp("inspect");
        let (udd, me, ext) = (d.join("brave"), d.join("abu"), d.join("ext"));
        fs::write(&me, "").unwrap();
        mkdir(&udd.join("Default"));
        mkdir(&udd.join("Profile 2"));
        fs::write(
            udd.join("Local State"),
            json!({"profile": {"info_cache": {
                "Default": {"name": "Personal", "user_name": "me@example.com"},
                "Profile 2": {"name": "Work", "user_name": ""}}}}).to_string(),
        )
        .unwrap();
        fs::write(udd.join("Default/Secure Preferences"), settings(json!({"path": ext, "state": 1}))).unwrap();
        let live = [Live {
            browser: "brave".into(),
            user_data_dir: udd.to_string_lossy().into(),
            profile_dir: "Default".into(),
            file_access: Some(false),
            ..Default::default()
        }];
        let b = inspect(brave(), Some("brave".into()), None, udd.clone(), &me, &ext, &live);
        assert_eq!(b.manifest, Manifest::Missing);
        assert_eq!(b.manifest_path, udd.join("NativeMessagingHosts/dev.auren.abu.json"));
        assert_eq!((b.profiles[0].connected, b.profiles[1].connected), (true, false));
        assert_eq!((b.profiles[0].ext, b.profiles[1].ext), (Ext::On { ours: true }, Ext::Missing));
        let texts: Vec<String> = b.problems(&ext).into_iter().map(|p| p.text).collect();
        assert!(texts[0].starts_with("Not registered: Brave can't start abu yet"));
        assert!(texts.contains(&"Extension not loaded in Work".to_string()));
        assert!(texts.iter().any(|t| t.starts_with("Connected, but file access is off")));
        assert_eq!(b.status(&ext), Status::NeedsSetup);
        register(&b.manifest_path, &me, false).unwrap();
        let b = inspect(brave(), None, None, udd, &me, &ext, &live);
        assert_eq!(b.status(&ext), Status::Connected);
    }

    #[test]
    fn a_profile_with_the_store_extension_needs_nothing_loaded() {
        let d = tmp("inspect-store");
        let (udd, me, ext) = (d.join("brave"), d.join("abu"), d.join("ext"));
        fs::write(&me, "").unwrap();
        mkdir(&udd.join("Default"));
        mkdir(&udd.join("Profile 2"));
        fs::write(
            udd.join("Local State"),
            json!({"profile": {"info_cache": {"Default": {"name": "Personal", "user_name": ""}, "Profile 2": {"name": "Work", "user_name": ""}}}}).to_string(),
        )
        .unwrap();
        fs::write(udd.join("Default/Preferences"), settings_for(STORE_EXTENSION_ID, json!({"path": "1.0_0", "state": 1}))).unwrap();
        let live = |install: &str| [Live {
            browser: "brave".into(),
            user_data_dir: udd.to_string_lossy().into(),
            profile_dir: "Default".into(),
            file_access: Some(false),
            extension: Some("0.1.0 build aaaaaaaaaaaa".into()),
            api: Some(API),
            min_host_api: Some(0),
            install: Some(install.into()),
        }];
        // not connected yet: ready for when it starts, nothing to load or turn on in that profile
        let b = inspect(brave(), Some("brave".into()), None, udd.clone(), &me, &ext, &[]);
        register(&b.manifest_path, &me, false).unwrap();
        let b = inspect(brave(), Some("brave".into()), None, udd.clone(), &me, &ext, &[]);
        assert_eq!((b.profiles[0].ext, b.profiles[0].label()), (Ext::Store, "Loaded, not connected"));
        assert_eq!(b.profiles[1].ext, Ext::Missing);
        assert_eq!(b.next(None), Next::Load(1), "only the other profile still needs the extension");
        let texts: Vec<String> = b.problems(&ext).into_iter().map(|p| p.text).collect();
        assert!(texts.contains(&"Extension not loaded in Work".to_string()));
        assert!(!texts.iter().any(|t| t.contains("another folder") || t.contains("turned off") || t.contains("Personal")), "{texts:?}");
        // connected through the store's extension: its build differs from this abu's and that is fine; file access is next, with its own ID
        let b = inspect(brave(), None, None, udd.clone(), &me, &ext, &live("normal"));
        assert_eq!((b.profiles[0].connected, b.profiles[0].fit, b.profiles[0].self_updating), (true, Fit::Fine, true));
        // the store copy has no file access switch, so that is no step for the user: it is only said, as information
        assert_eq!(b.next(None), Next::Done);
        let found = b.problems(&ext);
        assert!(!found.iter().any(|p| p.level == Level::Action && p.text.contains("file access")), "{found:?}");
        let said = found.iter().find(|p| p.text.starts_with("Uploads from disk don't work in Personal")).expect("said");
        assert_eq!(said.level, Level::Info);
        // the unpacked copy has the switch: asking for it is right there
        assert_eq!(b.guide_page(Some(0), Guide::FileAccess), format!("chrome://extensions/?id={STORE_EXTENSION_ID}"));
        assert_eq!(b.guide_page(Some(1), Guide::FileAccess), format!("chrome://extensions/?id={EXTENSION_ID}"));
        assert_eq!(b.guide_page(None, Guide::FileAccess), format!("chrome://extensions/?id={EXTENSION_ID}"));
    }

    #[test]
    fn both_copies_of_the_extension_on_in_one_profile_is_a_twin() {
        let d = tmp("twin");
        let (udd, me, ext) = (d.join("brave"), d.join("abu"), d.join("ext"));
        fs::write(&me, "").unwrap();
        let dirs = ["Default", "Profile 2", "Profile 3", "Profile 4", "Profile 5"];
        for dir in dirs {
            mkdir(&udd.join(dir));
        }
        let info: Value = dirs.iter().map(|d| (d.to_string(), json!({"name": format!("P-{d}"), "user_name": ""}))).collect::<serde_json::Map<_, _>>().into();
        fs::write(udd.join("Local State"), json!({"profile": {"info_cache": info}}).to_string()).unwrap();
        let both = |pinned: Value, store: Value| json!({"extensions": {"settings": {EXTENSION_ID: pinned, STORE_EXTENSION_ID: store}}}).to_string();
        let on = |path: &Path| json!({"path": path, "state": 1});
        let off = || json!({"path": &ext, "state": 1, "disable_reasons": [1]});
        mkdir(&ext);
        fs::write(ext.join("manifest.json"), "{}").unwrap();
        let store = || on(Path::new("1.0_0"));
        let elsewhere = d.join("elsewhere");
        mkdir(&elsewhere);
        fs::write(elsewhere.join("manifest.json"), "{}").unwrap();
        fs::write(udd.join("Default/Preferences"), both(on(&elsewhere), store())).unwrap(); // both on: a twin
        fs::write(udd.join("Profile 2/Preferences"), both(json!({}), store())).unwrap(); // the unpacked one was removed
        fs::write(udd.join("Profile 3/Preferences"), both(on(&ext), off())).unwrap(); // unpacked on, store's turned off
        fs::write(udd.join("Profile 4/Preferences"), both(off(), store())).unwrap(); // store's on, unpacked turned off
        fs::write(udd.join("Profile 5/Secure Preferences"), settings(on(&ext))).unwrap(); // only the unpacked one
        let default_dir = udd.join("Default");
        let b = inspect(brave(), Some("brave".into()), None, udd, &me, &ext, &[]);
        let twins: Vec<bool> = b.profiles.iter().map(|p| p.twin).collect();
        let order: Vec<&str> = b.profiles.iter().map(|p| p.profile.dir.as_str()).collect();
        let at = |dir: &str| twins[order.iter().position(|d| *d == dir).unwrap()];
        assert_eq!([at("Default"), at("Profile 2"), at("Profile 3"), at("Profile 4"), at("Profile 5")], [true, false, false, false, false]);
        assert_eq!(b.manual_step().map(|(i, s, r)| (b.profiles[i].profile.dir.clone(), s, r)), Some(("Default".into(), "remove_one_copy", TWIN_REMEDY)));
        let problem = b.problems(&ext).into_iter().find(|p| p.text.starts_with("Both copies")).expect("a problem about the twin");
        assert_eq!(problem.text, "Both copies of the extension are on in P-Default: only one can connect");
        assert_eq!(problem.level, Level::Action);
        assert!(problem.fix.contains("Turn off or remove the unpacked one") && problem.fix.contains("store copy updates itself"), "{}", problem.fix);
        // the unpacked copy is the one to go, so nothing tells them to load abu's folder instead
        assert!(!b.problems(&ext).iter().any(|p| p.text.contains("another folder")));
        // and it comes before anything else that could be done
        let mut registered = b.clone();
        registered.manifest = Manifest::Ok;
        let default = order.iter().position(|d| *d == "Default").unwrap();
        assert_eq!(registered.next(None), Next::RemoveCopy(default));
        // a folder that has been deleted can't be loaded, so there is no second copy to remove
        fs::remove_dir_all(&elsewhere).unwrap();
        assert!(!both_on(&default_dir, &ext));
        // with none of them a twin there is nothing to say
        let mut single = b.clone();
        single.profiles.retain(|p| !p.twin);
        assert!(!single.problems(&ext).iter().any(|p| p.text.starts_with("Both copies")));
        assert_eq!(single.manual_step(), None);
    }

    #[test]
    fn sandboxed_builds_are_unsupported() {
        let root = tmp("sandbox");
        let home = root.join("home/u");
        let (chromium, brave, chrome) = (identity::kind("chromium").unwrap(), brave(), identity::kind("chrome").unwrap());
        let why = |k, cmd: Option<&str>| unsupported_reason(k, cmd.map(|c| root.join(c)).as_deref(), &home, &root);
        assert_eq!(why(brave, Some("usr/bin/brave")), None);
        assert_eq!(why(brave, None), None);
        // By where the command lives.
        assert!(why(brave, Some("var/lib/flatpak/exports/bin/com.brave.Browser")).unwrap().starts_with("Flatpak build: sandboxed builds can't start a native host"));
        assert!(why(brave, Some("home/u/.local/share/flatpak/exports/bin/x")).unwrap().starts_with("Flatpak"));
        assert!(why(chromium, Some("snap/bin/chromium")).unwrap().starts_with("Snap build"));
        // A Snap wrapper in /usr/bin counts only while the snap is there.
        assert_eq!(why(chromium, Some("usr/bin/chromium-browser")), None);
        mkdir(&root.join("snap/chromium"));
        assert!(why(chromium, Some("usr/bin/chromium-browser")).unwrap().starts_with("Snap"));
        // With no command, an installed Flatpak app is the browser; a regular command wins.
        assert_eq!(why(chrome, None), None);
        mkdir(&home.join(".var/app/com.google.Chrome"));
        assert!(why(chrome, None).unwrap().starts_with("Flatpak"));
        assert_eq!(why(chrome, Some("usr/bin/google-chrome-stable")), None);
        mkdir(&root.join("var/lib/flatpak/app/com.brave.Browser"));
        assert!(why(brave, None).unwrap().starts_with("Flatpak"));
        assert_eq!(why(identity::kind("helium").unwrap(), None), None);
    }

    #[test]
    fn extension_dir_follows_xdg_data_home() {
        // The only test that sets XDG_DATA_HOME.
        // SAFETY: no other test in this crate reads or writes it.
        unsafe { std::env::set_var("XDG_DATA_HOME", "/tmp/xdg-data") };
        assert_eq!(extension_dir(), PathBuf::from("/tmp/xdg-data/abu/extension"));
        unsafe { std::env::remove_var("XDG_DATA_HOME") };
    }
}
