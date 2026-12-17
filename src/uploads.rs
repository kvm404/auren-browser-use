//! Uploads without the browser's file access. A store install has no "Allow access to file URLs" switch, and
//! without it the browser refuses to read a file from a path. So the host opens the files the client named, and
//! the extension reads them from it, a piece at a time, and builds them in the page (docs/protocol.md, "Uploads").

use base64::Engine;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The API (setup.rs) from which an extension can build files out of what the host sends.
pub const BYTES_API: u32 = 2;
/// One piece. Its base64 and the envelope stay well under the browser's 1 MiB limit for messages from abu.
pub const CHUNK: usize = 256 * 1024;
/// All the files of one upload together, and how many files there may be.
pub const LIMIT: u64 = 32 * 1024 * 1024;
pub const MAX_FILES: usize = 16;
/// Uploads being read at once, in all.
const MAX_STAGED: usize = 8;
/// An upload nobody has read from for this long is dropped: its extension is gone or gave up.
const IDLE: Duration = Duration::from_secs(60);

/// A file the client named, opened and checked. The host reads from this handle only, so the file can't be
/// swapped for another between the checks and the reading.
pub struct Opened {
    pub path: String,
    file: fs::File,
    size: u64,
    /// What the file looked like when it was opened: if that differs at the end, it changed under us.
    stamp: Stamp,
}

/// Size, modification time and status-change time. The last one moves with every write and can't be set back, so
/// a rewrite that keeps the size and restores the modification time still shows.
#[derive(Clone, Copy, PartialEq)]
struct Stamp {
    len: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
}

fn stamp(m: &fs::Metadata) -> Stamp {
    Stamp { len: m.len(), mtime: (m.mtime(), m.mtime_nsec()), ctime: (m.ctime(), m.ctime_nsec()) }
}

impl Opened {
    /// Opens `real` (already resolved, and inside the folders allowed) without following a link or waiting on a
    /// pipe, and shows that it is a regular file.
    pub fn open(real: &Path) -> Result<Opened, String> {
        let file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(real)
            .map_err(|_| "a file to upload can't be opened".to_owned())?;
        let m = file.metadata().map_err(|_| "a file to upload can't be read".to_owned())?;
        if !m.is_file() {
            return Err("only files can be uploaded".into());
        }
        Ok(Opened { path: real.to_string_lossy().into_owned(), file, size: m.len(), stamp: stamp(&m) })
    }

    /// Where the file held really is: a folder above `real` swapped for a link between resolving and opening
    /// shows here. None where the system can't say.
    #[cfg(target_os = "linux")]
    pub fn real_path(&self) -> Option<std::path::PathBuf> {
        use std::os::fd::AsRawFd;
        fs::read_link(format!("/proc/self/fd/{}", self.file.as_raw_fd())).ok()
    }

    #[cfg(not(target_os = "linux"))]
    pub fn real_path(&self) -> Option<std::path::PathBuf> {
        None
    }

    /// Whether `real` still names the file this holds: call it after the path checks, so they were about this file.
    pub fn is_at(&self, real: &Path) -> bool {
        let (Ok(here), Ok(there)) = (self.file.metadata(), fs::metadata(real)) else { return false };
        (here.dev(), here.ino()) == (there.dev(), there.ino())
    }

    fn name(&self) -> String {
        Path::new(&self.path).file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned())
    }

    fn modified_ms(&self) -> i64 {
        self.stamp.mtime.0 * 1000 + self.stamp.mtime.1 / 1_000_000
    }
}

/// What the extension is told about the upload: the files, and the token to read them with when they fit.
pub fn plan(files: &[Opened], token: Option<&str>) -> Value {
    let list: Vec<Value> = files
        .iter()
        .map(|f| {
            let name = f.name();
            json!({"type": mime_of(&name), "name": name, "size": f.size, "modified": f.modified_ms()})
        })
        .collect();
    let mut p = json!({"files": list, "limit": LIMIT, "max_files": MAX_FILES, "chunk": CHUNK});
    if let Some(t) = token {
        p["token"] = json!(t);
    }
    p
}

/// Whether the files may travel through the extension: few enough, small enough.
pub fn fits(files: &[Opened]) -> bool {
    files.len() <= MAX_FILES && files.iter().map(|f| f.size).sum::<u64>() <= LIMIT
}

struct Staged {
    client: u64,
    files: Vec<Opened>,
    touched: Instant,
}

/// The uploads the extension may read from, by token.
#[derive(Default)]
pub struct Stages(Mutex<HashMap<String, Staged>>);

impl Stages {
    /// Makes the files readable by their token. False if too many uploads are being read already.
    pub fn add(&self, client: u64, token: &str, files: Vec<Opened>) -> bool {
        let mut m = self.0.lock().unwrap();
        if m.len() >= MAX_STAGED {
            return false;
        }
        m.insert(token.to_owned(), Staged { client, files, touched: Instant::now() });
        true
    }

    /// The upload is over (the extension answered the request, or it was never going to).
    pub fn remove(&self, token: &str) {
        self.0.lock().unwrap().remove(token);
    }

    /// A client went away: its uploads stop being readable, and the extension's next read says so.
    pub fn drop_client(&self, client: u64) {
        self.0.lock().unwrap().retain(|_, s| s.client != client);
    }

    pub fn sweep(&self) {
        self.0.lock().unwrap().retain(|_, s| s.touched.elapsed() < IDLE);
    }

    /// `upload.read` `{token, file, offset}` → `{data, eof}`: the next piece of one file, in base64. The reading
    /// is on a copy of the handle and outside the lock, so a slow disk holds up nothing else.
    pub fn read(&self, params: &Value) -> Result<Value, (&'static str, String)> {
        let token = params.get("token").and_then(Value::as_str).unwrap_or_default();
        let (Some(index), Some(offset)) = (params.get("file").and_then(Value::as_u64), params.get("offset").and_then(Value::as_u64)) else {
            return Err(("bad_request", "upload.read needs token, file and offset".into()));
        };
        let (file, size, first) = {
            let mut m = self.0.lock().unwrap();
            if m.get(token).is_some_and(|s| s.touched.elapsed() >= IDLE) {
                m.remove(token); // idle too long: the sweep may not have run yet
            }
            let Some(s) = m.get_mut(token) else {
                return Err(("upload_denied", "that upload is over (cancelled, answered or timed out)".into()));
            };
            s.touched = Instant::now();
            let Some(f) = usize::try_from(index).ok().and_then(|i| s.files.get(i)) else {
                return Err(("bad_request", "no such file in that upload".into()));
            };
            (f.file.try_clone().map_err(|_| ("internal", "can't read the file".to_owned()))?, f.size, f.stamp)
        };
        if offset > size {
            return Err(("bad_request", "offset is past the end of the file".into()));
        }
        let n = (size - offset).min(CHUNK as u64) as usize;
        let mut buf = vec![0u8; n];
        file.read_exact_at(&mut buf, offset).map_err(|_| ("upload_denied", "the file changed while it was uploaded".to_owned()))?;
        let eof = offset + n as u64 >= size;
        if eof && file.metadata().map(|m| stamp(&m)).ok() != Some(first) {
            return Err(("upload_denied", "the file changed while it was uploaded".into()));
        }
        Ok(json!({"data": base64::engine::general_purpose::STANDARD.encode(&buf), "eof": eof}))
    }
}

/// The type a browser would give a file by its name; empty when it doesn't know (what the browser itself says then).
pub fn mime_of(name: &str) -> &'static str {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase());
    match ext.as_deref() {
        Some("txt" | "log") => "text/plain",
        Some("csv") => "text/csv",
        Some("md") => "text/markdown",
        Some("html" | "htm") => "text/html",
        Some("json") => "application/json",
        Some("xml") => "application/xml",
        Some("pdf") => "application/pdf",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("zip") => "application/zip",
        Some("gz") => "application/gzip",
        Some("doc") => "application/msword",
        Some("docx") => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        Some("xls") => "application/vnd.ms-excel",
        Some("xlsx") => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        Some("ppt") => "application/vnd.ms-powerpoint",
        Some("pptx") => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("abu-uploads-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn staged(files: Vec<Opened>) -> (Stages, String) {
        let s = Stages::default();
        assert!(s.add(1, "tok", files));
        (s, "tok".into())
    }

    fn read(s: &Stages, token: &str, file: u64, offset: u64) -> Result<Value, (&'static str, String)> {
        s.read(&json!({"token": token, "file": file, "offset": offset}))
    }

    #[test]
    fn a_file_is_read_in_pieces_and_ends_at_eof() {
        let d = tmp("pieces");
        let data: Vec<u8> = (0..CHUNK * 2 + 100).map(|i| (i % 251) as u8).collect();
        fs::write(d.join("a.bin"), &data).unwrap();
        let (s, t) = staged(vec![Opened::open(&d.join("a.bin")).unwrap()]);
        let mut got = Vec::new();
        let mut offset = 0;
        loop {
            let r = read(&s, &t, 0, offset).unwrap();
            let piece = base64::engine::general_purpose::STANDARD.decode(r["data"].as_str().unwrap()).unwrap();
            offset += piece.len() as u64;
            got.extend(piece);
            if r["eof"] == true {
                break;
            }
        }
        assert_eq!(got, data);
        assert_eq!(offset, data.len() as u64);
    }

    #[test]
    fn an_empty_file_is_one_empty_piece() {
        let d = tmp("empty");
        fs::write(d.join("e.txt"), b"").unwrap();
        let (s, t) = staged(vec![Opened::open(&d.join("e.txt")).unwrap()]);
        let r = read(&s, &t, 0, 0).unwrap();
        assert_eq!((r["data"].as_str(), r["eof"].as_bool()), (Some(""), Some(true)));
    }

    #[test]
    fn only_regular_files_open_and_a_link_is_not_followed() {
        let d = tmp("kinds");
        fs::write(d.join("f"), b"x").unwrap();
        std::os::unix::fs::symlink(d.join("f"), d.join("link")).unwrap();
        assert!(Opened::open(&d.join("f")).is_ok());
        assert!(Opened::open(&d.join("link")).is_err(), "a link isn't followed");
        assert!(Opened::open(&d).is_err(), "a folder isn't a file");
        let fifo = d.join("fifo");
        assert_eq!(unsafe { libc::mkfifo(std::ffi::CString::new(fifo.to_str().unwrap()).unwrap().as_ptr(), 0o600) }, 0);
        assert!(Opened::open(&fifo).is_err(), "a pipe isn't a file, and opening it doesn't wait");
        assert!(Opened::open(&d.join("missing")).is_err());
    }

    #[test]
    fn the_handle_is_checked_against_the_path_it_was_found_at() {
        let d = tmp("swap");
        fs::write(d.join("f"), b"one").unwrap();
        let o = Opened::open(&d.join("f")).unwrap();
        assert!(o.is_at(&d.join("f")));
        fs::rename(d.join("f"), d.join("old")).unwrap();
        fs::write(d.join("f"), b"two").unwrap();
        assert!(!o.is_at(&d.join("f")), "another file now has that name");
    }

    #[test]
    fn a_file_that_changes_while_it_is_read_is_refused_at_the_end() {
        let d = tmp("changed");
        fs::write(d.join("f"), b"hello").unwrap();
        let (s, t) = staged(vec![Opened::open(&d.join("f")).unwrap()]);
        fs::OpenOptions::new().append(true).open(d.join("f")).unwrap().write_all(b" world").unwrap();
        let e = read(&s, &t, 0, 0).unwrap_err();
        assert_eq!(e.0, "upload_denied", "{e:?}");
    }

    #[test]
    fn a_rewrite_that_keeps_the_size_and_restores_the_date_still_shows() {
        let d = tmp("restored");
        fs::write(d.join("f"), b"hello").unwrap();
        let before = fs::metadata(d.join("f")).unwrap().modified().unwrap();
        let (s, t) = staged(vec![Opened::open(&d.join("f")).unwrap()]);
        std::thread::sleep(Duration::from_millis(20));
        let f = fs::OpenOptions::new().write(true).open(d.join("f")).unwrap();
        f.write_all_at(b"HELLO", 0).unwrap();
        f.set_modified(before).unwrap();
        assert_eq!(read(&s, &t, 0, 0).unwrap_err().0, "upload_denied", "the status-change time moved");
    }

    #[test]
    fn what_was_opened_says_where_it_really_is() {
        let d = tmp("where");
        fs::create_dir(d.join("sub")).unwrap();
        fs::write(d.join("sub/f"), b"x").unwrap();
        let real = fs::canonicalize(d.join("sub/f")).unwrap();
        assert_eq!(Opened::open(&real).unwrap().real_path().as_deref(), Some(real.as_path()));
        // a folder above swapped for a link after the name was resolved: the open lands elsewhere, and says so
        let elsewhere = tmp("elsewhere");
        fs::write(elsewhere.join("f"), b"secret").unwrap();
        let o = Opened::open(&real).unwrap();
        fs::rename(d.join("sub"), d.join("gone")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, d.join("sub")).unwrap();
        let swapped = Opened::open(&real).unwrap();
        assert_eq!(o.real_path().as_deref(), Some(fs::canonicalize(d.join("gone/f")).unwrap().as_path()));
        assert_eq!(swapped.real_path().as_deref(), Some(fs::canonicalize(elsewhere.join("f")).unwrap().as_path()));
        assert_ne!(swapped.real_path().as_deref(), Some(real.as_path()));
    }

    #[test]
    fn a_stage_ends_with_its_request_its_client_or_its_idleness() {
        let d = tmp("ends");
        fs::write(d.join("f"), b"x").unwrap();
        let open = || Opened::open(&d.join("f")).unwrap();
        let s = Stages::default();
        assert!(s.add(1, "a", vec![open()]) && s.add(2, "b", vec![open()]));
        s.remove("a");
        assert_eq!(read(&s, "a", 0, 0).unwrap_err().0, "upload_denied");
        s.drop_client(2);
        assert_eq!(read(&s, "b", 0, 0).unwrap_err().0, "upload_denied");
        assert!(s.add(1, "c", vec![open()]));
        s.0.lock().unwrap().get_mut("c").unwrap().touched = Instant::now() - IDLE - Duration::from_secs(1);
        s.sweep();
        assert_eq!(read(&s, "c", 0, 0).unwrap_err().0, "upload_denied");
        // idle too long and not swept yet: reading doesn't bring it back
        assert!(s.add(1, "late", vec![open()]));
        s.0.lock().unwrap().get_mut("late").unwrap().touched = Instant::now() - IDLE - Duration::from_secs(1);
        assert_eq!(read(&s, "late", 0, 0).unwrap_err().0, "upload_denied");
        assert_eq!(read(&s, "late", 0, 0).unwrap_err().0, "upload_denied");
        for i in 0..MAX_STAGED {
            assert!(s.add(1, &format!("t{i}"), vec![open()]));
        }
        assert!(!s.add(1, "one too many", vec![open()]));
    }

    #[test]
    fn bad_reads_are_refused() {
        let d = tmp("bad");
        fs::write(d.join("f"), b"abc").unwrap();
        let (s, t) = staged(vec![Opened::open(&d.join("f")).unwrap()]);
        assert_eq!(read(&s, &t, 1, 0).unwrap_err().0, "bad_request");
        assert_eq!(read(&s, &t, 0, 4).unwrap_err().0, "bad_request");
        assert_eq!(s.read(&json!({"token": t})).unwrap_err().0, "bad_request");
        assert_eq!(read(&s, "nope", 0, 0).unwrap_err().0, "upload_denied");
    }

    #[test]
    fn the_plan_names_the_files_and_hands_out_the_token_only_when_they_fit() {
        let d = tmp("plan");
        fs::write(d.join("Report.PDF"), b"x").unwrap();
        let files = vec![Opened::open(&d.join("Report.PDF")).unwrap()];
        assert!(fits(&files));
        let p = plan(&files, Some("t"));
        assert_eq!((p["token"].as_str(), p["files"][0]["name"].as_str(), p["files"][0]["type"].as_str(), p["files"][0]["size"].as_u64()), (Some("t"), Some("Report.PDF"), Some("application/pdf"), Some(1)));
        assert!(plan(&files, None).get("token").is_none());
        assert_eq!(mime_of("noext"), "");
        assert_eq!(mime_of("a.unknownthing"), "");
    }
}
