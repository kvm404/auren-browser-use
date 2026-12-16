//! Which browser and profile a host serves, and where browsers keep their files.
//!
//! The browser comes from the host's parent process (its executable path and `--user-data-dir`); the
//! profile from a nonce the extension writes to `chrome.storage.local`, found in exactly one profile folder
//! (docs/decisions/0001-identity-by-nonce.md).

use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

/// The unpacked extension's fixed ID (from the `key` in extension/manifest.json).
pub const EXTENSION_ID: &str = "donbilffiffmfmjlggnbhllhgelpdpim";
/// The ID the Chrome Web Store gave the listed extension. Its package has no `key`, so the store's own ID applies.
pub const STORE_EXTENSION_ID: &str = "bmmgmgfkcpleokihmkckkpmfkipageam";
/// The store listing, where a browser adds the extension and then keeps it up to date.
pub const STORE_URL: &str = "https://chromewebstore.google.com/detail/bmmgmgfkcpleokihmkckkpmfkipageam";
/// Both: an extension with either ID is ours.
pub const EXTENSION_IDS: [&str; 2] = [EXTENSION_ID, STORE_EXTENSION_ID];
/// The native messaging host name the extension connects to.
pub const HOST_NAME: &str = "dev.auren.abu";

/// A Chromium browser we know.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Kind {
    pub key: &'static str,
    pub name: &'static str,
    /// Substrings of the executable's real path that name this browser (checked in KINDS order).
    needles: &'static [&'static str],
    /// The user-data-dir under ~/.config on Linux.
    pub linux_dir: &'static str,
    /// The user-data-dir under ~/Library/Application Support on macOS.
    pub mac_dir: &'static str,
    /// Commands that start it, to tell whether it's installed.
    pub commands: &'static [&'static str],
}

/// Most specific first: Helium, Brave, Vivaldi and Edge ship executables named `chrome` or live next to them.
pub const KINDS: &[Kind] = &[
    Kind { key: "helium", name: "Helium", needles: &["helium"], linux_dir: "net.imput.helium",
           mac_dir: "net.imput.helium", commands: &["helium-browser", "helium"] },
    Kind { key: "brave", name: "Brave", needles: &["brave"], linux_dir: "BraveSoftware/Brave-Browser",
           mac_dir: "BraveSoftware/Brave-Browser", commands: &["brave", "brave-browser"] },
    Kind { key: "vivaldi", name: "Vivaldi", needles: &["vivaldi"], linux_dir: "vivaldi",
           mac_dir: "Vivaldi", commands: &["vivaldi-stable", "vivaldi"] },
    Kind { key: "edge", name: "Microsoft Edge", needles: &["msedge", "microsoft"], linux_dir: "microsoft-edge",
           mac_dir: "Microsoft Edge", commands: &["microsoft-edge-stable", "microsoft-edge"] },
    Kind { key: "chromium", name: "Chromium", needles: &["chromium"], linux_dir: "chromium",
           mac_dir: "Chromium", commands: &["chromium", "chromium-browser"] },
    Kind { key: "chrome", name: "Google Chrome", needles: &["google", "chrome"], linux_dir: "google-chrome",
           mac_dir: "Google/Chrome", commands: &["google-chrome-stable", "google-chrome"] },
];

pub fn kind(key: &str) -> Option<&'static Kind> {
    KINDS.iter().find(|k| k.key == key)
}

/// The browser an executable path belongs to.
pub fn kind_of_exe(exe: &Path) -> Option<&'static Kind> {
    let p = exe.to_string_lossy().to_lowercase();
    KINDS.iter().find(|k| k.needles.iter().any(|n| p.contains(n)))
}

pub fn home() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

fn config_home() -> PathBuf {
    match std::env::var_os("XDG_CONFIG_HOME") {
        Some(v) if Path::new(&v).is_absolute() => PathBuf::from(v),
        _ => home().join(".config"),
    }
}

/// The folder a browser keeps its profiles in when started without `--user-data-dir`.
pub fn default_user_data_dir(kind: &Kind) -> PathBuf {
    // Chrome-family browsers read CHROME_CONFIG_HOME in place of XDG_CONFIG_HOME (Linux).
    if let Some(v) = std::env::var_os("CHROME_CONFIG_HOME").filter(|v| Path::new(v).is_absolute()) {
        return PathBuf::from(v).join(kind.linux_dir);
    }
    if cfg!(target_os = "macos") {
        home().join("Library/Application Support").join(kind.mac_dir)
    } else {
        config_home().join(kind.linux_dir)
    }
}

/// The browser that started this process, and its user-data-dir.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Browser {
    pub kind: &'static Kind,
    pub user_data_dir: PathBuf,
    /// True when it runs on its default data folder (the user's own profiles).
    pub default_dir: bool,
    pub pid: u32,
}

/// Walks up from `pid`'s parent (at most a few levels, for launchers that don't exec) to the first process
/// whose executable is a browser we know.
#[cfg(target_os = "linux")]
pub fn browser_above(pid: u32) -> Result<Browser, String> {
    let mut cur = pid;
    for _ in 0..4 {
        cur = parent_of(cur).ok_or("couldn't read the parent process")?;
        if cur <= 1 {
            break;
        }
        let Ok(exe) = fs::read_link(format!("/proc/{cur}/exe")) else { continue };
        let Some(kind) = kind_of_exe(&exe) else { continue };
        let args = fs::read(format!("/proc/{cur}/cmdline")).unwrap_or_default();
        // A relative flag is relative to the browser's working folder, not ours.
        let cwd = fs::read_link(format!("/proc/{cur}/cwd")).unwrap_or_else(|_| PathBuf::from("/"));
        let given = user_data_dir_flag(&String::from_utf8_lossy(&args), &cwd)
            .or_else(|| std::env::var("CHROME_USER_DATA_DIR").ok().filter(|v| !v.is_empty())); // we have its env
        return Ok(browser_with(kind, given.as_deref(), cur));
    }
    Err("this host wasn't started by a Chromium browser abu knows".into())
}

#[cfg(not(target_os = "linux"))]
pub fn browser_above(_pid: u32) -> Result<Browser, String> {
    Err("finding the browser is only built for Linux so far".into())
}

/// The `--user-data-dir` value from a process's cmdline. Chrome rewrites its process title, so the cmdline
/// is often one space-joined string instead of NUL-separated arguments: then the value runs to the next
/// ` --` flag, shortened at spaces until it names an existing folder (a path may contain spaces).
pub fn user_data_dir_flag(cmdline: &str, cwd: &Path) -> Option<String> {
    const FLAG: &str = "--user-data-dir=";
    let abs = |v: &str| -> String {
        let p = match v.strip_prefix("~/") {
            Some(rest) => home().join(rest),
            None => cwd.join(v),
        };
        p.to_string_lossy().into_owned()
    };
    let is_dir = |v: &str| Path::new(&abs(v)).is_dir();
    if let Some(v) = cmdline.split('\0').find_map(|a| a.strip_prefix(FLAG)) {
        if !v.contains(' ') || is_dir(v) {
            return Some(abs(v));
        }
    }
    let start = cmdline.find(FLAG)? + FLAG.len();
    let rest = &cmdline[start..];
    let mut v = rest.split('\0').next().unwrap_or(rest);
    if let Some(i) = v.find(" --") {
        v = &v[..i];
    }
    loop {
        if is_dir(v) || !v.contains(' ') {
            return Some(abs(v));
        }
        v = &v[..v.rfind(' ').unwrap()];
    }
}

/// The browser, given its `--user-data-dir` flag (if any): relative paths and `~` are resolved like Chrome does.
pub fn browser_with(kind: &'static Kind, given: Option<&str>, pid: u32) -> Browser {
    let default = default_user_data_dir(kind);
    let udd = match given {
        Some(g) if !g.is_empty() => {
            let p = if let Some(rest) = g.strip_prefix("~/") { home().join(rest) } else { PathBuf::from(g) };
            fs::canonicalize(&p).unwrap_or(p)
        }
        _ => fs::canonicalize(&default).unwrap_or_else(|_| default.clone()),
    };
    let default_dir = fs::canonicalize(&default).unwrap_or(default) == udd;
    Browser { kind, user_data_dir: udd, default_dir, pid }
}

#[cfg(target_os = "linux")]
fn parent_of(pid: u32) -> Option<u32> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(')')?.1.split_whitespace().nth(1)?.parse().ok()
}

/// The one profile folder whose extension storage (under either extension ID) holds `nonce`.
pub fn profile_holding(user_data_dir: &Path, nonce: &str) -> Result<String, String> {
    let needle = nonce.as_bytes();
    let mut found = Vec::new();
    for entry in fs::read_dir(user_data_dir).map_err(|e| format!("can't read {}: {e}", user_data_dir.display()))? {
        let Ok(entry) = entry else { continue };
        let holds = EXTENSION_IDS.iter().any(|id| {
            let Ok(files) = fs::read_dir(entry.path().join("Local Extension Settings").join(id)) else { return false };
            files.flatten().any(|f| {
                f.file_type().is_ok_and(|t| t.is_file())
                    && fs::read(f.path()).is_ok_and(|b| b.windows(needle.len()).any(|w| w == needle))
            })
        });
        if holds {
            found.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    match found.len() {
        1 => Ok(found.remove(0)),
        0 => Err(format!("no profile folder in {} holds the extension's probe", user_data_dir.display())),
        _ => Err(format!("several profile folders hold the probe: {}", found.join(", "))),
    }
}

/// A profile as `Local State` describes it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Profile {
    pub dir: String,
    pub name: String,
    pub email: String,
}

/// Every profile in a user-data-dir, from `Local State` (folders that exist only).
pub fn profiles(user_data_dir: &Path) -> Vec<Profile> {
    let cache = fs::read_to_string(user_data_dir.join("Local State"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.pointer("/profile/info_cache").cloned());
    let mut out: Vec<Profile> = match cache {
        Some(serde_json::Value::Object(m)) => m
            .iter()
            .filter(|(dir, _)| user_data_dir.join(dir).is_dir())
            .map(|(dir, info)| Profile {
                dir: dir.clone(),
                name: info.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(dir).to_owned(),
                email: info.get("user_name").and_then(|v| v.as_str()).unwrap_or("").to_owned(),
            })
            .collect(),
        _ => Vec::new(),
    };
    if out.is_empty() && user_data_dir.join("Default").is_dir() {
        out.push(Profile { dir: "Default".into(), name: "Default".into(), email: String::new() });
    }
    out.sort_by(|a, b| a.dir.cmp(&b.dir));
    out
}

/// What a host is: the browser and profile behind its socket.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Identity {
    pub key: String,
    pub browser: String,
    pub browser_name: String,
    pub user_data_dir: String,
    pub default_data_dir: bool,
    pub profile_dir: String,
    pub profile_name: String,
    pub email: String,
}

impl Identity {
    pub fn new(b: &Browser, profile_dir: &str, extension_email: &str) -> Identity {
        let p = profiles(&b.user_data_dir).into_iter().find(|p| p.dir == profile_dir);
        let (name, email) = p.map(|p| (p.name, p.email)).unwrap_or_else(|| (profile_dir.to_owned(), String::new()));
        Identity {
            key: key(b, profile_dir),
            browser: b.kind.key.into(),
            browser_name: b.kind.name.into(),
            user_data_dir: b.user_data_dir.to_string_lossy().into_owned(),
            default_data_dir: b.default_dir,
            profile_dir: profile_dir.into(),
            profile_name: name,
            email: if extension_email.is_empty() { email } else { extension_email.into() },
        }
    }
}

/// The socket name: `brave.profile-2`, or `chromium@<16 hex>.default` for a non-default data folder.
pub fn key(b: &Browser, profile_dir: &str) -> String {
    let browser = if b.default_dir {
        b.kind.key.to_owned()
    } else {
        format!("{}@{:016x}", b.kind.key, fnv1a(b.user_data_dir.to_string_lossy().as_bytes()))
    };
    format!("{browser}.{}", slug(profile_dir))
}

fn slug(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let t = out.trim_matches('-');
    if t.is_empty() { "profile".into() } else { t.into() }
}

fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf29ce484222325u64, |h, b| (h ^ *b as u64).wrapping_mul(0x100000001b3))
}

/// Where hosts put their sockets: `$XDG_RUNTIME_DIR/abu`, or `$TMPDIR/abu-<uid>` where there's none (macOS).
pub fn socket_dir() -> PathBuf {
    match std::env::var_os("XDG_RUNTIME_DIR") {
        Some(v) if Path::new(&v).is_absolute() => PathBuf::from(v).join("abu"),
        _ => {
            let tmp = std::env::var_os("TMPDIR").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/tmp"));
            tmp.join(format!("abu-{}", unsafe { libc::getuid() }))
        }
    }
}

/// True if `dir` is a real folder (not a symlink) of this user's with no group or other permission bits.
/// The one rule for the socket folder, for the host that creates it and for the clients that trust it.
pub fn private_dir(dir: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    fs::symlink_metadata(dir)
        .is_ok_and(|m| m.file_type().is_dir() && m.uid() == unsafe { libc::getuid() } && m.mode() & 0o077 == 0)
}

/// The standard secure-path check, from `/` down to `path` as written: every folder is ours or root's and
/// not writable by group or others (unless sticky and root's, like /tmp); the last part, a file, is a
/// regular file of ours not writable by group or others (a folder, if `final_is_dir`, is checked as one on
/// the way). A symlinked folder on the way counts only if the link is ours or root's (its folder already
/// passed, so nobody else can repoint it) and where it leads passes too. The file itself may not be a link.
/// After this only our own uid (or root) can swap something in the path.
pub fn secure_path(path: &Path, final_is_dir: bool) -> Result<(), String> {
    use std::os::unix::fs::MetadataExt;
    let me = unsafe { libc::getuid() };
    let mut cur = PathBuf::new();
    let parts: Vec<_> = path.components().collect();
    for (i, part) in parts.iter().enumerate() {
        cur.push(part);
        let m = fs::symlink_metadata(&cur).map_err(|e| format!("{}: {e}", cur.display()))?;
        let bad = |why: &str| Err(format!("{} {why}", cur.display()));
        let folder = i + 1 < parts.len() || final_is_dir;
        if m.file_type().is_symlink() {
            if !folder {
                return bad("is a symlink");
            }
            if m.uid() != 0 && m.uid() != me {
                return bad("is a symlink owned by another user");
            }
            cur = fs::canonicalize(&cur).map_err(|e| format!("{}: {e}", cur.display()))?;
            secure_path(&cur, true)?;
            continue;
        }
        if folder {
            if !m.is_dir() {
                return bad("isn't a folder");
            }
            if m.uid() != 0 && m.uid() != me {
                return bad("belongs to another user");
            }
            if m.mode() & 0o022 != 0 && !(m.mode() & 0o1000 != 0 && m.uid() == 0) {
                return bad("can be written by others");
            }
        } else {
            if !m.is_file() {
                return bad("isn't a regular file");
            }
            if m.uid() != me {
                return bad("belongs to another user");
            }
            if m.mode() & 0o022 != 0 {
                return bad("can be written by others");
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("abu-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn kinds_by_install_path() {
        let k = |p: &str| kind_of_exe(Path::new(p)).map(|k| k.key);
        assert_eq!(k("/opt/helium-browser-bin/chrome"), Some("helium"));
        assert_eq!(k("/opt/brave-bin/brave"), Some("brave"));
        assert_eq!(k("/opt/brave.com/brave/brave"), Some("brave"));
        assert_eq!(k("/usr/lib/chromium/chromium"), Some("chromium"));
        assert_eq!(k("/opt/google/chrome/chrome"), Some("chrome"));
        assert_eq!(k("/opt/microsoft/msedge/msedge"), Some("edge"));
        assert_eq!(k("/opt/vivaldi/vivaldi-bin"), Some("vivaldi"));
        assert_eq!(k("/usr/bin/firefox"), None);
    }

    #[test]
    fn finds_exactly_one_profile() {
        let udd = tmp("probe");
        for (dir, content) in [("Default", "nothing"), ("Profile 2", "xx abuProbe\"7f3e9a\" yy")] {
            let store = udd.join(dir).join("Local Extension Settings").join(EXTENSION_ID);
            fs::create_dir_all(&store).unwrap();
            fs::write(store.join("000003.log"), content).unwrap();
        }
        assert_eq!(profile_holding(&udd, "7f3e9a").unwrap(), "Profile 2");
        assert!(profile_holding(&udd, "nope").is_err());
        let store = udd.join("Default/Local Extension Settings").join(EXTENSION_ID);
        fs::write(store.join("000004.log"), "7f3e9a").unwrap();
        assert!(profile_holding(&udd, "7f3e9a").unwrap_err().contains("several"));
    }

    #[test]
    fn finds_the_profile_of_a_store_install_too() {
        let udd = tmp("probe-store");
        for (dir, id, content) in [("Default", EXTENSION_ID, "nothing"), ("Profile 2", STORE_EXTENSION_ID, "xx abuProbe\"41c0de\" yy")] {
            let store = udd.join(dir).join("Local Extension Settings").join(id);
            fs::create_dir_all(&store).unwrap();
            fs::write(store.join("000003.log"), content).unwrap();
        }
        assert_eq!(profile_holding(&udd, "41c0de").unwrap(), "Profile 2");
        // one profile with both installed is still one profile, not "several"
        let both = udd.join("Profile 2/Local Extension Settings").join(EXTENSION_ID);
        fs::create_dir_all(&both).unwrap();
        fs::write(both.join("000003.log"), "41c0de").unwrap();
        assert_eq!(profile_holding(&udd, "41c0de").unwrap(), "Profile 2");
        // another profile holding it is
        let other = udd.join("Default/Local Extension Settings").join(STORE_EXTENSION_ID);
        fs::create_dir_all(&other).unwrap();
        fs::write(other.join("000003.log"), "41c0de").unwrap();
        assert!(profile_holding(&udd, "41c0de").unwrap_err().contains("several"));
    }

    #[test]
    fn profiles_and_identity() {
        let udd = tmp("profiles");
        fs::create_dir_all(udd.join("Default")).unwrap();
        fs::create_dir_all(udd.join("Profile 2")).unwrap();
        fs::write(udd.join("Local State"), r#"{"profile":{"info_cache":{
            "Default":{"name":"Personal","user_name":"me@example.com"},
            "Profile 2":{"name":"Work","user_name":""},
            "Profile 9":{"name":"Gone"}}}}"#).unwrap();
        let ps = profiles(&udd);
        assert_eq!(ps.len(), 2);
        assert_eq!(ps[0], Profile { dir: "Default".into(), name: "Personal".into(), email: "me@example.com".into() });
        let b = browser_with(kind("chromium").unwrap(), Some(udd.to_str().unwrap()), 1);
        assert!(!b.default_dir);
        let id = Identity::new(&b, "Profile 2", "work@example.com");
        assert_eq!(id.profile_name, "Work");
        assert_eq!(id.email, "work@example.com");
        assert!(id.key.starts_with("chromium@") && id.key.ends_with(".profile-2"), "{}", id.key);
    }

    #[test]
    fn user_data_dir_from_cmdlines() {
        let spaced = tmp("my profiles");
        let sp = spaced.to_str().unwrap();
        let f = |c: &str| user_data_dir_flag(c, Path::new("/"));
        assert_eq!(f("/usr/lib/chromium/chromium\0--user-data-dir=/a/b\0--x\0"), Some("/a/b".into()));
        assert_eq!(f("/usr/lib/chromium/chromium --headless=new --user-data-dir=/a/b --no-first-run about:blank\0"),
                   Some("/a/b".into()));
        assert_eq!(f(&format!("chromium --user-data-dir={sp} about:blank\0")), Some(sp.into()));
        assert_eq!(f(&format!("chromium\0--user-data-dir={sp}\0")), Some(sp.into()));
        assert_eq!(f("chromium --profile-directory=Default\0"), None);
        assert_eq!(user_data_dir_flag("chromium\0--user-data-dir=rel/udd\0", Path::new("/work")), Some("/work/rel/udd".into()));
    }

    #[test]
    fn default_dir_key() {
        let k = kind("brave").unwrap();
        let b = Browser { kind: k, user_data_dir: default_user_data_dir(k), default_dir: true, pid: 1 };
        assert_eq!(key(&b, "Profile 2"), "brave.profile-2");
        assert_eq!(key(&b, "Default"), "brave.default");
    }

    #[test]
    fn private_dirs_and_secure_paths() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let set = |p: &Path, m| fs::set_permissions(p, fs::Permissions::from_mode(m)).unwrap();
        let t = tmp("secure");
        let (open, shut, file) = (t.join("open"), t.join("shut"), t.join("shut/f.txt"));
        fs::create_dir_all(&open).unwrap();
        fs::create_dir_all(&shut).unwrap();
        fs::write(&file, "x").unwrap();
        set(&t, 0o700);
        set(&open, 0o777);
        set(&shut, 0o700);
        set(&file, 0o600);
        assert!(private_dir(&shut) && !private_dir(&open) && !private_dir(&file));
        symlink(&shut, t.join("link")).unwrap();
        assert!(!private_dir(&t.join("link")));
        assert_eq!(secure_path(&file, false), Ok(()));
        assert!(secure_path(&shut, true).is_ok());
        assert!(secure_path(&shut, false).unwrap_err().contains("regular file"));
        assert_eq!(secure_path(&t.join("link/f.txt"), false), Ok(()));             // our link to a safe folder
        assert!(secure_path(&t.join("link"), false).unwrap_err().contains("symlink")); // the file itself can't be a link
        symlink(&open, t.join("to_open")).unwrap();
        fs::write(open.join("h.txt"), "x").unwrap();
        assert!(secure_path(&t.join("to_open/h.txt"), false).unwrap_err().contains("open can be written by others"));
        assert!(secure_path(&open.join("../link/f.txt"), false).is_err());           // `..` through an unsafe folder
        let loose = open.join("g.txt");
        fs::write(&loose, "x").unwrap();
        assert!(secure_path(&loose, false).unwrap_err().contains("open can be written by others"));
        set(&file, 0o666);
        assert!(secure_path(&file, false).unwrap_err().contains("f.txt can be written by others"));
        assert!(secure_path(&t.join("missing"), false).is_err());
    }
}
