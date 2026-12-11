//! `$XDG_CONFIG_HOME/abu/config.toml`: site lists, upload folders, idle detach time, the agent cursor.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default, deny_unknown_fields)]
pub struct Config {
    /// Hosts that may be acted on (empty: all but the blocked ones). `example.com` covers its subdomains.
    pub allow: Vec<String>,
    /// Hosts that may never be acted on. Wins over `allow`.
    pub block: Vec<String>,
    /// Folders files may be uploaded from (default: ~/Downloads). Empty: uploads are off. "/": any file.
    pub upload_dirs: Vec<String>,
    /// Seconds without page work before the debugger is detached.
    pub idle_detach: u32,
    /// Let MCP agents click, hover, scroll and drop at page coordinates (canvases, maps). On by default
    /// (docs/decisions/0011); false: refs only. Points are still checked against the site lists.
    pub mcp_coordinates: bool,
    /// Show the agent's cursor in pages it acts on (an arrow, a ring on each press, the session's name).
    pub cursor: bool,
}

impl Default for Config {
    fn default() -> Self {
        Config { allow: vec![], block: vec![], upload_dirs: vec![DOWNLOADS.into()], idle_detach: 30, mcp_coordinates: true, cursor: true }
    }
}

pub fn path() -> PathBuf {
    let base = match std::env::var_os("XDG_CONFIG_HOME") {
        Some(v) if std::path::Path::new(&v).is_absolute() => PathBuf::from(v),
        _ => crate::identity::home().join(".config"),
    };
    base.join("abu").join("config.toml")
}

pub const DOWNLOADS: &str = "~/Downloads";
pub const ANYWHERE: &str = "/";

/// What `upload_dirs` amounts to, as setup offers it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Uploads {
    Off,
    Downloads,
    Anywhere,
    /// Folders the user listed in config.toml.
    Custom,
}

impl Uploads {
    pub const CHOICES: [Uploads; 3] = [Uploads::Off, Uploads::Downloads, Uploads::Anywhere];

    /// From `upload_dirs` as written (before `~` is expanded).
    pub fn of(written: &[String]) -> Uploads {
        match written {
            [] => Uploads::Off,
            [d] if d == DOWNLOADS => Uploads::Downloads,
            [d] if d == ANYWHERE => Uploads::Anywhere,
            _ => Uploads::Custom,
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Uploads::Off => "off",
            Uploads::Downloads => "downloads",
            Uploads::Anywhere => "full",
            Uploads::Custom => "custom",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Uploads::Off => "Off",
            Uploads::Downloads => "Downloads folder",
            Uploads::Anywhere => "Full access",
            Uploads::Custom => "Your folders",
        }
    }

    pub fn parse(s: &str) -> Option<Uploads> {
        Uploads::CHOICES.into_iter().find(|u| u.key() == s)
    }

    fn dirs(self) -> Vec<String> {
        match self {
            Uploads::Off | Uploads::Custom => vec![],
            Uploads::Downloads => vec![DOWNLOADS.into()],
            Uploads::Anywhere => vec![ANYWHERE.into()],
        }
    }
}

fn read() -> Result<Option<String>, String> {
    let p = path();
    match std::fs::read_to_string(&p) {
        Ok(t) => Ok(Some(t)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("can't read {}: {e}", p.display())),
    }
}

/// The config as written: `~` not expanded, nothing checked beyond parsing.
pub fn written() -> Result<Config, String> {
    match read()? {
        None => Ok(Config::default()),
        Some(text) => toml::from_str(&text).map_err(|e| format!("{}: {e}", path().display())),
    }
}

/// Sets `upload_dirs` in config.toml to `u`, keeping everything else in the file as it is (comments too).
pub fn set_uploads(u: Uploads) -> Result<(), String> {
    let p = path();
    let text = read()?.unwrap_or_default();
    let line = format!("upload_dirs = {}", toml::Value::Array(u.dirs().into_iter().map(toml::Value::String).collect()));
    let lines: Vec<&str> = text.lines().collect();
    let key = |l: &str| l.trim_start().strip_prefix("upload_dirs").is_some_and(|r| r.trim_start().starts_with('='));
    let out = match lines.iter().position(|l| key(l)) {
        Some(start) => {
            // The value may span lines: up to the line that closes the array.
            let end = (start..lines.len()).find(|&i| lines[i].contains(']')).unwrap_or(start);
            [&lines[..start], &[line.as_str()], &lines[end + 1..]].concat().join("\n") + "\n"
        }
        None if text.is_empty() => line + "\n",
        None => format!("{}{}{line}\n", text, if text.ends_with('\n') { "" } else { "\n" }),
    };
    toml::from_str::<Config>(&out).map_err(|e| format!("not changing {}: {e}", p.display()))?;
    let dir = p.parent().ok_or("config.toml has no folder")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("can't make {}: {e}", dir.display()))?;
    let tmp = p.with_extension("toml.tmp");
    std::fs::write(&tmp, out).and_then(|()| std::fs::rename(&tmp, &p)).map_err(|e| format!("can't write {}: {e}", p.display()))
}

/// The config, or the defaults when there's no file. A file that doesn't parse is an error: a typo in a
/// block list must not silently allow everything.
pub fn load() -> Result<Config, String> {
    let p = path();
    let mut c = written()?;
    for list in [&mut c.allow, &mut c.block] {
        for h in list.iter_mut() {
            *h = h.trim().trim_start_matches("*.").trim_end_matches('.').to_lowercase();
            // A bad pattern must not quietly widen what's allowed (an empty allow list allows everything).
            if h.is_empty() || h.contains(|ch: char| ch.is_whitespace() || "/:@\\?#%*".contains(ch)) {
                return Err(format!("{}: {h:?} isn't a host name (site lists take hosts like example.com)", p.display()));
            }
        }
    }
    c.upload_dirs = c
        .upload_dirs
        .iter()
        .map(|d| match d.strip_prefix("~/") {
            Some(rest) => crate::identity::home().join(rest),
            None => PathBuf::from(d),
        })
        .filter(|d| d.is_absolute())
        .map(|d| std::fs::canonicalize(&d).unwrap_or(d).to_string_lossy().into_owned())
        .collect();
    Ok(c)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bad_config_is_an_error() {
        assert!(toml::from_str::<Config>("blok = [\"x\"]").is_err());
        let c: Config = toml::from_str("block = [\"a.com\"]").unwrap();
        assert_eq!(c.idle_detach, 30);
        assert!(c.mcp_coordinates, "coordinates are on unless turned off");
        assert!(!toml::from_str::<Config>("mcp_coordinates = false").unwrap().mcp_coordinates);
    }

    #[test]
    fn cursor_is_on_unless_turned_off() {
        assert!(toml::from_str::<Config>("").unwrap().cursor);
        assert!(!toml::from_str::<Config>("cursor = false").unwrap().cursor);
        assert!(toml::from_str::<Config>("cursor = \"no\"").is_err());
    }

    #[test]
    fn bad_patterns_are_errors() {
        let dir = std::env::temp_dir().join(format!("abu-cfg-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("abu")).unwrap();
        // SAFETY: tests in this module don't read the environment concurrently with this one.
        unsafe { std::env::set_var("XDG_CONFIG_HOME", &dir) };
        for bad in ["allow = [\"\"]", "block = [\"https://bank.com\"]", "block = [\"bank.com/x\"]"] {
            std::fs::write(dir.join("abu/config.toml"), bad).unwrap();
            assert!(load().is_err(), "{bad}");
        }
        std::fs::write(dir.join("abu/config.toml"), "block = [\"*.Bank.com.\"]").unwrap();
        assert_eq!(load().unwrap().block, vec!["bank.com"]);
        // Uploads: Downloads unless set; setting them keeps the rest of the file.
        assert_eq!(Uploads::of(&written().unwrap().upload_dirs), Uploads::Downloads);
        std::fs::write(dir.join("abu/config.toml"), "# mine\nblock = [\"bank.com\"]\nupload_dirs = [\n  \"/a\",\n  \"/b\",\n]\nidle_detach = 9\n").unwrap();
        assert_eq!(Uploads::of(&written().unwrap().upload_dirs), Uploads::Custom);
        for u in [Uploads::Anywhere, Uploads::Off, Uploads::Downloads] {
            set_uploads(u).unwrap();
            assert_eq!(Uploads::of(&written().unwrap().upload_dirs), u);
        }
        let text = std::fs::read_to_string(dir.join("abu/config.toml")).unwrap();
        assert_eq!(text, "# mine\nblock = [\"bank.com\"]\nupload_dirs = [\"~/Downloads\"]\nidle_detach = 9\n");
        std::fs::remove_file(dir.join("abu/config.toml")).unwrap();
        set_uploads(Uploads::Off).unwrap();
        assert!(load().unwrap().upload_dirs.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
