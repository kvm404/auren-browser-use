//! The one-shot command line: each command is one request to the host.

use crate::client::{CallError, Conn, Target, connections};
use crate::setup;
use base64::Engine;
use clap::{Args, Subcommand, ValueEnum};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::time::Duration;

#[derive(Args, Clone)]
pub struct Opts {
    /// Browser to use (brave, chrome, ...)
    #[arg(short, long, global = true)]
    pub browser: Option<String>,
    /// Profile: folder, name or email
    #[arg(short, long, global = true)]
    pub profile: Option<String>,
    /// Exact connection key (see `abu ls`)
    #[arg(long, global = true)]
    pub key: Option<String>,
    /// Session that holds tabs (default: cli; `mcp` gets one of its own per agent, like claude-code-3f9a1c07)
    #[arg(short, long, global = true)]
    pub session: Option<String>,
    /// Print raw JSON results
    #[arg(long, global = true)]
    pub json: bool,
}

impl Opts {
    pub fn target(&self) -> Target {
        Target { key: self.key.clone(), browser: self.browser.clone(), profile: self.profile.clone() }
    }
}

#[derive(Clone, ValueEnum)]
pub enum Answer {
    Accept,
    Dismiss,
}

#[derive(Clone, ValueEnum)]
pub enum Button {
    Left,
    Right,
    Middle,
}

#[derive(Clone, ValueEnum)]
pub enum Dir {
    Down,
    Up,
    Left,
    Right,
}

#[derive(Subcommand)]
pub enum Cmd {
    /// List connected browser profiles.
    Ls,
    /// Connection and session status.
    Status,
    /// List every tab.
    Tabs,
    /// Open a URL, or reuse a tab already showing it.
    Open { url: String, /// Open it in the foreground
        #[arg(long)] active: bool,
        /// Tab group title (default: the session's name)
        #[arg(long, conflicts_with = "no_group")] group: Option<String>,
        /// Leave the tab ungrouped
        #[arg(long)] no_group: bool,
        /// Always open a new tab
        #[arg(long)] new_tab: bool,
        /// Open in a new focused window unless reusing a tab
        #[arg(long)] new_window: bool },
    /// Take the user's tab into this session.
    Claim { tab: u64, /// Tab group title (default: the session's name)
        #[arg(long, conflicts_with = "no_group")] group: Option<String>,
        /// Leave the tab where it is (don't move it into a group)
        #[arg(long)] no_group: bool },
    /// Drop a tab from this session.
    Release { tab: u64 },
    /// Close a tab this session opened.
    Close { tab: u64 },
    /// Select a tab in its window.
    Activate { tab: u64 },
    /// Go to a URL, or back, forward, reload.
    Nav { tab: u64, target: String },
    /// Print the page's accessibility snapshot.
    Snapshot {
        tab: u64,
        /// Only interactive elements
        #[arg(short, long)]
        interactive: bool,
        #[arg(long)]
        max_chars: Option<u64>,
        /// Only lines holding this text, with the row or list item around each
        #[arg(long)]
        find: Option<String>,
        /// Only this element and what's inside it
        #[arg(long)]
        r#ref: Option<String>,
    },
    /// Wait until some text shows on the page (exit 1 if it doesn't in time), or without text just wait.
    Wait {
        tab: u64,
        text: Option<String>,
        /// Wait for the text to go away instead
        #[arg(long)]
        gone: bool,
        /// How long to wait, at most 60 seconds
        #[arg(long, default_value_t = 10.0)]
        seconds: f64,
    },
    /// Describe one element.
    Inspect { tab: u64, r#ref: String },
    /// Click an element, or a viewport point with --x and --y.
    Click {
        tab: u64,
        #[arg(required_unless_present = "x")]
        r#ref: Option<String>,
        /// Viewport x in CSS pixels, instead of a ref
        #[arg(long, requires = "y", conflicts_with = "ref", allow_negative_numbers = true)]
        x: Option<f64>,
        /// Viewport y in CSS pixels
        #[arg(long, requires = "x", allow_negative_numbers = true)]
        y: Option<f64>,
        #[arg(long, value_enum, default_value = "left")]
        button: Button,
        /// Clicks in a row (2: double-click)
        #[arg(long, default_value_t = 1)]
        count: u8,
        /// Click the ref by script even if something covers it
        #[arg(long, conflicts_with = "x")]
        force: bool,
        /// Wait for a download the click starts
        #[arg(long)]
        download: bool,
    },
    /// Type into a field.
    Type {
        tab: u64,
        r#ref: String,
        text: String,
        /// Keep what the field holds
        #[arg(long)]
        append: bool,
        /// Press Enter afterwards
        #[arg(long)]
        submit: bool,
    },
    /// Press a key combination, e.g. Enter or Control+A.
    Press { tab: u64, keys: String, #[arg(long)] r#ref: Option<String> },
    /// Scroll the page or an element.
    Scroll { tab: u64, #[arg(value_enum, default_value = "down")] direction: Dir, #[arg(long)] r#ref: Option<String> },
    /// Choose options of a select element.
    Select { tab: u64, r#ref: String, #[arg(required = true)] values: Vec<String> },
    /// Hover over an element.
    Hover { tab: u64, r#ref: String },
    /// Drag an element onto another.
    Drag { tab: u64, r#ref: String, to: String },
    /// Set files on a file input.
    Upload { tab: u64, r#ref: String, #[arg(required = true)] paths: Vec<PathBuf> },
    /// Answer a JavaScript dialog.
    Dialog { tab: u64, dialog: String, #[arg(value_enum)] answer: Answer, #[arg(long)] text: Option<String> },
    /// Save a PNG of the tab.
    Screenshot {
        tab: u64,
        #[arg(short, long)]
        output: Option<PathBuf>,
        /// Draw the snapshot's refs on the image
        #[arg(long)]
        labels: bool,
    },
    /// List downloads.
    Downloads,
    /// Stream events as JSON lines until Ctrl-C.
    Events,
    /// End the turn: detach the debugger from this session's tabs.
    EndTurn,
    /// Send a raw request (trusted escape hatch).
    Call { method: String, params: Option<String> },
}

pub fn run(cmd: Cmd, o: &Opts) -> Result<(), CallError> {
    if matches!(cmd, Cmd::Ls) {
        return ls(o.json);
    }
    let mut conn = connect(&o.target(), o.session.as_deref().unwrap_or("cli"), "abu-cli")?;
    if matches!(cmd, Cmd::Events) {
        loop {
            if let Some(e) = conn.next_event(Duration::from_secs(3600))? {
                println!("{e}");
            }
        }
    }
    let shot = match &cmd {
        Cmd::Screenshot { tab, output, .. } => Some(output.clone().unwrap_or_else(|| format!("abu-{tab}.png").into())),
        _ => None,
    };
    let (method, params) = request(&cmd)?;
    let result = conn.call(method, params)?;
    if o.json {
        println!("{result}");
    } else if let Some(path) = shot {
        println!("{}", save_png(&result, path)?.display());
    } else {
        println!("{}", render(method, &result));
    }
    // Printed either way; the exit status is for `abu wait ... && abu click ...`.
    if let Cmd::Wait { gone, .. } = cmd
        && result["met"] != true
    {
        let what = if gone { "wasn't confirmed gone" } else { "didn't show" };
        return Err(CallError::new("timeout", format!("the text {what} in time")));
    }
    Ok(())
}

pub fn connect(t: &Target, session: &str, client: &str) -> Result<Conn, CallError> {
    let hosts = connections();
    Conn::connect(t.find(&hosts)?, session, client)
}

fn request(cmd: &Cmd) -> Result<(&'static str, Value), CallError> {
    Ok(match cmd {
        Cmd::Ls | Cmd::Events => unreachable!(),
        Cmd::Status => ("status", json!({})),
        Cmd::Tabs => ("tabs.list", json!({})),
        Cmd::Open { url, active, group, no_group, new_tab, new_window } => ("tabs.open", json!({"url": url, "active": active, "group": if *no_group { json!(false) } else { json!(group) }, "new_tab": new_tab, "new_window": new_window, "claim": true})),
        Cmd::Claim { tab, group, no_group } => ("tabs.claim", json!({"tab": tab, "group": if *no_group { json!(false) } else { json!(group) }})),
        Cmd::Release { tab } => ("tabs.release", json!({"tab": tab})),
        Cmd::Close { tab } => ("tabs.close", json!({"tab": tab})),
        Cmd::Activate { tab } => ("tabs.activate", json!({"tab": tab})),
        Cmd::Nav { tab, target } if ["back", "forward", "reload"].contains(&target.as_str()) => {
            ("page.navigate", json!({"tab": tab, "action": target}))
        }
        Cmd::Nav { tab, target } => ("page.navigate", json!({"tab": tab, "url": target})),
        Cmd::Snapshot { tab, interactive, max_chars, find, r#ref } => {
            let mut p = json!({"tab": tab, "interactive": interactive});
            if let Some(n) = max_chars {
                p["max_chars"] = json!(n);
            }
            if let Some(f) = find {
                p["find"] = json!(f);
            }
            if let Some(r) = r#ref {
                p["ref"] = json!(r);
            }
            ("page.snapshot", p)
        }
        Cmd::Wait { tab, text, gone, seconds } => ("page.wait", json!({"tab": tab, "text": text, "gone": gone, "seconds": seconds})),
        Cmd::Inspect { tab, r#ref } => ("page.inspect", json!({"tab": tab, "ref": r#ref})),
        Cmd::Click { tab, r#ref, x, y, button, count, force, download } => {
            let mut p = match (r#ref, x, y) {
                (Some(r), ..) => json!({"tab": tab, "ref": r}),
                (None, Some(x), Some(y)) => json!({"tab": tab, "x": x, "y": y}),
                _ => unreachable!("clap requires a ref or both of --x and --y"),
            };
            let button = match button {
                Button::Left => "left",
                Button::Right => "right",
                Button::Middle => "middle",
            };
            if button != "left" {
                p["button"] = json!(button);
            }
            if *count != 1 {
                p["count"] = json!(count);
            }
            if *force {
                p["force"] = json!(true);
            }
            if *download {
                p["expect_download"] = json!(true);
            }
            ("input.click", p)
        }
        Cmd::Type { tab, r#ref, text, append, submit } => {
            ("input.type", json!({"tab": tab, "ref": r#ref, "text": text, "replace": !append, "submit": submit}))
        }
        Cmd::Press { tab, keys, r#ref } => {
            let mut p = json!({"tab": tab, "keys": keys});
            if let Some(r) = r#ref {
                p["ref"] = json!(r);
            }
            ("input.press", p)
        }
        Cmd::Scroll { tab, direction, r#ref } => {
            let d = match direction {
                Dir::Down => "down",
                Dir::Up => "up",
                Dir::Left => "left",
                Dir::Right => "right",
            };
            let mut p = json!({"tab": tab, "direction": d});
            if let Some(r) = r#ref {
                p["ref"] = json!(r);
            }
            ("input.scroll", p)
        }
        Cmd::Select { tab, r#ref, values } => ("input.select", json!({"tab": tab, "ref": r#ref, "values": values})),
        Cmd::Hover { tab, r#ref } => ("input.hover", json!({"tab": tab, "ref": r#ref})),
        Cmd::Drag { tab, r#ref, to } => ("input.drag", json!({"tab": tab, "ref": r#ref, "to": to})),
        Cmd::Upload { tab, r#ref, paths } => {
            let abs = paths
                .iter()
                .map(|p| std::path::absolute(p).map(|p| p.to_string_lossy().into_owned()))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| CallError::new("bad_request", e.to_string()))?;
            ("files.set", json!({"tab": tab, "ref": r#ref, "paths": abs}))
        }
        Cmd::Dialog { tab, dialog, answer, text } => {
            let mut p = json!({"tab": tab, "dialog": dialog, "accept": matches!(answer, Answer::Accept)});
            if let Some(t) = text {
                p["text"] = json!(t);
            }
            ("dialog.answer", p)
        }
        Cmd::Screenshot { tab, labels, .. } => ("page.screenshot", json!({"tab": tab, "labels": labels})),
        Cmd::Downloads => ("downloads.list", json!({})),
        Cmd::EndTurn => ("turn.end", json!({})),
        // Leaked: the process runs one request, and the other methods are 'static.
        Cmd::Call { method, params } => {
            let p = match params {
                Some(s) => serde_json::from_str(s).map_err(|e| CallError::new("bad_request", format!("params aren't JSON: {e}")))?,
                None => json!({}),
            };
            (Box::leak(method.clone().into_boxed_str()), p)
        }
    })
}

fn save_png(result: &Value, path: PathBuf) -> Result<PathBuf, CallError> {
    let data = result["data"].as_str().unwrap_or("");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| CallError::new("internal", format!("bad screenshot data: {e}")))?;
    std::fs::write(&path, bytes).map_err(|e| CallError::new("internal", format!("can't write {}: {e}", path.display())))?;
    Ok(path)
}

/// One line per connection, or a hint when there is none.
pub fn ls_text(hosts: &[crate::client::Host]) -> String {
    if hosts.is_empty() {
        return "no browser is connected: open a browser that has the abu extension".into();
    }
    let rows: Vec<[&str; 4]> = hosts.iter().map(|h| [&*h.key, &*h.browser_name, &*h.profile_name, &*h.email]).collect();
    table(&rows)
}

fn ls(json: bool) -> Result<(), CallError> {
    let hosts = connections();
    if json {
        let v: Vec<Value> = hosts
            .iter()
            .map(|h| json!({"key": h.key, "browser": h.browser, "browser_name": h.browser_name, "profile_dir": h.profile_dir, "profile_name": h.profile_name, "email": h.email}))
            .collect();
        println!("{}", Value::Array(v));
    } else {
        println!("{}", ls_text(&hosts));
    }
    Ok(())
}

fn table<const N: usize>(rows: &[[&str; N]]) -> String {
    let widths: Vec<usize> = (0..N).map(|i| rows.iter().map(|r| r[i].chars().count()).max().unwrap_or(0)).collect();
    rows.iter()
        .map(|r| {
            let cells: Vec<String> = r.iter().enumerate().map(|(i, c)| format!("{c:<w$}", w = widths[i])).collect();
            cells.join("  ").trim_end().to_owned()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Human text for a result: tabs as lines, a snapshot's text, an observation's text, else pretty JSON.
pub fn render(method: &str, result: &Value) -> String {
    if method == "tabs.list" {
        let tabs = result["tabs"].as_array().map(Vec::as_slice).unwrap_or_default();
        let ids: Vec<String> = tabs.iter().map(|t| t["tab"].to_string()).collect();
        let held: Vec<String> = tabs
            .iter()
            .map(|t| match t["held"].as_object() {
                Some(h) => format!("{}:{}", h["session"].as_str().unwrap_or("?"), h["how"].as_str().unwrap_or("?")),
                None => "-".into(),
            })
            .collect();
        let rows: Vec<[String; 5]> = tabs
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let s = |k: &str| t[k].as_str().unwrap_or("").to_owned();
                let active = if t["active"] == true { "active" } else { "" };
                [ids[i].clone(), s("window_type"), active.into(), held[i].clone(), format!("{} — {}", s("title"), s("url"))]
            })
            .collect();
        let rows: Vec<[&str; 5]> = rows.iter().map(|r| [&*r[0], &*r[1], &*r[2], &*r[3], &*r[4]]).collect();
        return if rows.is_empty() { "no tabs".into() } else { table(&rows) };
    }
    if method == "page.snapshot" {
        if let Some(s) = result["snapshot"].as_str() {
            let mut out = Vec::new();
            if result["loading"] == true {
                out.push("[the page is still loading: this may be part of it]".to_owned());
            }
            match result["found"].as_u64() {
                Some(n) if result["more"] == true => out.push(format!("[found {n}, showing the first 200: narrow find, or read a part with ref]")),
                Some(n) => out.push(format!("[found {n}]")),
                None => {}
            }
            out.push(s.to_owned());
            if result["truncated"] == true {
                out.push("[truncated]".into());
            }
            return out.join("\n");
        }
    }
    let Some(obs) = result.get("observation").filter(|o| o.is_object()) else {
        return serde_json::to_string_pretty(result).unwrap_or_default();
    };
    // What the action did, then what the page did: the outcome fields are never hidden by the observation.
    let mut lines: Vec<String> = result
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(k, _)| !matches!(k.as_str(), "observation" | "untrusted"))
        .map(|(k, v)| format!("{k}: {}", v.as_str().map_or_else(|| v.to_string(), str::to_owned)))
        .collect();
    if let Some(kind) = obs["kind"].as_str() {
        lines.push(format!("observation: {kind}, revision {}, settled {}", obs["revision"], obs["settled"]));
    }
    if let Some(t) = obs["text"].as_str().filter(|t| !t.is_empty()) {
        lines.push(t.to_owned());
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tabs_are_aligned() {
        let r = json!({"tabs": [
            {"tab": 5, "window_type": "normal", "active": true, "held": null, "title": "A", "url": "https://a"},
            {"tab": 412, "window_type": "app", "active": false, "held": {"session": "cli", "how": "opened"}, "title": "B", "url": "https://b"}]});
        assert_eq!(render("tabs.list", &r), "5    normal  active  -           A — https://a\n412  app             cli:opened  B — https://b");
    }

    #[test]
    fn observation_text_wins() {
        let r = json!({"check": "differs", "value": "old", "delivered": false, "observation": {"kind": "diff", "revision": 3, "settled": true, "text": "@@ x"}});
        assert_eq!(render("input.type", &r), "check: differs\nvalue: old\ndelivered: false\nobservation: diff, revision 3, settled true\n@@ x");
    }

    #[test]
    fn find_says_when_matches_were_left_out() {
        let r = |found: u64, more: bool| json!({"snapshot": "- text: \"x\"", "found": found, "more": more});
        assert_eq!(render("page.snapshot", &r(3, false)), "[found 3]\n- text: \"x\"");
        assert!(render("page.snapshot", &r(1500, true)).starts_with("[found 1500, showing the first 200: "));
    }
}

/// `abu setup [browser]`: unpack the extension, register the host, and say how to load the extension.
/// What `abu setup` sets up besides browsers.
#[derive(Subcommand)]
pub enum SetupWhat {
    /// Add abu to an agent's MCP settings: claude, codex, agy, opencode, grok, or all
    Agent {
        name: String,
        /// Take abu out instead
        #[arg(long)]
        remove: bool,
    },
    /// Which files agents may upload: off, downloads (~/Downloads), or full (any file you can read)
    Uploads { mode: String },
}

pub fn setup_what(w: SetupWhat) -> Result<(), String> {
    match w {
        SetupWhat::Uploads { mode } => {
            let u = crate::config::Uploads::parse(&mode).ok_or_else(|| format!("uploads can be off, downloads or full, not {mode:?}"))?;
            crate::config::set_uploads(u)?;
            println!("Uploads: {}. Saved to {}; it applies to the next upload.", u.label(), setup::tilde(&crate::config::path()));
            Ok(())
        }
        SetupWhat::Agent { name, remove } => {
            let me = setup::this_binary().map_err(|e| format!("{e}: run abu from its installed path"))?;
            let path = std::env::var_os("PATH").unwrap_or_default();
            let found = crate::agents::scan(&crate::identity::home(), &path, &me);
            let chosen: Vec<_> = if name == "all" {
                found.iter().collect()
            } else {
                let k = crate::agents::kind(&name).ok_or_else(|| {
                    let known: Vec<&str> = crate::agents::KINDS.iter().map(|k| k.key).collect();
                    format!("unknown agent {name:?} (known: {}, or all)", known.join(", "))
                })?;
                let a: Vec<_> = found.iter().filter(|a| a.kind == k).collect();
                if a.is_empty() {
                    return Err(format!("{} isn't installed here", k.name));
                }
                a
            };
            if chosen.is_empty() {
                return Err("no agent found: install one (Claude Code, Codex, Antigravity CLI, OpenCode or Grok), or add abu by hand: command `abu`, args [\"mcp\"]".into());
            }
            let mut failed = false;
            for a in chosen {
                use crate::agents::State;
                let r = match (&a.state, remove) {
                    (State::Unreadable(e), _) => Err(format!("can't read {}: {e}. Add this by hand:\n{}", setup::tilde(&a.file), crate::agents::snippet(a, &me))),
                    (State::Added, false) => Ok("already added".to_owned()),
                    (State::NotAdded, true) => Ok("wasn't added".to_owned()),
                    (_, false) => crate::agents::add(a, &me).map(|()| format!("added to {}; new sessions can use your browser", setup::tilde(&a.file))),
                    (_, true) => crate::agents::remove(a).map(|()| format!("taken out of {}", setup::tilde(&a.file))),
                };
                match r {
                    Ok(m) => println!("{}: {m}", a.name()),
                    Err(e) => {
                        failed = true;
                        println!("{}: {e}", a.name());
                    }
                }
            }
            if failed { Err("some agents were not set up".into()) } else { Ok(()) }
        }
    }
}

pub fn setup(browser: Option<&str>, force: bool, open: bool) -> Result<(), String> {
    let scan = setup::scan();
    let me = setup::this_binary().map_err(|e| format!("{e}: run abu from its installed path"))?;
    let chosen: Vec<&setup::BrowserState> = match browser {
        Some(key) => {
            let k = crate::identity::kind(&key.to_lowercase()).ok_or_else(|| {
                let known: Vec<&str> = crate::identity::KINDS.iter().map(|k| k.key).collect();
                format!("unknown browser {key:?} (known: {})", known.join(", "))
            })?;
            let found: Vec<_> = scan.browsers.iter().filter(|b| b.kind == k).collect();
            if found.is_empty() {
                return Err(format!("{} isn't installed: no {} on PATH", k.name, k.commands[0]));
            }
            found
        }
        None if scan.browsers.is_empty() => {
            return Err("no Chromium browser found: install Brave, Chrome, Chromium, Edge, Vivaldi or Helium first".into());
        }
        None => scan.browsers.iter().collect(),
    };
    let changed = setup::unpack(&scan.ext_dir).map_err(|e| format!("can't unpack the extension: {e}"))?;
    println!("Extension {} {}", if changed { "unpacked to" } else { "already up to date in" }, setup::tilde(&scan.ext_dir));
    // Opening pages is for one named browser (or the only one): `abu setup` alone shouldn't start them all.
    let open = open && (browser.is_some() || chosen.len() == 1);
    let mut failed = false;
    for b in chosen {
        let name = b.title();
        if let Some(why) = &b.unsupported {
            println!("{name}: skipped. {why}");
            continue;
        }
        match setup::register(&b.manifest_path, &me, force) {
            Ok(()) => println!("{name}: can start abu (wrote {})", setup::tilde(&b.manifest_path)),
            Err(e) => {
                failed = true;
                let hint = if matches!(e, setup::RegisterError::Foreign(_)) { format!(" Run `abu setup {} --force` to replace it.", b.kind.key) } else { String::new() };
                println!("{name}: not registered, {e}.{hint}");
                continue;
            }
        }
        let mut b = b.clone();
        b.manifest = setup::Manifest::Ok;
        let pick = |i: usize| (Some(i), b.profiles[i].profile.name.clone());
        let ((at, pname), guide, what, steps): ((Option<usize>, String), setup::Guide, &str, Vec<String>) = match b.next(None) {
            setup::Next::Load(i) => (pick(i), setup::Guide::Load, "add the extension", setup::load_steps(&scan.ext_dir)),
            setup::Next::Start => ((None, String::new()), setup::Guide::Load, "add the extension", setup::load_steps(&scan.ext_dir)),
            setup::Next::TurnOn(i) => (pick(i), setup::Guide::TurnOn, "turn the extension on", vec!["Open chrome://extensions.".into(), "Switch on Auren Browser Use.".into()]),
            setup::Next::Reload(i) => (pick(i), setup::Guide::Reload, "update the extension", vec!["Open chrome://extensions.".into(), "Click Reload on Auren Browser Use.".into()]),
            setup::Next::FileAccess(i) => (pick(i), setup::Guide::FileAccess, "allow file access (uploads need it)", vec![format!("Open {}.", b.guide_page(Some(i), setup::Guide::FileAccess)), "Turn on Allow access to file URLs.".into()]),
            _ if b.connected() > 0 => {
                match b.manual_step() {
                    Some((i, step, remedy)) => println!("{name}: connected, but {}. {remedy}", trouble(&b.profiles[i].profile.name, step)),
                    None => println!("{name}: connected"),
                }
                continue;
            }
            _ => {
                match b.manual_step() {
                    Some((i, step, remedy)) => println!("{name}: ready, but {}. {remedy}", trouble(&b.profiles[i].profile.name, step)),
                    None => println!("{name}: ready; start it and agents can use it"),
                }
                continue;
            }
        };
        let in_profile = if pname.is_empty() { name.clone() } else { format!("{name} ({pname})") };
        println!("\nNext, by the user in {in_profile}: {what}.");
        if open {
            match b.open_guide(at, guide, &scan.ext_dir) {
                Ok(copied) => println!(
                    "Opened a setup page there that walks through it{}.",
                    if copied { format!("; {} is on the clipboard", b.guide_page(at, guide)) } else { String::new() }
                ),
                Err(e) => println!("Couldn't open a setup page ({e}). The steps:"),
            }
        }
        for (i, s) in steps.iter().enumerate() {
            println!("  {}. {s}", i + 1);
        }
        println!("Then `abu doctor` shows it connected.");
    }
    if failed { Err("some browsers were not set up".into()) } else { Ok(()) }
}

/// `abu doctor`: the status as text (or JSON). True when a profile is connected and nothing is broken.
pub fn doctor(as_json: bool) -> bool {
    let scan = setup::scan();
    let ok = scan.healthy();
    if as_json {
        println!("{}", serde_json::to_string_pretty(&doctor_json(&scan)).unwrap());
        return ok;
    }
    if scan.browsers.is_empty() {
        println!("No Chromium browser found. Install Brave, Chrome, Chromium, Edge, Vivaldi or Helium, then run `abu setup`.");
    }
    for b in &scan.browsers {
        println!("{}  {}", b.title(), b.status(&scan.ext_dir).label());
        println!("  Data folder  {}", setup::tilde(&b.user_data_dir));
        println!("  Host         {}", b.manifest.label());
        for p in &b.profiles {
            let who = if p.profile.email.is_empty() { p.profile.name.clone() } else { format!("{} ({})", p.profile.name, p.profile.email) };
            println!("  Profile      {who}: {}", p.label());
        }
        print_problems(&b.problems(&scan.ext_dir));
    }
    for a in &scan.agents {
        println!("{}  {}", a.name(), a.state.label().to_lowercase());
        println!("  Settings     {}", setup::tilde(&a.file));
        if a.state != crate::agents::State::Added {
            println!("  [to do] Run: abu setup agent {}", a.kind.key);
        }
    }
    if let Some(u) = scan.uploads {
        println!("Uploads  {}", u.label());
        if u == crate::config::Uploads::Custom {
            println!("  Folders      {}", scan.upload_dirs.join(", "));
        }
    }
    print_problems(&scan.general_problems());
    println!("\n{}", if ok { format!("{} connected.", match scan.connected() { 1 => "1 profile".into(), n => format!("{n} profiles") }) } else { "Not ready: no profile is connected, or something above is an error.".into() });
    ok
}

/// What is wrong in a profile for a manual step of `manual_step`, as a clause after "but".
fn trouble(profile: &str, step: &str) -> String {
    if step == "remove_one_copy" { format!("both copies of the extension are on in {profile}") } else { format!("the versions in {profile} don't fit") }
}

/// The whole setup state for an agent to read: what's there, and each next step with who does it.
fn doctor_json(scan: &setup::Scan) -> Value {
    use setup::{Ext, Next};
    let browsers: Vec<Value> = scan
        .browsers
        .iter()
        .map(|b| {
            let profile = |i: usize| b.profiles[i].profile.name.clone();
            let next = match b.next(None) {
                Next::Done => match b.manual_step() {
                    Some((i, step, remedy)) => json!({"step": step, "profile": profile(i), "by": "user", "note": remedy}),
                    None => Value::Null,
                },
                Next::Unsupported => json!({"step": "unsupported", "by": "nobody"}),
                Next::Register => json!({"step": "register", "by": "agent", "run": format!("abu setup {}", b.kind.key)}),
                Next::Start => json!({"step": "load_extension", "by": "user", "run": format!("abu setup {}", b.kind.key), "user_steps": setup::load_steps(&scan.ext_dir),
                    "note": "`run` starts the browser on a setup page and copies the store address; only the user can add an extension"}),
                Next::Replace => json!({"step": "replace_host_entry", "by": "agent", "run": format!("abu setup {} --force", b.kind.key), "ask_user_first": true}),
                Next::RemoveCopy(i) => json!({"step": "remove_one_copy", "profile": profile(i), "by": "user", "note": setup::TWIN_REMEDY}),
                Next::Load(i) => json!({"step": "load_extension", "profile": profile(i), "by": "user", "run": format!("abu setup {}", b.kind.key),
                    "user_steps": setup::load_steps(&scan.ext_dir), "note": "`run` opens a setup page in that profile and copies the store address; only the user can add an extension"}),
                Next::TurnOn(i) => json!({"step": "turn_on_extension", "profile": profile(i), "by": "user", "run": format!("abu setup {}", b.kind.key)}),
                Next::Reload(i) => json!({"step": "reload_extension", "profile": profile(i), "by": "user", "run": format!("abu setup {}", b.kind.key)}),
                Next::FileAccess(i) => json!({"step": "allow_file_access", "profile": profile(i), "by": "user", "run": format!("abu setup {}", b.kind.key)}),
            };
            json!({
                "key": b.kind.key,
                "name": b.title(),
                "status": b.status(&scan.ext_dir).label(),
                "host_entry": b.manifest.label(),
                "profiles": b.profiles.iter().map(|p| json!({
                    "name": p.profile.name,
                    "extension": match p.ext { Ext::Missing => "not_loaded", Ext::Disabled => "turned_off", Ext::On { ours: true } => "loaded", Ext::On { ours: false } => "loaded_from_another_folder", Ext::Store => "loaded_from_store" },
                    "connected": p.connected,
                    "twin": p.twin,
                    "file_access": p.file_access,
                    "older_build": p.fit == setup::Fit::UpdateExtension,
                    "abu_older": p.fit == setup::Fit::UpdateAbu,
                })).collect::<Vec<_>>(),
                "next": next,
            })
        })
        .collect();
    let agents: Vec<Value> = scan
        .agents
        .iter()
        .map(|a| {
            use crate::agents::State;
            let (state, run) = match &a.state {
                State::Added => ("added", None),
                State::NotAdded => ("not_added", Some(format!("abu setup agent {}", a.kind.key))),
                State::Elsewhere(_) => ("points_elsewhere", Some(format!("abu setup agent {}", a.kind.key))),
                State::Unreadable(_) => ("unreadable", None),
            };
            json!({"key": a.kind.key, "name": a.name(), "settings": a.file, "state": state, "run": run})
        })
        .collect();
    json!({
        "ready": scan.healthy(),
        "extension_folder": scan.ext_dir,
        "browsers": browsers,
        "agents": agents,
        "uploads": scan.uploads.map(|u| json!({"mode": u.key(), "folders": scan.upload_dirs, "change": "abu setup uploads off|downloads|full"})),
        "problems": scan.general_problems().iter().map(|p| json!({"text": p.text, "fix": p.fix})).collect::<Vec<_>>(),
    })
}

fn print_problems(problems: &[setup::Problem]) {
    for p in problems {
        let tag = match p.level {
            setup::Level::Error => "error",
            setup::Level::Action => "to do",
            setup::Level::Info => "note",
        };
        println!("  [{tag}] {}", p.text);
        if !p.fix.is_empty() {
            println!("          {}", p.fix);
        }
    }
}
