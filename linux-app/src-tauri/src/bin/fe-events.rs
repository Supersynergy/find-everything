//! Linux counterpart of `app/FileEvents.swift`: same stdin config and NDJSON output, backed by inotify.
//! inotify keeps no history, so on start every folder changed since the saved cursor is re-scanned.
use inotify::{EventMask, Inotify, WatchDescriptor, WatchMask};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::CString;
use std::io::{Read, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

// FSEvents flag values understood by src/live.ts.
const MUST_SCAN: u32 = 1;
const KERNEL_DROPPED: u32 = 4;
const ROOT_CHANGED: u32 = 32;
const CREATED: u32 = 0x100;
const REMOVED: u32 = 0x200;
const META: u32 = 0x400;
const RENAMED: u32 = 0x800;
const MODIFIED: u32 = 0x1000;
const IS_FILE: u32 = 0x10000;
const IS_DIR: u32 = 0x20000;
const CATCH_UP_LIMIT: usize = 2000;

#[derive(Deserialize)]
struct Target {
    name: String,
    paths: Vec<String>,
    since: f64,
}
#[derive(Deserialize)]
struct Root {
    path: String,
    since: f64,
    cursor: Option<String>,
    targets: Option<Vec<Target>>,
    excludes: Option<Vec<String>>,
}
#[derive(Deserialize)]
struct Config {
    roots: Vec<Root>,
}

fn emit(value: Value) {
    let out = std::io::stdout();
    let mut out = out.lock();
    if writeln!(out, "{value}").and_then(|_| out.flush()).is_err() {
        std::process::exit(0); // the owning service is gone
    }
}
fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}
fn matches(pattern: &str, name: &str) -> bool {
    match (CString::new(pattern), CString::new(name)) {
        (Ok(p), Ok(n)) => unsafe { libc::fnmatch(p.as_ptr(), n.as_ptr(), 0) == 0 },
        _ => false,
    }
}
const VIRTUAL: [&str; 5] = ["/proc", "/sys", "/dev", "/run", "/snap"];

struct Watcher {
    inotify: Inotify,
    // The kernel returns the same descriptor for an inode across overlapping roots.
    dirs: HashMap<WatchDescriptor, Vec<(usize, PathBuf)>>,
    roots: Vec<Root>,
    uuids: Vec<String>,
    limited: Vec<bool>,
}

impl Watcher {
    fn excluded(&self, root: usize, name: &str) -> bool {
        self.roots[root].excludes.as_deref().unwrap_or(&[]).iter().any(|p| matches(p, name))
    }
    /// Watches `dir` and its subfolders. `changed` collects topmost folders modified after `since`.
    fn watch(&mut self, root: usize, dir: &Path, since: Option<f64>, changed: &mut Vec<PathBuf>) {
        let mask = WatchMask::CREATE
            | WatchMask::DELETE
            | WatchMask::MOVED_FROM
            | WatchMask::MOVED_TO
            | WatchMask::CLOSE_WRITE
            | WatchMask::ATTRIB
            | WatchMask::DELETE_SELF
            | WatchMask::MOVE_SELF
            | WatchMask::ONLYDIR
            | WatchMask::DONT_FOLLOW;
        let mut stack = vec![(dir.to_path_buf(), since)];
        while let Some((dir, since)) = stack.pop() {
            match self.inotify.watches().add(&dir, mask) {
                Ok(wd) => {
                    let memberships = self.dirs.entry(wd).or_default();
                    if !memberships.iter().any(|(r, p)| *r == root && *p == dir) {
                        memberships.push((root, dir.clone()));
                    }
                }
                Err(e) if e.raw_os_error() == Some(libc::ENOSPC) => {
                    if !self.limited[root] {
                        self.limited[root] = true;
                        emit(json!({"root": self.roots[root].path, "uuid": self.uuids[root],
                          "gap": "inotify watch limit reached; raise fs.inotify.max_user_watches or watch fewer folders"}));
                    }
                    return;
                }
                Err(_) => continue,
            }
            let mut since = since;
            if let (Some(t), Ok(meta)) = (since, std::fs::symlink_metadata(&dir)) {
                if meta.mtime() as f64 >= t {
                    changed.push(dir.clone());
                    since = None; // its rescan covers everything below
                }
            }
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                let Ok(kind) = entry.file_type() else { continue };
                if !kind.is_dir() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                let path = entry.path();
                if self.excluded(root, &name) || VIRTUAL.iter().any(|v| path == Path::new(v)) {
                    continue;
                }
                stack.push((path, since));
            }
        }
    }
    fn scopes(&self, root: usize, path: &str) -> Vec<String> {
        self.roots[root]
            .targets
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .filter(|t| t.paths.iter().any(|p| Path::new(path).starts_with(p)))
            .map(|t| t.name.clone())
            .collect()
    }
    fn event(&self, root: usize, path: &Path, flags: u32) -> Option<Value> {
        let path = path.to_str()?;
        let scopes = self.scopes(root, path);
        let has_targets = self.roots[root].targets.as_deref().is_some_and(|t| !t.is_empty());
        if has_targets && scopes.is_empty() {
            return None;
        }
        Some(json!({"path": path, "flags": flags, "scopes": scopes}))
    }
    fn send(&self, root: usize, events: &[Value]) {
        for batch in events.chunks(128) {
            emit(json!({"root": self.roots[root].path, "uuid": self.uuids[root], "cursor": now().to_string(), "events": batch}));
        }
    }
}

fn run() -> Result<(), String> {
    let mut input = Vec::new();
    std::io::stdin().take(131073).read_to_end(&mut input).map_err(|e| e.to_string())?;
    if input.len() > 131072 {
        return Err("config too large".into());
    }
    let config: Config = serde_json::from_slice(&input).map_err(|e| e.to_string())?;
    if config.roots.is_empty() || config.roots.len() > 64 {
        return Err("invalid root count".into());
    }
    let count = config.roots.len();
    let mut w = Watcher {
        inotify: Inotify::init().map_err(|e| e.to_string())?,
        dirs: HashMap::new(),
        roots: config.roots,
        uuids: vec![String::new(); count],
        limited: vec![false; count],
    };
    let mut watching = false;
    for root in 0..count {
        let path = PathBuf::from(&w.roots[root].path);
        let Ok(meta) = std::fs::metadata(&path) else {
            emit(json!({"root": w.roots[root].path, "gap": "Root cannot be opened"}));
            continue;
        };
        w.uuids[root] = format!("inotify-{}", meta.dev());
        let since = w.roots[root]
            .cursor
            .as_deref()
            .and_then(|c| c.parse::<f64>().ok())
            .unwrap_or(w.roots[root].since)
            .min(w.roots[root].targets.as_deref().unwrap_or(&[]).iter().map(|t| t.since).fold(f64::MAX, f64::max));
        let mut changed = Vec::new();
        let started = now();
        w.watch(root, &path, Some(since.floor()), &mut changed);
        watching = true;
        emit(json!({"root": w.roots[root].path, "uuid": w.uuids[root], "ready": true}));
        if changed.len() > CATCH_UP_LIMIT {
            emit(json!({"root": w.roots[root].path, "uuid": w.uuids[root], "cursor": started.to_string(),
              "gap": "Too many folders changed while not watching; explicit reconciliation required"}));
        } else {
            let events: Vec<Value> = changed.iter().filter_map(|d| w.event(root, d, MUST_SCAN | IS_DIR)).collect();
            w.send(root, &events);
        }
    }
    if !watching {
        std::process::exit(1);
    }
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let events: Vec<(WatchDescriptor, EventMask, Option<String>)> = w
            .inotify
            .read_events_blocking(&mut buffer)
            .map_err(|e| e.to_string())?
            .map(|e| (e.wd, e.mask, e.name.map(|n| n.to_string_lossy().into_owned())))
            .collect();
        let mut batches: Vec<Vec<Value>> = vec![Vec::new(); count];
        for (wd, mask, name) in events {
            if mask.contains(EventMask::Q_OVERFLOW) {
                for (root, batch) in batches.iter_mut().enumerate() {
                    let p = PathBuf::from(&w.roots[root].path);
                    batch.extend(w.event(root, &p, KERNEL_DROPPED));
                }
                continue;
            }
            if mask.contains(EventMask::IGNORED) {
                w.dirs.remove(&wd);
                continue;
            }
            let Some(memberships) = w.dirs.get(&wd).cloned() else { continue };
            let is_dir = mask.contains(EventMask::ISDIR);
            let mut flags = if is_dir { IS_DIR } else { IS_FILE };
            if mask.contains(EventMask::CREATE) {
                flags |= CREATED;
            }
            if mask.contains(EventMask::DELETE) {
                flags |= REMOVED;
            }
            if mask.intersects(EventMask::MOVED_FROM | EventMask::MOVED_TO) {
                flags |= RENAMED;
            }
            if mask.contains(EventMask::CLOSE_WRITE) {
                flags |= MODIFIED;
            }
            if mask.contains(EventMask::ATTRIB) {
                flags |= META;
            }
            for (root, dir) in memberships {
                let Some(name) = name.as_deref() else {
                    if mask.intersects(EventMask::DELETE_SELF | EventMask::MOVE_SELF) && dir == Path::new(&w.roots[root].path) {
                        batches[root].extend(w.event(root, &dir, ROOT_CHANGED));
                    }
                    continue;
                };
                if is_dir && w.excluded(root, name) {
                    continue;
                }
                let path = dir.join(name);
                if is_dir && mask.contains(EventMask::MOVED_FROM) {
                    // A moved-away folder keeps its watch. Detach this root, preserving other owners.
                    let mut unused = Vec::new();
                    w.dirs.retain(|wd, owners| {
                        owners.retain(|(r, p)| *r != root || !p.starts_with(&path));
                        if owners.is_empty() {
                            unused.push(wd.clone());
                            false
                        } else {
                            true
                        }
                    });
                    for wd in unused {
                        let _ = w.inotify.watches().remove(wd);
                    }
                }
                if is_dir && mask.intersects(EventMask::CREATE | EventMask::MOVED_TO) {
                    w.watch(root, &path, None, &mut Vec::new());
                }
                batches[root].extend(w.event(root, &path, flags));
            }
        }
        for (root, batch) in batches.iter().enumerate() {
            w.send(root, batch);
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args == ["--capabilities"] {
        println!("{{}}"); // the process guardian stays in `fe` itself on Linux
        return;
    }
    if let Err(e) = run() {
        eprintln!("fe-events: {e}");
        std::process::exit(1);
    }
}
