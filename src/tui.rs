//! The setup screen: one list of what's on this machine (browsers, agents, uploads) and, beside it, the
//! selected item's state and its one next step, which Enter does. A worker thread rescans every 2 s (and on
//! demand); the screen only redraws when something changed. Everything here is also a command (`abu setup`).

use crate::agents::{self, Agent, State};
use crate::config::Uploads;
use crate::setup::{self, BrowserState, Ext, Guide, Level, Manifest, Next, ProfileState, RegisterError, Scan};
use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::{
    DefaultTerminal, Frame,
    layout::{Constraint, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Borders, Clear, Padding, Paragraph},
};
use std::cell::Cell;
use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::time::{Duration, Instant};

/// Narrower than this, the list sits above the details instead of beside them.
const WIDE: u16 = 72;
/// Lines a PgUp or PgDn moves the detail pane.
const PAGE: usize = 5;
const NOTE_FOR: Duration = Duration::from_secs(10);

pub fn run() -> io::Result<()> {
    let (scan_tx, scan_rx) = mpsc::channel();
    let (poke_tx, poke_rx) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        while scan_tx.send(setup::scan()).is_ok() {
            if poke_rx.recv_timeout(Duration::from_secs(2)) == Err(RecvTimeoutError::Disconnected) {
                break;
            }
        }
    });
    let mut term = ratatui::init();
    let result = event_loop(&mut term, scan_rx, poke_tx);
    ratatui::restore();
    result
}

fn event_loop(term: &mut DefaultTerminal, scans: Receiver<Scan>, poke: Sender<()>) -> io::Result<()> {
    let mut app = App::new();
    let mut dirty = true;
    loop {
        if dirty {
            term.draw(|f| draw(f, &app))?;
            dirty = false;
        }
        if event::poll(Duration::from_millis(150))? {
            match event::read()? {
                Event::Key(k) if k.kind == KeyEventKind::Press => {
                    match app.key(k) {
                        Flow::Quit => return Ok(()),
                        Flow::Rescan => {
                            let _ = poke.send(());
                        }
                        Flow::Stay => {}
                    }
                    dirty = true;
                }
                Event::Resize(..) => dirty = true,
                _ => {}
            }
        }
        while let Ok(s) = scans.try_recv() {
            dirty |= app.set_scan(s);
        }
        dirty |= app.expire_note();
    }
}

#[derive(Debug, PartialEq)]
pub enum Flow {
    Stay,
    Rescan,
    Quit,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Tone {
    Good,
    Warn,
    Bad,
}

/// One selectable line of the list.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Row {
    Browser(usize),
    Agent(usize),
    Uploads,
}

fn rows(s: &Scan) -> Vec<Row> {
    let mut out: Vec<Row> = (0..s.browsers.len()).map(Row::Browser).collect();
    out.extend((0..s.agents.len()).map(Row::Agent));
    out.push(Row::Uploads);
    out
}

pub struct App {
    scan: Option<Scan>,
    sel: usize,
    help: bool,
    note: Option<(Tone, String, Instant)>,
    /// Waiting for y: replace this host entry, which was in this state when we asked.
    confirm: Option<(PathBuf, Manifest)>,
    /// Per browser, the profile Enter last opened the setup page in: Enter again moves on.
    opened: HashMap<String, usize>,
    /// How far the detail pane is scrolled, and the furthest it can go (known after drawing).
    scroll: usize,
    max_scroll: Cell<usize>,
    me: Result<PathBuf, String>,
}

impl App {
    pub fn new() -> App {
        App {
            scan: None,
            sel: 0,
            help: false,
            note: None,
            confirm: None,
            opened: HashMap::new(),
            scroll: 0,
            max_scroll: Cell::new(0),
            me: setup::this_binary(),
        }
    }

    /// True when the screen changes.
    fn set_scan(&mut self, s: Scan) -> bool {
        let changed = self.scan.as_ref() != Some(&s);
        self.scan = Some(s);
        changed
    }

    fn expire_note(&mut self) -> bool {
        let old = self.note.as_ref().is_some_and(|n| n.2.elapsed() > NOTE_FOR) && self.confirm.is_none();
        if old {
            self.note = None;
        }
        old
    }

    fn rows(&self) -> Vec<Row> {
        self.scan.as_ref().map_or(vec![], rows)
    }

    fn row(&self) -> Option<Row> {
        let r = self.rows();
        r.get(self.sel.min(r.len().saturating_sub(1))).copied()
    }

    fn say(&mut self, tone: Tone, text: impl Into<String>) {
        self.note = Some((tone, text.into(), Instant::now()));
    }

    pub fn key(&mut self, k: KeyEvent) -> Flow {
        let code = k.code;
        if code == KeyCode::Char('c') && k.modifiers.contains(KeyModifiers::CONTROL) {
            return Flow::Quit;
        }
        if let Some((path, was)) = self.confirm.take() {
            self.note = None;
            return if code == KeyCode::Char('y') { self.replace(&path, &was) } else { Flow::Stay };
        }
        if std::mem::take(&mut self.help) {
            return Flow::Stay;
        }
        let n = self.rows().len();
        match (code, self.row()) {
            (KeyCode::Char('q') | KeyCode::Esc, _) => return Flow::Quit,
            (KeyCode::Down | KeyCode::Char('j') | KeyCode::Tab, _) if n > 0 => self.select((self.sel + 1).min(n - 1)),
            (KeyCode::Up | KeyCode::Char('k') | KeyCode::BackTab, _) => self.select(self.sel.saturating_sub(1)),
            (KeyCode::PageDown, _) => self.scroll = (self.scroll + PAGE).min(self.max_scroll.get()),
            (KeyCode::PageUp, _) => self.scroll = self.scroll.saturating_sub(PAGE),
            (KeyCode::Char('?'), _) => self.help = true,
            (KeyCode::Enter | KeyCode::Char(' '), Some(Row::Browser(i))) => return self.browser_step(i),
            (KeyCode::Enter | KeyCode::Char(' '), Some(Row::Agent(i))) => return self.add_agent(i),
            (KeyCode::Char('x') | KeyCode::Delete | KeyCode::Backspace, Some(Row::Agent(i))) => return self.remove_agent(i),
            (KeyCode::Enter | KeyCode::Char(' ') | KeyCode::Right | KeyCode::Char('l'), Some(Row::Uploads)) => return self.uploads(1),
            (KeyCode::Left | KeyCode::Char('h'), Some(Row::Uploads)) => return self.uploads(-1),
            _ => {}
        }
        Flow::Stay
    }

    fn select(&mut self, i: usize) {
        if i != self.sel {
            self.sel = i;
            self.scroll = 0;
        }
    }

    fn me(&mut self) -> Option<PathBuf> {
        match &self.me {
            Ok(me) => Some(me.clone()),
            Err(e) => {
                let e = format!("abu {e}: run abu from its installed path");
                self.say(Tone::Bad, e);
                None
            }
        }
    }

    // ---- browsers ----

    fn browser_step(&mut self, i: usize) -> Flow {
        let Some(s) = &self.scan else { return Flow::Stay };
        let (b, ext_dir) = (s.browsers[i].clone(), s.ext_dir.clone());
        let name = b.name();
        let profile = |i: usize| b.profiles[i].profile.name.clone();
        match b.next(self.opened.get(&b.title()).copied()) {
            Next::Done | Next::Unsupported | Next::RemoveCopy(_) => Flow::Stay,
            Next::Register => {
                let Some(me) = self.me() else { return Flow::Stay };
                if let Err(e) = setup::unpack(&ext_dir) {
                    self.say(Tone::Bad, format!("Can't unpack the extension: {e}"));
                    return Flow::Stay;
                }
                match setup::register(&b.manifest_path, &me, false) {
                    Ok(()) => self.say(Tone::Good, format!("{name} can start abu now. Next: add the extension (Enter).")),
                    Err(RegisterError::Foreign(m)) => self.ask_replace(&b, m),
                    Err(e) => self.say(Tone::Bad, e.to_string()),
                }
                Flow::Rescan
            }
            Next::Replace => {
                self.ask_replace(&b, b.manifest.clone());
                Flow::Stay
            }
            next => {
                let (at, guide, what) = match next {
                    Next::Start => (None, Guide::Load, "add the extension".to_owned()),
                    Next::Load(p) => (Some(p), Guide::Load, format!("add the extension in {}", profile(p))),
                    Next::TurnOn(p) => (Some(p), Guide::TurnOn, format!("switch on Auren Browser Use in {}", profile(p))),
                    Next::Reload(p) => (Some(p), Guide::Reload, format!("click Reload on Auren Browser Use in {}", profile(p))),
                    Next::FileAccess(p) => (Some(p), Guide::FileAccess, format!("allow file access in {}", profile(p))),
                    _ => return Flow::Stay,
                };
                if let Err(e) = setup::unpack(&ext_dir) {
                    self.say(Tone::Bad, format!("Can't unpack the extension: {e}"));
                    return Flow::Stay;
                }
                match b.open_guide(at, guide, &ext_dir) {
                    Ok(copied) => {
                        if let Some(p) = at {
                            self.opened.insert(b.title(), p);
                        }
                        let paste = if copied { format!(" {} is on your clipboard: paste it into the address bar.", b.guide_page(at, guide)) } else { String::new() };
                        self.say(Tone::Good, format!("Opened a setup page in {name}: {what}.{paste}"));
                    }
                    Err(e) => self.say(Tone::Bad, e),
                }
                Flow::Rescan
            }
        }
    }

    fn ask_replace(&mut self, b: &BrowserState, m: Manifest) {
        self.say(Tone::Warn, format!("Replace it with this abu? (y/n)  {}", RegisterError::Foreign(m.clone())));
        self.confirm = Some((b.manifest_path.clone(), m));
    }

    /// The user said y: replace the host entry, if it is still what they were asked about.
    fn replace(&mut self, path: &Path, was: &Manifest) -> Flow {
        let Some(me) = self.me() else { return Flow::Stay };
        if setup::manifest_state(path, &me) != *was {
            self.say(Tone::Warn, "That host entry changed while you were deciding, so nothing was replaced. Press Enter to look again.");
            return Flow::Stay;
        }
        match setup::register(path, &me, true) {
            Ok(()) => {
                self.say(Tone::Good, "Replaced: the browser starts this abu now");
                Flow::Rescan
            }
            Err(e) => {
                self.say(Tone::Bad, e.to_string());
                Flow::Stay
            }
        }
    }

    // ---- agents ----

    fn agent(&self, i: usize) -> Option<Agent> {
        self.scan.as_ref().and_then(|s| s.agents.get(i).cloned())
    }

    fn add_agent(&mut self, i: usize) -> Flow {
        let Some(a) = self.agent(i) else { return Flow::Stay };
        if matches!(a.state, State::Added | State::Unreadable(_)) {
            return Flow::Stay;
        }
        let Some(me) = self.me() else { return Flow::Stay };
        match agents::add(&a, &me) {
            Ok(()) => self.say(Tone::Good, format!("Added abu to {}. New {} sessions can use your browser.", a.name(), a.name())),
            Err(e) => self.say(Tone::Bad, e),
        }
        Flow::Rescan
    }

    fn remove_agent(&mut self, i: usize) -> Flow {
        let Some(a) = self.agent(i) else { return Flow::Stay };
        if matches!(a.state, State::NotAdded | State::Unreadable(_)) {
            return Flow::Stay;
        }
        match agents::remove(&a) {
            Ok(()) => self.say(Tone::Good, format!("Took abu out of {}.", a.name())),
            Err(e) => self.say(Tone::Bad, e),
        }
        Flow::Rescan
    }

    // ---- uploads ----

    /// Moves the upload setting one choice along (`by` is 1 or -1) and saves it.
    fn uploads(&mut self, by: isize) -> Flow {
        let Some(Some(now)) = self.scan.as_ref().map(|s| s.uploads) else { return Flow::Stay };
        let all = Uploads::CHOICES;
        let to = match all.iter().position(|u| *u == now) {
            Some(i) => all[(i as isize + by).rem_euclid(all.len() as isize) as usize],
            None if by > 0 => all[0],
            None => all[all.len() - 1],
        };
        match crate::config::set_uploads(to) {
            Ok(()) => {
                if let Some(s) = self.scan.as_mut() {
                    s.uploads = Some(to);
                }
                self.say(Tone::Good, format!("Uploads: {}. Saved; it applies to the next upload.", to.label()));
            }
            Err(e) => self.say(Tone::Bad, e),
        }
        Flow::Rescan
    }
}

// ---- text helpers ----

fn len(s: &str) -> usize {
    s.chars().count()
}

/// `s` cut to `w` characters, with an ellipsis where it was cut.
fn fit(s: &str, w: usize) -> String {
    if len(s) <= w {
        s.into()
    } else {
        s.chars().take(w.saturating_sub(1)).chain(w.checked_sub(1).map(|_| '…')).collect()
    }
}

/// Like `fit`, keeping the end (for paths).
fn fit_left(s: &str, w: usize) -> String {
    if len(s) <= w {
        return s.into();
    }
    let keep = w.saturating_sub(1);
    w.checked_sub(1).map(|_| '…').into_iter().chain(s.chars().skip(len(s) - keep)).collect()
}

/// Word wrap; a word longer than the line is broken.
fn wrap(text: &str, w: usize) -> Vec<String> {
    let w = w.max(1);
    let mut out: Vec<String> = vec![];
    let mut cur = String::new();
    for word in text.split_whitespace() {
        let mut word = word.to_owned();
        while len(&word) > w {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            out.push(word.chars().take(w).collect());
            word = word.chars().skip(w).collect();
        }
        if !cur.is_empty() && len(&cur) + 1 + len(&word) > w {
            out.push(std::mem::take(&mut cur));
        }
        if !cur.is_empty() {
            cur.push(' ');
        }
        cur.push_str(&word);
    }
    if !cur.is_empty() || out.is_empty() {
        out.push(cur);
    }
    out
}

fn bold() -> Style {
    Style::new().add_modifier(Modifier::BOLD)
}
fn dim() -> Style {
    Style::new().add_modifier(Modifier::DIM)
}
fn color(c: Color) -> Style {
    Style::new().fg(c)
}
fn tone(t: Tone) -> Style {
    color(match t {
        Tone::Good => Color::Green,
        Tone::Warn => Color::Yellow,
        Tone::Bad => Color::Red,
    })
}

/// A mark and wrapped text hanging after it.
fn item(mark: &str, mark_style: Style, text: &str, w: usize, style: Style) -> Vec<Line<'static>> {
    wrap(text, w.saturating_sub(2))
        .into_iter()
        .enumerate()
        .map(|(i, l)| Line::from(vec![Span::styled(if i == 0 { format!("{mark} ") } else { "  ".into() }, mark_style), Span::styled(l, style)]))
        .collect()
}

fn para(text: &str, indent: usize, w: usize, style: Style) -> Vec<Line<'static>> {
    wrap(text, w.saturating_sub(indent)).into_iter().map(|l| Line::styled(format!("{}{l}", " ".repeat(indent)), style)).collect()
}

fn good(text: &str, w: usize) -> Vec<Line<'static>> {
    item("✓", color(Color::Green), text, w, Style::new())
}
fn todo(text: &str, w: usize) -> Vec<Line<'static>> {
    item("!", color(Color::Yellow), text, w, Style::new())
}
fn bad(text: &str, w: usize) -> Vec<Line<'static>> {
    item("✗", color(Color::Red), text, w, Style::new())
}

fn next_heading(text: &str, w: usize) -> Line<'static> {
    Line::styled(fit(text, w), bold().fg(Color::Yellow))
}

/// The steps to add the extension, numbered. The store's address is too long for the panel, and Enter links to it.
fn numbered_load_steps(dir: &std::path::Path) -> Vec<String> {
    let short = |s: &String| s.replace(crate::identity::STORE_URL, "abu in the Chrome Web Store (Enter links to it)");
    setup::load_steps(dir).iter().enumerate().map(|(n, s)| format!("{}. {}", n + 1, short(s))).collect()
}

// ---- what a row says about itself ----

/// The word beside a row in the list, and its style.
fn row_status(scan: &Scan, r: Row) -> (String, Style) {
    match r {
        Row::Browser(i) => {
            let b = &scan.browsers[i];
            match b.next(None) {
                Next::Unsupported => ("Unsupported".into(), dim()),
                Next::Replace => ("Fix".into(), color(Color::Red)),
                Next::Register | Next::Start | Next::Load(_) | Next::TurnOn(_) => ("Set up".into(), color(Color::Yellow)),
                Next::Reload(_) => ("Update".into(), color(Color::Yellow)),
                Next::RemoveCopy(_) => ("Two copies".into(), color(Color::Yellow)),
                Next::FileAccess(_) => ("File access".into(), color(Color::Yellow)),
                Next::Done if b.connected() > 0 => ("Connected".into(), color(Color::Green)),
                Next::Done => ("Ready".into(), Style::new()),
            }
        }
        Row::Agent(i) => {
            let s = &scan.agents[i].state;
            let style = match s {
                State::Added => color(Color::Green),
                State::NotAdded => dim(),
                State::Elsewhere(_) => color(Color::Yellow),
                State::Unreadable(_) => color(Color::Red),
            };
            (s.label().into(), style)
        }
        Row::Uploads => match scan.uploads {
            None => ("Config error".into(), color(Color::Red)),
            Some(Uploads::Off) => ("Off".into(), dim()),
            Some(Uploads::Anywhere) => ("Full access".into(), color(Color::Yellow)),
            Some(Uploads::Downloads) => ("Downloads".into(), Style::new()),
            Some(Uploads::Custom) => ("Your folders".into(), Style::new()),
        },
    }
}

fn row_name(scan: &Scan, r: Row) -> String {
    match r {
        Row::Browser(i) => scan.browsers[i].title(),
        Row::Agent(i) => scan.agents[i].name().into(),
        Row::Uploads => "Uploads".into(),
    }
}

/// What Enter does on this row right now, for the keys line; `None` when it does nothing.
fn enter_label(scan: &Scan, r: Row, opened: &HashMap<String, usize>) -> Option<&'static str> {
    match r {
        Row::Browser(i) => {
            let b = &scan.browsers[i];
            match b.next(opened.get(&b.title()).copied()) {
                Next::Done | Next::Unsupported | Next::RemoveCopy(_) => None,
                Next::Register => Some("let it start abu"),
                Next::Replace => Some("replace host entry"),
                Next::Load(_) | Next::TurnOn(_) | Next::Start => Some("open setup page"),
                Next::Reload(_) => Some("update and open"),
                Next::FileAccess(_) => Some("open setup page"),
            }
        }
        Row::Agent(i) => match scan.agents[i].state {
            State::NotAdded => Some("add abu"),
            State::Elsewhere(_) => Some("point at this abu"),
            State::Added | State::Unreadable(_) => None,
        },
        Row::Uploads => scan.uploads.map(|_| "change"),
    }
}

// ---- drawing ----

pub fn draw(f: &mut Frame, app: &App) {
    let area = f.area();
    let note_h = u16::from(app.note.is_some());
    let [head, body, note, keys] =
        Layout::vertical([Constraint::Length(1), Constraint::Min(0), Constraint::Length(note_h), Constraint::Length(1)]).areas(area);
    f.render_widget(Paragraph::new(header(app, head.width as usize)), head);
    draw_body(f, app, body);
    if let Some((t, text, _)) = &app.note {
        f.render_widget(Paragraph::new(Line::styled(format!(" {}", fit(text, (area.width as usize).saturating_sub(1))), tone(*t))), note);
    }
    f.render_widget(Paragraph::new(key_line(app, area.width)), keys);
    if app.help {
        popup(f, area, "Keys", &help_lines());
    }
}

fn header(app: &App, w: usize) -> Line<'static> {
    let left = " abu setup";
    let (right, style) = match &app.scan {
        None => (String::new(), Style::new()),
        Some(s) => {
            let on: Vec<&str> = s.browsers.iter().filter(|b| b.connected() > 0).map(|b| b.name()).collect();
            let agents = s.agents.iter().filter(|a| a.state == State::Added).count();
            let mut parts = vec![];
            if !on.is_empty() {
                parts.push(format!("{} connected", on.join(", ")));
            }
            if agents > 0 {
                parts.push(format!("{agents} agent{} added", if agents == 1 { "" } else { "s" }));
            }
            if parts.is_empty() { ("Nothing connected yet".to_owned(), dim()) } else { (parts.join(" · "), color(Color::Green)) }
        }
    };
    let right = fit(&right, w.saturating_sub(len(left) + 3));
    let pad = w.saturating_sub(len(left) + len(&right) + 1);
    if right.is_empty() || pad < 2 {
        return Line::styled(left, bold());
    }
    Line::from(vec![Span::styled(left, bold()), Span::raw(" ".repeat(pad)), Span::styled(right, style)])
}

fn key_line(app: &App, w: u16) -> Line<'static> {
    let mut keys: Vec<(&str, &str)> = vec![];
    if app.confirm.is_some() {
        keys = vec![("y", "replace"), ("n", "keep it")];
    } else if app.help {
        keys.push(("any key", "close"));
    } else if let (Some(s), Some(r)) = (&app.scan, app.row()) {
        if let Some(what) = enter_label(s, r, &app.opened) {
            keys.push((if r == Row::Uploads { "←→" } else { "Enter" }, what));
        }
        if let Row::Agent(i) = r
            && matches!(s.agents[i].state, State::Added | State::Elsewhere(_))
        {
            keys.push(("x", "remove"));
        }
        keys.extend([("↑↓", "move"), ("q", "quit"), ("?", "help")]);
        if app.max_scroll.get() > 0 {
            keys.push(("PgUp/PgDn", "scroll"));
        }
    } else {
        keys.push(("q", "quit"));
    }
    let mut spans = vec![Span::raw(" ")];
    let mut used = 1;
    for (k, d) in keys {
        let add = len(k) + 1 + len(d) + 3;
        if used + add > w as usize && used > 1 {
            break;
        }
        used += add;
        spans.push(Span::styled(k.to_owned(), bold()));
        spans.push(Span::styled(format!(" {d}   "), dim()));
    }
    Line::from(spans)
}

fn draw_body(f: &mut Frame, app: &App, area: Rect) {
    let Some(scan) = &app.scan else {
        return f.render_widget(Paragraph::new(Line::styled("  Looking for browsers and agents...", dim())), area);
    };
    let all = rows(scan);
    let sel = app.sel.min(all.len() - 1);
    let (list, detail) = if area.width >= WIDE {
        let want = all.iter().map(|r| len(&row_name(scan, *r)) + 2 + len(&row_status(scan, *r).0)).max().unwrap_or(0) + 4;
        let lw = (want as u16 + 1).clamp(26, 38);
        let [l, d] = Layout::horizontal([Constraint::Length(lw), Constraint::Min(0)]).areas(area);
        let divider = Block::new().borders(Borders::RIGHT).border_style(dim());
        let inner = divider.inner(l);
        f.render_widget(divider, l);
        let list = Rect { y: inner.y + 1, height: inner.height.saturating_sub(1), ..inner };
        (list, Rect { x: d.x + 2, y: d.y + 1, width: d.width.saturating_sub(4), height: d.height.saturating_sub(1) })
    } else {
        let h = (list_lines(scan, sel, area.width as usize, true).len() as u16).min(area.height / 2).max(1);
        let [l, rule, d] = Layout::vertical([Constraint::Length(h), Constraint::Length(1), Constraint::Min(0)]).areas(area);
        f.render_widget(Paragraph::new(Line::styled("─".repeat(area.width as usize), dim())), rule);
        (l, Rect { x: d.x + 1, width: d.width.saturating_sub(2), ..d })
    };
    let lines = list_lines(scan, sel, list.width as usize, area.width < WIDE);
    // Keep the selected row on screen.
    let at = lines.iter().position(|(r, _)| *r == Some(sel)).unwrap_or(0);
    let start = (at + 1).saturating_sub(list.height as usize);
    f.render_widget(Paragraph::new(lines.into_iter().skip(start).map(|(_, l)| l).collect::<Vec<_>>()), list);

    let lines = detail_lines(scan, all[sel], &app.opened, detail.width as usize);
    let max = lines.len().saturating_sub(detail.height as usize);
    app.max_scroll.set(max);
    let shown: Vec<_> = lines.into_iter().skip(app.scroll.min(max)).collect();
    f.render_widget(Paragraph::new(shown), detail);
}

/// The list, with group headings (`compact`: no blank line between groups); each line says which row (by
/// index) it is, if any.
fn list_lines(scan: &Scan, sel: usize, w: usize, compact: bool) -> Vec<(Option<usize>, Line<'static>)> {
    let mut out = vec![];
    let mut group = "";
    for (i, r) in rows(scan).into_iter().enumerate() {
        let g = match r {
            Row::Browser(_) => "Browsers",
            Row::Agent(_) => "Agents",
            Row::Uploads => "Files",
        };
        if g != group {
            if !group.is_empty() && !compact {
                out.push((None, Line::raw("")));
            }
            out.push((None, Line::styled(format!(" {g}"), dim())));
            if g == "Files" && scan.browsers.is_empty() {
                out.insert(1, (None, Line::styled("   None found", dim())));
            }
            group = g;
        }
        let (word, style) = row_status(scan, r);
        let name_w = w.saturating_sub(3 + 1 + len(&word) + 1);
        let name = fit(&row_name(scan, r), name_w.max(3));
        let pad = w.saturating_sub(3 + len(&name) + len(&word) + 1);
        let on = i == sel;
        out.push((
            Some(i),
            Line::from(vec![
                Span::styled(if on { " › " } else { "   " }, bold()),
                Span::styled(name, if on { bold() } else { Style::new() }),
                Span::raw(" ".repeat(pad)),
                Span::styled(word, style),
            ]),
        ));
    }
    out
}

fn detail_lines(scan: &Scan, r: Row, opened: &HashMap<String, usize>, w: usize) -> Vec<Line<'static>> {
    let mut out = match r {
        Row::Browser(i) => browser_lines(scan, &scan.browsers[i], opened, w),
        Row::Agent(i) => agent_lines(&scan.agents[i], w),
        Row::Uploads => upload_lines(scan, w),
    };
    for p in scan.general_problems() {
        out.push(Line::raw(""));
        out.extend(bad(&p.text, w));
        out.extend(para(&p.fix, 2, w, dim()));
    }
    if scan.browsers.is_empty() {
        out.push(Line::raw(""));
        out.extend(todo("No Chromium browser found. abu works with Brave, Chrome, Chromium, Edge, Vivaldi and Helium: install one and it shows up here.", w));
    }
    out
}

fn title(text: &str, sub: &str, w: usize) -> Vec<Line<'static>> {
    let mut out = vec![Line::styled(fit(text, w), bold())];
    if !sub.is_empty() {
        out.push(Line::styled(fit_left(sub, w), dim()));
    }
    out.push(Line::raw(""));
    out
}

fn browser_lines(scan: &Scan, b: &BrowserState, opened: &HashMap<String, usize>, w: usize) -> Vec<Line<'static>> {
    let name = b.name();
    let mut out = title(&b.title(), &setup::tilde(&b.user_data_dir), w);
    if let Some(why) = &b.unsupported {
        out.extend(bad(why, w));
        return out;
    }
    // Where it stands.
    match &b.manifest {
        Manifest::Ok => out.extend(good(&format!("{name} can start abu"), w)),
        Manifest::Missing => out.extend(todo(&format!("{name} can't start abu yet"), w)),
        Manifest::Outdated => out.extend(todo(&format!("{name}'s host entry is for another extension ID"), w)),
        Manifest::Elsewhere(p) => out.extend(bad(&format!("{name}'s host entry starts another program: {p}"), w)),
        Manifest::Unreadable(e) => out.extend(bad(&format!("{name}'s host entry isn't usable: {e}"), w)),
    }
    let connected: Vec<&str> = b.profiles.iter().filter(|p| p.connected).map(|p| &*p.profile.name).collect();
    if !connected.is_empty() {
        out.extend(good(&format!("Connected in {}: agents can use it", connected.join(", ")), w));
    } else if b.manifest == Manifest::Ok && b.profiles.iter().any(|p| matches!(p.ext, Ext::On { .. } | Ext::Store)) {
        out.extend(good(&format!("Extension loaded. Start {name} and agents can use it"), w));
    }
    for p in b.profiles.iter().filter(|p| p.twin) {
        out.extend(todo(&format!("Both copies of the extension are on in {}: only one can connect. {}", p.profile.name, setup::TWIN_REMEDY), w));
    }
    for p in b.problems(&scan.ext_dir).into_iter().filter(|p| p.level == Level::Info) {
        out.extend(item("·", dim(), &format!("{}. {}", p.text, p.fix), w, dim()));
    }

    // The next step, spelled out.
    let pname = |i: usize| b.profiles[i].profile.name.clone();
    let (head, body): (String, Vec<String>) = match b.next(opened.get(&b.title()).copied()) {
        Next::Done | Next::Unsupported => (String::new(), vec![]),
        Next::Register => (
            format!("Next: let {name} start abu"),
            vec![format!("Enter registers abu with {name} and unpacks the extension to {}.", setup::tilde(&scan.ext_dir))],
        ),
        Next::Replace => ("Next: replace the host entry".into(), vec!["Enter, then y, points it at this abu.".into()]),
        Next::Start => {
            let mut body = vec![format!("{name} has no profile yet. Enter starts it on a setup page that walks you through it:")];
            body.extend(numbered_load_steps(&scan.ext_dir));
            (format!("Next: start {name} and add the extension"), body)
        }
        Next::Load(i) => {
            let mut body = vec![format!("Enter opens a setup page in {name} ({}) that walks you through it:", pname(i))];
            body.extend(numbered_load_steps(&scan.ext_dir));
            if b.profiles.iter().filter(|p| p.ext == Ext::Missing).count() > 1 {
                body.push("Enter again moves on to the next profile. One profile is enough.".into());
            }
            (format!("Next: add the extension in {}", pname(i)), body)
        }
        Next::RemoveCopy(i) => (format!("Next: remove one copy in {}", pname(i)), vec![setup::TWIN_REMEDY.into()]),
        Next::TurnOn(i) => (
            format!("Next: turn the extension on in {}", pname(i)),
            vec!["Enter opens a setup page there and copies chrome://extensions: paste it, then switch on Auren Browser Use.".into()],
        ),
        Next::Reload(i) => (
            format!("Next: update the extension in {}", pname(i)),
            vec!["It runs an older build than this abu. Enter updates the files, opens a setup page there and copies chrome://extensions: paste it, then click Reload on Auren Browser Use.".into()],
        ),
        Next::FileAccess(i) => (
            format!("Next: allow file access in {}", pname(i)),
            vec!["Uploads need it. Enter opens a setup page there and copies the address of abu's details: paste it, then turn on Allow access to file URLs.".into()],
        ),
    };
    if !head.is_empty() {
        out.push(Line::raw(""));
        out.push(next_heading(&head, w));
        for l in body {
            let hang = if l.chars().next().is_some_and(|c| c.is_ascii_digit()) { 3 } else { 0 };
            for (n, part) in wrap(&l, w.saturating_sub(2 + hang)).into_iter().enumerate() {
                out.push(Line::raw(format!("  {}{part}", if n > 0 { " ".repeat(hang) } else { String::new() })));
            }
        }
    }

    // Profiles.
    out.push(Line::raw(""));
    if b.profiles.is_empty() {
        out.extend(para(&format!("Start {name} once and its profiles show up here."), 0, w, dim()));
    } else {
        out.push(Line::styled(format!("Profiles ({})", b.profiles.len()), bold()));
        out.extend(b.profiles.iter().map(|p| profile_row(p, w)));
    }
    out
}

fn profile_row(p: &setup::ProfileState, w: usize) -> Line<'static> {
    let (state, style) = match (p.connected, p.ext) {
        _ if p.twin => ("Both copies on", color(Color::Yellow)),
        (true, _) if p.fit == setup::Fit::UpdateExtension => ("Older build", color(Color::Yellow)),
        (true, _) if p.fit == setup::Fit::UpdateAbu => ("abu older", color(Color::Yellow)),
        (true, _) => ("Connected", color(Color::Green)),
        (_, Ext::On { .. } | Ext::Store) => ("Loaded", Style::new()),
        (_, Ext::Disabled) => ("Turned off", color(Color::Yellow)),
        (_, Ext::Missing) => ("Not loaded", dim()),
    };
    let left = w.saturating_sub(2 + len(state) + 2).max(6).min(w.saturating_sub(2));
    let name = fit(&p.profile.name, left);
    let rest = left.saturating_sub(len(&name) + 2);
    let email = if rest >= 4 && !p.profile.email.is_empty() { fit(&p.profile.email, rest) } else { String::new() };
    let used = len(&name) + if email.is_empty() { 0 } else { 2 + len(&email) };
    Line::from(vec![
        Span::raw("  "),
        Span::raw(name),
        Span::styled(if email.is_empty() { String::new() } else { format!("  {email}") }, dim()),
        Span::raw(" ".repeat(left.saturating_sub(used) + 2)),
        Span::styled(state, style),
    ])
}

fn agent_lines(a: &Agent, w: usize) -> Vec<Line<'static>> {
    let name = a.name();
    let mut out = title(name, &setup::tilde(&a.file), w);
    match &a.state {
        State::Added => {
            out.extend(good(&format!("abu is in {name}'s MCP servers"), w));
            out.extend(para(&format!("New {name} sessions can use your browser. Running ones pick it up after a restart."), 2, w, dim()));
        }
        State::NotAdded => {
            out.extend(todo(&format!("abu isn't in {name}'s MCP servers"), w));
            out.push(Line::raw(""));
            out.push(next_heading("Next: add abu", w));
            out.extend(para(&format!("Enter adds abu to {name}'s settings and keeps everything else in them."), 2, w, Style::new()));
        }
        State::Elsewhere(c) => {
            out.extend(todo(&format!("{name}'s abu entry starts {c}, not this abu"), w));
            out.push(Line::raw(""));
            out.push(next_heading("Next: point it at this abu", w));
            out.extend(para("Enter updates the entry.", 2, w, Style::new()));
        }
        State::Unreadable(e) => {
            out.extend(bad(&format!("Can't read {name}'s settings: {e}"), w));
            out.push(Line::raw(""));
            out.extend(para("abu won't rewrite a file it can't read. Add this to it by hand:", 0, w, Style::new()));
            if let Ok(me) = setup::this_binary() {
                out.extend(agents::snippet(a, &me).lines().map(|l| Line::styled(format!("  {}", fit(l, w.saturating_sub(2))), dim())));
            }
        }
    }
    out
}

fn upload_lines(scan: &Scan, w: usize) -> Vec<Line<'static>> {
    let mut out = vec![Line::styled("Uploads", bold())];
    out.extend(para("Which files agents may attach to web pages.", 0, w, dim()));
    out.push(Line::raw(""));
    let Some(now) = scan.uploads else {
        out.extend(bad("config.toml has a problem, so this can't be changed here until it's fixed.", w));
        return out;
    };
    let mut choices: Vec<(Uploads, String)> = vec![
        (Uploads::Off, "agents can't upload files".into()),
        (Uploads::Downloads, "files in ~/Downloads".into()),
        (Uploads::Anywhere, "any file you can read".into()),
    ];
    if now == Uploads::Custom {
        choices.push((Uploads::Custom, scan.upload_dirs.join(", ")));
    }
    for (u, what) in choices {
        let on = u == now;
        let label = format!("{:<19}", u.label());
        let rest = w.saturating_sub(4 + len(&label));
        out.push(Line::from(vec![
            Span::styled(if on { "  ● " } else { "  ○ " }, if on { color(Color::Green) } else { dim() }),
            Span::styled(label, if on { bold() } else { Style::new() }),
            Span::styled(fit(&what, rest), dim()),
        ]));
    }
    out.push(Line::raw(""));
    out.extend(para("←→ changes it. It's saved at once and applies to the next upload.", 0, w, dim()));
    if now == Uploads::Anywhere {
        out.push(Line::raw(""));
        out.extend(todo("A page that misleads an agent could get it to upload any of your files. Downloads is safer.", w));
    }
    let named = |f: fn(&ProfileState) -> bool| -> Vec<String> {
        scan.browsers.iter().flat_map(|b| b.profiles.iter().filter(|p| f(p)).map(move |p| format!("{} ({})", b.name(), p.profile.name))).collect()
    };
    let (off, store) = (named(ProfileState::file_switch_off), named(ProfileState::store_cant_read_files));
    if now != Uploads::Off && !off.is_empty() {
        out.push(Line::raw(""));
        out.extend(todo(&format!("File access is off in {}: select it under Browsers to turn it on.", off.join(", ")), w));
    }
    if now != Uploads::Off && !store.is_empty() {
        out.push(Line::raw(""));
        out.extend(para(&format!("Uploads from disk don't work yet in the store copy ({}). The unpacked copy can.", store.join(", ")), 0, w, dim()));
    }
    out
}

fn help_lines() -> Vec<String> {
    [
        "↑↓         Move",
        "Enter      Do the next step for what's selected",
        "←→         Change uploads",
        "x          Take abu out of an agent",
        "PgUp/PgDn  Scroll the details",
        "q          Quit",
        "",
        "An agent can do all of this from a shell:",
        "  abu setup brave",
        "  abu setup agent claude",
        "  abu setup uploads downloads",
        "  abu doctor --json",
    ]
    .map(String::from)
    .to_vec()
}

/// A bordered box in the middle of the screen.
fn popup(f: &mut Frame, area: Rect, title: &str, text: &[String]) {
    let w = area.width.saturating_sub(4).min(60);
    let inner = (w as usize).saturating_sub(4);
    let lines: Vec<Line<'static>> = text.iter().flat_map(|t| wrap(t, inner).into_iter().map(Line::raw)).collect();
    let h = (lines.len() as u16 + 2).min(area.height);
    let r = Rect { x: area.x + (area.width - w) / 2, y: area.y + (area.height - h) / 2, width: w, height: h };
    f.render_widget(Clear, r);
    let block = Block::bordered().padding(Padding::horizontal(1)).border_style(dim()).title(Span::styled(format!(" {title} "), bold()));
    f.render_widget(Paragraph::new(lines).block(block), r);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::identity::{self, Profile};
    use ratatui::{Terminal, backend::TestBackend};

    fn profile(i: usize, name: &str, email: &str, ext: Ext, connected: bool) -> ProfileState {
        ProfileState {
            profile: Profile { dir: if i == 0 { "Default".into() } else { format!("Profile {i}") }, name: name.into(), email: email.into() },
            ext,
            connected,
            file_access: connected.then_some(true),
            fit: setup::Fit::Fine,
            self_updating: false,
            twin: false,
        }
    }

    fn browser(key: &str, manifest: Manifest, profiles: Vec<ProfileState>) -> BrowserState {
        let kind = identity::kind(key).unwrap();
        BrowserState {
            kind,
            command: Some(kind.commands[0].into()),
            user_data_dir: PathBuf::from("/home/me/.config").join(kind.linux_dir),
            manifest_path: PathBuf::from("/home/me/.config").join(kind.linux_dir).join("NativeMessagingHosts/dev.auren.abu.json"),
            manifest,
            custom: false,
            unsupported: None,
            profiles,
        }
    }

    fn app(browsers: Vec<BrowserState>) -> App {
        let mut a = App::new();
        a.scan = Some(Scan {
            browsers,
            ext_dir: PathBuf::from("/home/me/.local/share/abu/extension"),
            config_path: PathBuf::from("/home/me/.config/abu/config.toml"),
            uploads: Some(Uploads::Downloads),
            upload_dirs: vec!["~/Downloads".into()],
            agents: vec![],
            config_error: None,
            binary_error: None,
        });
        a
    }

    fn render(a: &App, w: u16, h: u16) -> String {
        let mut t = Terminal::new(TestBackend::new(w, h)).unwrap();
        t.draw(|f| draw(f, a)).unwrap();
        let buf = t.backend().buffer();
        (0..h).map(|y| (0..w).map(|x| buf[(x, y)].symbol()).collect::<String>().trim_end().to_owned()).collect::<Vec<_>>().join("\n")
    }

    fn sample() -> App {
        app(vec![
            browser(
                "brave",
                Manifest::Missing,
                vec![
                    profile(0, "Personal", "me@example.com", Ext::On { ours: true }, true),
                    profile(1, "Work", "", Ext::Missing, false),
                    profile(2, "Side", "", Ext::Missing, false),
                ],
            ),
            browser("chromium", Manifest::Ok, vec![profile(0, "Person 1", "", Ext::Missing, false)]),
        ])
    }

    /// Two agents (one with abu added) found in a temporary home.
    fn with_agents(a: &mut App, home: &Path) {
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::create_dir_all(home.join(".gemini/antigravity-cli")).unwrap();
        std::fs::create_dir_all(home.join(".gemini/config")).unwrap();
        std::fs::write(home.join(".gemini/config/mcp_config.json"), r#"{"mcpServers": {"abu": {"command": "/opt/abu", "args": ["mcp"]}}}"#).unwrap();
        a.me = Ok(PathBuf::from("/opt/abu"));
        a.scan.as_mut().unwrap().agents = agents::scan(home, std::ffi::OsStr::new(""), Path::new("/opt/abu"));
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("abu-tui-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn press(a: &mut App, c: KeyCode) -> Flow {
        a.key(KeyEvent::from(c))
    }

    #[test]
    fn readable_at_80x24_and_60x20() {
        let mut a = sample();
        with_agents(&mut a, &tmp("look"));
        let big = render(&a, 80, 24);
        for s in ["abu setup", "Brave connected · 1 agent added", "Browsers", "› Brave", "Set up", "Chromium", "Agents", "Codex", "Not added",
                  "Antigravity CLI", "Added", "Files", "Uploads", "Downloads", "Brave can't start abu yet", "Connected in Personal",
                  "Next: let Brave start abu", "Enter let it start abu", "q quit"] {
            assert!(big.contains(s), "{s} missing in\n{big}");
        }
        let small = render(&a, 60, 20);
        for s in ["Brave", "Set up", "can't start abu", "q quit"] {
            assert!(small.contains(s), "{s} missing in\n{small}");
        }
        println!("{big}\n\n{small}");
        // Each row: its own details and keys.
        press(&mut a, KeyCode::Down);
        let out = render(&a, 80, 24);
        assert!(out.contains("Next: add the extension in Person 1") && out.contains("Chrome Web Store") && !out.contains("https://") && out.contains("Enter open setup page"), "{out}");
        println!("{out}");
        press(&mut a, KeyCode::Down);
        let out = render(&a, 80, 24);
        assert!(out.contains("abu isn't in Codex's MCP servers") && out.contains("Enter add abu") && !out.contains("x remove"), "{out}");
        press(&mut a, KeyCode::Down);
        let out = render(&a, 80, 24);
        assert!(out.contains("abu is in Antigravity CLI's MCP servers") && out.contains("x remove") && !out.contains("Enter"), "{out}");
        press(&mut a, KeyCode::Down);
        let out = render(&a, 80, 24);
        assert!(out.contains("● Downloads folder") && out.contains("○ Full access") && out.contains("←→ change"), "{out}");
        println!("{out}");
    }

    #[test]
    fn tiny_terminals_do_not_panic() {
        let mut a = sample();
        with_agents(&mut a, &tmp("tiny"));
        a.note = Some((Tone::Warn, "x".repeat(300), Instant::now()));
        for (w, h) in [(20, 5), (1, 1), (0, 0), (5, 30), (200, 3), (71, 10), (72, 10)] {
            for i in 0..5 {
                a.sel = i;
                render(&a, w, h);
                a.help = true;
                render(&a, w, h);
                a.help = false;
            }
        }
        assert!(render(&a, 20, 5).contains("abu setup"));
    }

    #[test]
    fn worst_case_data() {
        let long = "Aleksandra-Wilhelmina Wolfeschlegelsteinhausenbergerdorff ".repeat(2);
        let email = format!("{}@a-really-long-domain-name-for-testing.example.com", "x".repeat(70));
        let mut profiles: Vec<ProfileState> = (0..12).map(|i| profile(i, &long, &email, Ext::Missing, false)).collect();
        profiles[3].connected = true;
        profiles[3].file_access = Some(false);
        let mut b = browser("edge", Manifest::Elsewhere(format!("/opt/{}/abu", "deep/".repeat(30))), profiles);
        b.user_data_dir = PathBuf::from(format!("/home/me/{}", "very-long-folder/".repeat(10)));
        let mut a = app(vec![b, browser("vivaldi", Manifest::Unreadable("permission denied".into()), vec![])]);
        a.scan.as_mut().unwrap().uploads = Some(Uploads::Custom);
        a.scan.as_mut().unwrap().upload_dirs = (0..20).map(|i| format!("/home/me/folder-{i}")).collect();
        for sel in 0..3 {
            a.sel = sel;
            for (w, h) in [(80, 24), (60, 20), (100, 40), (40, 12)] {
                let out = render(&a, w, h);
                assert!(out.lines().all(|l| l.chars().count() <= w as usize));
                assert!(out.contains("Microsoft Edge"));
            }
        }
        a.sel = 0;
        let out = render(&a, 80, 24);
        assert!(out.contains("Fix") && out.contains("replace the host entry"), "{out}");
        // The 12 profiles are all there to scroll to.
        for _ in 0..10 {
            press(&mut a, KeyCode::PageDown);
            render(&a, 80, 24);
        }
        assert!(a.max_scroll.get() > 0 && a.scroll == a.max_scroll.get());
        let end = render(&a, 80, 24);
        assert!(end.contains("Connected") && end.contains("Profiles (12)"), "{end}");
        assert_eq!(end.split("Profiles (12)").nth(1).unwrap().matches("Aleksandra").count(), 12, "{end}");
        a.sel = 2;
        assert!(render(&a, 100, 30).contains("● Your folders"));
    }

    #[test]
    fn config_problems_are_shown_with_their_fix() {
        let mut a = sample();
        a.scan.as_mut().unwrap().config_error = Some("/home/me/.config/abu/config.toml: unknown field `blok`".into());
        a.scan.as_mut().unwrap().uploads = None;
        let out = render(&a, 100, 40);
        assert!(out.contains("Config problem: /home/me/.config/abu/config.toml: unknown field") && out.contains("Fix that file"), "{out}");
        a.sel = 2;
        let out = render(&a, 100, 40);
        assert!(out.contains("Config error") && out.contains("can't be changed here"), "{out}");
        assert_eq!(press(&mut a, KeyCode::Right), Flow::Stay);
    }

    #[test]
    fn replacing_another_programs_entry_needs_the_same_entry_still_there() {
        let d = tmp("confirm");
        let (hosts, me) = (d.join("NativeMessagingHosts"), d.join("abu"));
        std::fs::create_dir(&hosts).unwrap();
        std::fs::set_permissions(&hosts, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let m = hosts.join("dev.auren.abu.json");
        let entry = |path: &str| serde_json::json!({"name": "dev.auren.abu", "path": path, "type": "stdio"}).to_string();
        let mut a = sample();
        a.me = Ok(me.clone());
        a.scan.as_mut().unwrap().ext_dir = d.join("ext");
        a.scan.as_mut().unwrap().browsers[0].manifest_path = m.clone();
        a.scan.as_mut().unwrap().browsers[0].manifest = Manifest::Elsewhere("/opt/other/abu".into());

        // Declined: untouched.
        std::fs::write(&m, entry("/opt/other/abu")).unwrap();
        press(&mut a, KeyCode::Enter);
        assert!(a.confirm.is_some() && render(&a, 80, 24).contains("Replace it with this abu? (y/n)"));
        press(&mut a, KeyCode::Char('n'));
        assert_eq!(std::fs::read_to_string(&m).unwrap(), entry("/opt/other/abu"));

        // Changed while the question was open: cancelled.
        press(&mut a, KeyCode::Enter);
        std::fs::write(&m, entry("/opt/third/abu")).unwrap();
        press(&mut a, KeyCode::Char('y'));
        assert_eq!(std::fs::read_to_string(&m).unwrap(), entry("/opt/third/abu"));
        assert!(a.note.as_ref().unwrap().1.contains("changed while you were deciding"));

        // Unchanged: replaced.
        a.scan.as_mut().unwrap().browsers[0].manifest = Manifest::Elsewhere("/opt/third/abu".into());
        press(&mut a, KeyCode::Enter);
        assert_eq!(press(&mut a, KeyCode::Char('y')), Flow::Rescan);
        assert_eq!(setup::manifest_state(&m, &me), Manifest::Ok);
    }

    #[test]
    fn enter_registers_and_unpacks() {
        let d = tmp("register");
        let hosts = d.join("NativeMessagingHosts");
        std::fs::create_dir(&hosts).unwrap();
        std::fs::set_permissions(&hosts, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let mut a = sample();
        a.me = Ok(d.join("abu"));
        a.scan.as_mut().unwrap().ext_dir = d.join("data/abu/extension");
        a.scan.as_mut().unwrap().browsers[0].manifest_path = hosts.join("dev.auren.abu.json");
        assert_eq!(press(&mut a, KeyCode::Enter), Flow::Rescan);
        assert_eq!(setup::manifest_state(&hosts.join("dev.auren.abu.json"), &d.join("abu")), Manifest::Ok);
        assert!(d.join("data/abu/extension/manifest.json").is_file());
        assert!(a.note.as_ref().unwrap().1.contains("can start abu now"), "{:?}", a.note);
    }

    #[test]
    fn agents_are_added_and_removed() {
        let home = tmp("agents");
        let mut a = sample();
        with_agents(&mut a, &home);
        a.sel = 2; // Codex
        assert_eq!(press(&mut a, KeyCode::Enter), Flow::Rescan);
        assert!(std::fs::read_to_string(home.join(".codex/config.toml")).unwrap().contains("[mcp_servers.abu]\ncommand = \"/opt/abu\""));
        a.sel = 3; // Antigravity, added
        assert_eq!(press(&mut a, KeyCode::Enter), Flow::Stay);
        assert_eq!(press(&mut a, KeyCode::Char('x')), Flow::Rescan);
        assert!(!std::fs::read_to_string(home.join(".gemini/config/mcp_config.json")).unwrap().contains("abu"));
    }

    #[test]
    fn empty_and_loading_states() {
        let out = render(&app(vec![]), 80, 24);
        assert!(out.contains("None found") && out.contains("No Chromium browser found") && out.contains("Uploads"), "{out}");
        render(&app(vec![]), 20, 5);
        let mut a = App::new();
        assert!(render(&a, 60, 20).contains("Looking for"));
        assert_eq!(press(&mut a, KeyCode::Enter), Flow::Stay);
    }

    #[test]
    fn unsupported_and_all_good() {
        let mut b = browser("chrome", Manifest::Missing, vec![]);
        b.unsupported = setup::unsupported_reason(b.kind, Some(Path::new("/var/lib/flatpak/exports/bin/x")), Path::new("/home/me"), Path::new("/"));
        let out = render(&app(vec![b]), 80, 24);
        assert!(out.contains("Flatpak build") && out.contains("Unsupported"), "{out}");
        let good = app(vec![browser("brave", Manifest::Ok, vec![profile(0, "Me", "", Ext::On { ours: true }, true)])]);
        let out = render(&good, 80, 24);
        assert!(out.contains("Connected in Me") && !out.contains("Next:") && !out.contains("Enter"), "{out}");
    }

    #[test]
    fn both_copies_of_the_extension_on_show_in_the_row_and_the_panel() {
        let mut twin = profile(0, "Me", "", Ext::Store, true);
        twin.twin = true;
        let out = render(&app(vec![browser("brave", Manifest::Ok, vec![twin, profile(1, "Work", "", Ext::Store, true)])]), 100, 30);
        assert!(out.contains("Both copies on"), "{out}");
        assert!(out.contains("Both copies of the extension are on in Me: only one can connect"), "{out}");
        assert!(out.contains("Turn off or remove the unpacked one"), "{out}");
        assert_eq!(out.matches("Both copies on").count(), 1, "only the profile that has both: {out}");
        let ok = render(&app(vec![browser("brave", Manifest::Ok, vec![profile(0, "Me", "", Ext::Store, true)])]), 100, 30);
        assert!(!ok.contains("Both copies"), "{ok}");
    }

    #[test]
    fn keys() {
        let mut a = sample();
        press(&mut a, KeyCode::Char('j'));
        assert!(render(&a, 80, 24).contains("› Chromium"));
        press(&mut a, KeyCode::Char('j'));
        press(&mut a, KeyCode::Char('j'));
        assert_eq!(a.sel, 2);
        press(&mut a, KeyCode::Up);
        assert_eq!(a.sel, 1);
        press(&mut a, KeyCode::Char('?'));
        assert!(render(&a, 80, 24).contains("abu setup agent claude"));
        assert!(press(&mut a, KeyCode::Char('q')) == Flow::Stay && !a.help);
        assert!(press(&mut a, KeyCode::Char('q')) == Flow::Quit);
    }
}
