//! Window shell for Find Everything on Linux. Search and indexing stay in the `fe` CLI;
//! this process only does what a webview cannot: processes, files, clipboard, window, tray.
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, UNIX_EPOCH};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

type Reply<T> = Result<T, String>;
fn text<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[derive(Default)]
struct App {
    service: Mutex<Option<Child>>,
    live: AtomicBool,
    jobs: Mutex<HashMap<String, (u32, std::process::ChildStdin)>>,
    popup: AtomicBool,
    /// The window has been shown at least once (by the UI when it is ready, or by the fallback).
    presented: AtomicBool,
}

fn env_dir(name: &str, fallback: &str) -> PathBuf {
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home().join(fallback))
}
fn home() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap_or_else(|| "/".into()))
}
fn index_dir() -> PathBuf {
    std::env::var_os("FE_DATA_DIR").map(PathBuf::from).unwrap_or_else(|| home().join(".cache/findeverything"))
}
fn data_dir() -> PathBuf {
    env_dir("XDG_DATA_HOME", ".local/share").join("find-everything")
}
fn socket_path() -> PathBuf {
    index_dir().join("run/search.sock")
}
fn which(name: &str) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    // The user's own programs come before anything the AppImage brings.
    if let Some(app) = appdir() {
        dirs.sort_by_key(|d| d.starts_with(&app));
    }
    dirs.into_iter().map(|d| d.join(name)).find(|f| f.is_file())
}
/// Inside the AppImage: its mount folder. Installed packages have none.
fn appdir() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE")?;
    std::env::var_os("APPDIR").map(PathBuf::from).filter(|d| d.is_absolute())
}
/// A program of the user's system. It must not inherit the AppImage's libraries and GTK settings.
fn system_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut c = Command::new(program);
    let Some(dir) = appdir() else { return c };
    let dir = dir.to_string_lossy().into_owned();
    // The AppImage runs inside its own folder; children start where the user started it.
    c.current_dir(std::env::var_os("OWD").map(PathBuf::from).filter(|d| d.is_dir()).unwrap_or_else(home));
    for (key, value) in std::env::vars_os() {
        // Set by the AppImage launcher for this app only.
        if ["APPDIR", "APPIMAGE", "ARGV0", "OWD", "GTK_THEME"].iter().any(|k| key == *k) {
            c.env_remove(&key);
        } else if let Some(value) = value.to_str().filter(|v| v.contains(&dir)) {
            let kept: Vec<&str> = value.split(':').filter(|p| !p.is_empty() && !p.starts_with(&dir)).collect();
            if kept.is_empty() { c.env_remove(&key) } else { c.env(&key, kept.join(":")) };
        }
    }
    c
}
/// Inside a Flatpak sandbox: the host's programs (terminal, application launcher) are reached through flatpak-spawn.
fn flatpak() -> bool {
    std::env::var_os("FLATPAK_ID").is_some()
}
fn host_command(program: &str) -> Command {
    let mut c = Command::new("flatpak-spawn");
    c.arg("--host").arg(program);
    c
}
fn fe_binary() -> PathBuf {
    std::env::var_os("FE_BIN")
        .map(PathBuf::from)
        .or_else(|| appdir().map(|d| d.join("usr/bin/fe")))
        .or_else(|| which("fe"))
        .unwrap_or_else(|| "/usr/bin/fe".into())
}
/// The `fe` core. The AppImage brings its own, with its search tools as a fallback after the user's.
fn fe_process() -> Command {
    let mut c = system_command(fe_binary());
    if let Some(dir) = appdir() {
        let mut path: Vec<PathBuf> = std::env::var_os("PATH")
            .map(|p| std::env::split_paths(&p).filter(|d| !d.starts_with(&dir)).collect())
            .unwrap_or_default();
        path.push(dir.join("usr/bin"));
        if let Ok(joined) = std::env::join_paths(path) {
            c.env("PATH", joined);
        }
        c.env("FE_EVENTS_HELPER", dir.join("usr/lib/find-everything/fe-events"));
    }
    c
}

#[tauri::command]
fn env_info() -> Value {
    let tools: Vec<&str> = ["fd", "fdfind", "rg", "fzf"].into_iter().filter(|t| which(t).is_some()).collect();
    json!({
        "home": home(), "fe": fe_binary(), "feFound": fe_binary().is_file(), "tools": tools,
        "dataDir": data_dir(), "session": std::env::var("XDG_SESSION_TYPE").unwrap_or_default(),
        // What a desktop shortcut has to run.
        "launcher": std::env::var("APPIMAGE").unwrap_or_else(|_| if flatpak() { "flatpak run com.supersynergy.findeverything".into() } else { "find-everything".into() }),
    })
}

const SUBCOMMANDS: [&str; 22] = [
    "--version", "indexes", "index", "catch-up", "extend", "deindex", "favorites", "content", "enrich",
    "repair-media", "semantic", "prepare", "properties", "combine", "compact", "learn", "space", "journal",
    "status", "meaning", "search", "reconcile",
];

fn fe_command(args: &[String]) -> Reply<Command> {
    let first = args.first().map(String::as_str).unwrap_or("");
    if !SUBCOMMANDS.contains(&first) {
        return Err(format!("Unsupported command: {first}"));
    }
    let mut c = fe_process();
    c.args(args);
    Ok(c)
}

#[derive(Serialize)]
struct Output {
    code: i32,
    stdout: String,
    stderr: String,
}

/// Runs one bounded `fe` command. A `job` name makes it stoppable and streams progress lines.
#[tauri::command(async)]
fn fe(app: AppHandle, state: State<App>, args: Vec<String>, job: Option<String>) -> Reply<Output> {
    let streaming = args.iter().any(|a| a == "--progress-json");
    let mut args = args;
    if streaming {
        args.push("--parent-bound".into());
    }
    let mut child = fe_command(&args)?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(text)?;
    // EOF on this pipe cancels a progress job if the window process dies.
    let stdin = child.stdin.take().ok_or("no stdin")?;
    let _keep = match &job {
        Some(name) => {
            state.jobs.lock().map_err(text)?.insert(name.clone(), (child.id(), stdin));
            None
        }
        None => Some(stdin),
    };
    let mut errors = child.stderr.take().ok_or("no stderr")?;
    let drain = std::thread::spawn(move || {
        let mut tail = String::new();
        let mut buf = [0u8; 4096];
        while let Ok(n) = errors.read(&mut buf) {
            if n == 0 {
                break;
            }
            if tail.len() < 8192 {
                tail.push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        }
        tail
    });
    let mut out = child.stdout.take().ok_or("no stdout")?;
    let mut stdout = String::new();
    if streaming {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            let _ = app.emit("index-progress", &line);
        }
    } else {
        let mut bytes = Vec::new();
        (&mut out).take(32 * 1024 * 1024).read_to_end(&mut bytes).map_err(text)?;
        stdout = String::from_utf8_lossy(&bytes).into_owned();
    }
    let status = child.wait().map_err(text)?;
    if let Some(name) = &job {
        let mut jobs = state.jobs.lock().map_err(text)?;
        if jobs.get(name).is_some_and(|(pid, _)| *pid == child.id()) {
            jobs.remove(name);
        }
    }
    Ok(Output { code: status.code().unwrap_or(-1), stdout, stderr: drain.join().unwrap_or_default() })
}

#[tauri::command]
fn job_signal(state: State<App>, job: String, action: String) -> Reply<bool> {
    let jobs = state.jobs.lock().map_err(text)?;
    let Some((pid, _)) = jobs.get(&job) else { return Ok(false) };
    let signal = if action == "pause" { libc::SIGUSR2 } else { libc::SIGTERM };
    Ok(unsafe { libc::kill(*pid as i32, signal) } == 0)
}

fn stop_service(state: &App) {
    if let Ok(mut slot) = state.service.lock() {
        if let Some(mut child) = slot.take() {
            unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
            for _ in 0..40 {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn ensure_service(state: &App) -> Reply<()> {
    let socket = socket_path();
    if UnixStream::connect(&socket).is_ok() {
        return Ok(()); // an existing service is shared, never terminated by this app
    }
    let mut slot = state.service.lock().map_err(text)?;
    if slot.as_mut().is_some_and(|c| matches!(c.try_wait(), Ok(None))) {
        return Ok(());
    }
    let mut c = fe_process();
    c.arg("serve").arg("--socket").arg(&socket).arg("--parent");
    if state.live.load(Ordering::SeqCst) {
        c.arg("--live");
    } else {
        c.args(["--idle-seconds", "1800"]);
    }
    *slot = Some(c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(text)?);
    Ok(())
}

#[tauri::command(async)]
fn set_live(state: State<App>, live: bool) -> Reply<()> {
    if state.live.swap(live, Ordering::SeqCst) != live {
        stop_service(&state);
    }
    ensure_service(&state)
}

fn request(route: &str, method: &str) -> Reply<Value> {
    let socket = socket_path();
    let info = socket.with_extension("sock.json");
    let meta = std::fs::symlink_metadata(&info).map_err(|_| "Search service is starting. Retry in a moment.".to_string())?;
    if meta.file_type().is_symlink() || meta.uid() != unsafe { libc::getuid() } || meta.mode() & 0o077 != 0 {
        return Err("Unsafe socket credentials permissions".into());
    }
    let creds: Value = serde_json::from_slice(&std::fs::read(&info).map_err(text)?).map_err(text)?;
    let token = creds["token"].as_str().ok_or("Missing token")?;
    let mut stream = UnixStream::connect(&socket).map_err(|_| "Search service is unavailable".to_string())?;
    stream.set_read_timeout(Some(Duration::from_secs(20))).map_err(text)?;
    write!(stream, "{method} {route} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n").map_err(text)?;
    let mut raw = Vec::new();
    stream.take(5 * 1024 * 1024).read_to_end(&mut raw).map_err(|_| "Search service read failed".to_string())?;
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").ok_or("Search service read failed")?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let status: u16 = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let body: Value = serde_json::from_slice(&raw[split + 4..]).map_err(text)?;
    if status != 200 {
        return Err(body["error"].as_str().map(String::from).unwrap_or_else(|| format!("HTTP {status}")));
    }
    Ok(body)
}

#[tauri::command(async)]
fn api(state: State<App>, route: String) -> Reply<Value> {
    if !route.starts_with("/v1/") && route != "/health" || route.contains(['\r', '\n', ' ']) {
        return Err("Invalid route".into());
    }
    ensure_service(&state)?;
    for _ in 0..200 {
        match request(&route, "GET") {
            Err(e) if e.starts_with("Search service is") => std::thread::sleep(Duration::from_millis(25)),
            other => return other,
        }
    }
    Err("Search service is unavailable".into())
}

#[derive(Serialize)]
struct Info {
    path: String,
    exists: bool,
    dir: bool,
    size: u64,
    mtime: u64,
    mode: u32,
    owner: u32,
}
#[tauri::command(async)]
fn stat(paths: Vec<String>) -> Vec<Info> {
    paths
        .into_iter()
        .take(1000)
        .map(|path| match std::fs::metadata(&path) {
            Ok(m) => Info {
                exists: true,
                dir: m.is_dir(),
                size: m.len(),
                mtime: m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0),
                mode: m.permissions().mode() & 0o7777,
                owner: m.uid(),
                path,
            },
            Err(_) => Info { path, exists: false, dir: false, size: 0, mtime: 0, mode: 0, owner: 0 },
        })
        .collect()
}

#[tauri::command(async)]
fn read_text(path: String, limit: u64) -> Reply<Option<String>> {
    let meta = std::fs::metadata(&path).map_err(text)?;
    if !meta.is_file() || meta.len() > 4_000_000 {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    std::fs::File::open(&path).map_err(text)?.take(limit.min(4_000_000)).read_to_end(&mut bytes).map_err(text)?;
    if bytes.contains(&0) {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

fn base64(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= c.len() { T[(n >> (18 - 6 * i)) as usize & 63] as char } else { '=' });
        }
    }
    out
}

/// Data URL for the preview pane. PDFs are rendered to their first page with poppler.
#[tauri::command(async)]
fn media_url(path: String) -> Reply<Option<String>> {
    let ext = Path::new(&path).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "m4a" | "aac" => "audio/mp4",
        "mp4" | "m4v" | "mov" => "video/mp4",
        "webm" => "video/webm",
        "pdf" => {
            let Some(tool) = which("pdftoppm") else { return Ok(None) };
            let out = system_command(tool).args(["-png", "-f", "1", "-l", "1", "-r", "80", "-singlefile"]).arg(&path).output().map_err(text)?;
            return Ok(out.status.success().then(|| format!("data:image/png;base64,{}", base64(&out.stdout))));
        }
        _ => return Ok(None),
    };
    let meta = std::fs::metadata(&path).map_err(text)?;
    if !meta.is_file() || meta.len() > 24 * 1024 * 1024 {
        return Ok(None);
    }
    Ok(Some(format!("data:{mime};base64,{}", base64(&std::fs::read(&path).map_err(text)?))))
}

fn detach(mut c: Command) -> Reply<()> {
    let mut child = c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(text)?;
    std::thread::spawn(move || child.wait());
    Ok(())
}
fn tool(name: &str, hint: &str) -> Reply<PathBuf> {
    which(name).ok_or_else(|| format!("{name} is not installed ({hint})"))
}

#[tauri::command(async)]
fn open_paths(paths: Vec<String>, app: Option<String>) -> Reply<()> {
    for p in &paths {
        if !Path::new(p).exists() {
            return Err(format!("A selected file no longer exists: {p}"));
        }
    }
    match app {
        Some(id) => {
            if !id.ends_with(".desktop") || id.contains('/') {
                return Err("Invalid application".into());
            }
            let mut c = if flatpak() { host_command("gtk-launch") } else { system_command(tool("gtk-launch", "package libgtk-3-bin")?) };
            c.arg(id.trim_end_matches(".desktop")).args(&paths);
            detach(c)
        }
        None => {
            let opener = tool("xdg-open", "package xdg-utils")?;
            for p in paths {
                let mut c = system_command(&opener);
                c.arg(p);
                detach(c)?;
            }
            Ok(())
        }
    }
}

#[tauri::command(async)]
fn open_url(url: String) -> Reply<()> {
    if !url.starts_with("https://") {
        return Err("Only https links".into());
    }
    let mut c = system_command(tool("xdg-open", "package xdg-utils")?);
    c.arg(url);
    detach(c)
}

#[derive(Serialize, Clone)]
struct DesktopApp {
    id: String,
    name: String,
    mime: String,
}
fn desktop_apps() -> Vec<DesktopApp> {
    let mut dirs = vec![env_dir("XDG_DATA_HOME", ".local/share")];
    let system = std::env::var("XDG_DATA_DIRS").unwrap_or_else(|_| "/usr/local/share:/usr/share".into());
    dirs.extend(system.split(':').map(PathBuf::from));
    if flatpak() {
        // The host's applications, as far as the sandbox may read them.
        dirs.extend(["/run/host/usr/share", "/var/lib/flatpak/exports/share"].map(PathBuf::from));
        dirs.push(home().join(".local/share/flatpak/exports/share"));
    }
    let mut seen = HashMap::new();
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir.join("applications")) else { continue };
        for entry in entries.flatten() {
            let id = entry.file_name().to_string_lossy().into_owned();
            if !id.ends_with(".desktop") || seen.contains_key(&id) {
                continue;
            }
            let Ok(body) = std::fs::read_to_string(entry.path()) else { continue };
            let section = body.split("\n[").next().unwrap_or("");
            let value = |key: &str| section.lines().find_map(|l| l.strip_prefix(key).and_then(|r| r.strip_prefix('=')));
            if value("NoDisplay") == Some("true") || value("Type") != Some("Application") {
                continue;
            }
            let Some(name) = value("Name") else { continue };
            seen.insert(id.clone(), DesktopApp { id, name: name.into(), mime: value("MimeType").unwrap_or("").into() });
        }
    }
    let mut apps: Vec<DesktopApp> = seen.into_values().collect();
    apps.sort_by_key(|a| a.name.to_lowercase());
    apps
}

/// Applications that declare the file's MIME type; all applications when none is given.
#[tauri::command(async)]
fn apps_for(path: Option<String>) -> Reply<Vec<DesktopApp>> {
    let apps = desktop_apps();
    let Some(path) = path else { return Ok(apps) };
    let mime = which("xdg-mime")
        .and_then(|t| system_command(t).args(["query", "filetype", &path]).output().ok())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let matching: Vec<DesktopApp> =
        apps.iter().filter(|a| !mime.is_empty() && a.mime.split(';').any(|m| m == mime)).cloned().collect();
    Ok(if matching.is_empty() { apps } else { matching })
}

fn file_uri(path: &str) -> String {
    let mut out = String::from("file://");
    for b in path.bytes() {
        if b.is_ascii_alphanumeric() || b"/-_.~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Selects the files in the file manager (freedesktop FileManager1), else opens their folder.
#[tauri::command(async)]
fn reveal(paths: Vec<String>) -> Reply<()> {
    if paths.is_empty() {
        return Ok(());
    }
    if let Some(dbus) = which("dbus-send") {
        let uris: Vec<String> = paths.iter().map(|p| file_uri(p)).collect();
        let ok = system_command(dbus)
            .args(["--session", "--print-reply", "--dest=org.freedesktop.FileManager1", "/org/freedesktop/FileManager1", "org.freedesktop.FileManager1.ShowItems"])
            .arg(format!("array:string:{}", uris.join(",")))
            .arg("string:")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if ok {
            return Ok(());
        }
    }
    let parent = Path::new(&paths[0]).parent().unwrap_or(Path::new("/"));
    let mut c = system_command(tool("xdg-open", "package xdg-utils")?);
    c.arg(parent);
    detach(c)
}

/// XDG trash; never deletes permanently.
#[tauri::command(async)]
fn trash_paths(paths: Vec<String>) -> Reply<usize> {
    let mut moved = 0;
    let mut failure = None;
    for p in paths.iter().take(1000) {
        match trash::delete(p) {
            Ok(()) => moved += 1,
            Err(e) => failure = Some(format!("Move to Trash failed: {e}")),
        }
    }
    match failure {
        Some(e) if moved == 0 => Err(e),
        _ => Ok(moved),
    }
}

#[tauri::command(async)]
fn duplicate(path: String) -> Reply<String> {
    let p = Path::new(&path);
    let dir = p.parent().ok_or("No parent folder")?;
    let stem = p.file_stem().and_then(|s| s.to_str()).ok_or("Invalid name")?;
    let ext = p.extension().and_then(|s| s.to_str()).map(|e| format!(".{e}")).unwrap_or_default();
    for n in 1..100 {
        let suffix = if n == 1 { " copy".into() } else { format!(" copy {n}") };
        let target = dir.join(format!("{stem}{suffix}{ext}"));
        if target.exists() {
            continue;
        }
        let ok = system_command("cp").args(["-a", "--no-clobber", "--"]).arg(p).arg(&target).status().map_err(text)?.success();
        return if ok { Ok(target.display().to_string()) } else { Err("Duplicate failed".into()) };
    }
    Err("Duplicate failed".into())
}

#[tauri::command(async)]
fn compress(path: String) -> Reply<String> {
    let p = Path::new(&path);
    let target = format!("{path}.zip");
    if Path::new(&target).exists() {
        return Err("Archive exists already".into());
    }
    let name = p.file_name().ok_or("Invalid name")?;
    let status = Command::new(tool("zip", "package zip")?)
        .current_dir(p.parent().ok_or("No parent folder")?)
        .args(["-q", "-r", "-y"])
        .arg(&target)
        .arg("--")
        .arg(name)
        .status()
        .map_err(text)?;
    if status.success() { Ok(target) } else { Err("Compress failed".into()) }
}

/// Linux has no share sheet; hand the file to the mail client as an attachment.
#[tauri::command(async)]
fn share(path: String) -> Reply<()> {
    if !Path::new(&path).is_file() {
        return Err("Only files can be shared".into());
    }
    let mut c = system_command(tool("xdg-email", "package xdg-utils")?);
    c.arg("--attach").arg(path);
    detach(c)
}

#[tauri::command(async)]
fn terminal(dir: String) -> Reply<()> {
    if flatpak() {
        let mut c = host_command("sh");
        c.arg("-c").arg(r#"cd "$1" || exit 1; for t in "$TERMINAL" x-terminal-emulator gnome-terminal ptyxis kgx konsole xfce4-terminal kitty alacritty foot xterm; do [ -n "$t" ] && command -v "$t" >/dev/null 2>&1 && exec "$t"; done; exit 127"#).arg("sh").arg(dir);
        return detach(c);
    }
    let custom = std::env::var("TERMINAL").ok().and_then(|t| which(&t));
    let found = custom.or_else(|| {
        ["x-terminal-emulator", "gnome-terminal", "ptyxis", "kgx", "konsole", "xfce4-terminal", "kitty", "alacritty", "foot", "xterm"]
            .iter()
            .find_map(|t| which(t))
    });
    let mut c = system_command(found.ok_or("No terminal emulator found; set $TERMINAL")?);
    c.current_dir(dir);
    detach(c)
}

fn pipe_to(mut c: Command, data: &str) -> Reply<()> {
    // xclip/wl-copy stay resident as clipboard owners, so do not wait for them.
    let mut child = c.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(text)?;
    child.stdin.take().ok_or("no stdin")?.write_all(data.as_bytes()).map_err(text)?;
    std::thread::spawn(move || child.wait());
    Ok(())
}

/// Copies files so that file managers can paste them.
#[tauri::command(async)]
fn copy_files(paths: Vec<String>) -> Reply<()> {
    let uris: Vec<String> = paths.iter().map(|p| file_uri(p)).collect();
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some();
    let c = if wayland && which("wl-copy").is_some() {
        let mut c = system_command("wl-copy");
        c.args(["--type", "text/uri-list"]);
        c
    } else {
        let mut c = Command::new(tool("xclip", "package xclip, or wl-clipboard on Wayland")?);
        c.args(["-selection", "clipboard", "-t", "text/uri-list", "-i"]);
        c
    };
    pipe_to(c, &(uris.join("\r\n") + "\r\n"))
}

#[tauri::command]
fn copy_text(app: AppHandle, value: String) -> Reply<()> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        clipboard.set_text(&value);
        let _ = tx.send(());
    })
    .map_err(text)?;
    let _ = rx.try_recv();
    Ok(())
}

#[tauri::command]
async fn read_clipboard(app: AppHandle) -> Reply<Option<String>> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        let _ = tx.send(clipboard.wait_for_text().map(|t| t.to_string()));
    })
    .map_err(text)?;
    rx.recv_timeout(Duration::from_secs(2)).map_err(text)
}

const CLEAN: [&str; 5] = ["bun pm cache rm", "npm cache clean --force", "pnpm store prune", "uv cache clean", "pip cache purge"];

#[tauri::command(async)]
fn run_clean(command: String) -> Reply<String> {
    if !CLEAN.contains(&command.as_str()) && command != "brew cleanup --prune=all" {
        return Err("Blocked unrecognized cleanup command.".into());
    }
    let out = system_command("bash").args(["-lc", &command]).stdin(Stdio::null()).output().map_err(text)?;
    let message = format!("{}\n{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let message: String = message.trim().chars().take(2000).collect();
    if out.status.success() { Ok(message) } else { Err(message) }
}

#[tauri::command(async)]
fn pum_status() -> Reply<String> {
    let out = system_command(tool("pum", "optional")?).arg("status").stdin(Stdio::null()).output().map_err(text)?;
    Ok(String::from_utf8_lossy(&out.stdout).lines().take(40).collect::<Vec<_>>().join("\n"))
}

const DATA_FILES: [&str; 4] = ["history.json", "opens.json", "ui-settings.json", "startup-view.json"];

#[tauri::command]
fn load_data(name: String) -> Reply<Option<String>> {
    if !DATA_FILES.contains(&name.as_str()) && name != "pins.json" {
        return Err("Unknown data file".into());
    }
    let file = std::env::var_os("FE_FAVORITES_FILE")
        .filter(|_| name == "pins.json")
        .map(PathBuf::from)
        .unwrap_or_else(|| data_dir().join(&name));
    match std::fs::read_to_string(file) {
        Ok(v) if v.len() <= 2 * 1024 * 1024 => Ok(Some(v)),
        _ => Ok(None),
    }
}
#[tauri::command]
fn save_data(name: String, value: String) -> Reply<()> {
    if !DATA_FILES.contains(&name.as_str()) || value.len() > 2 * 1024 * 1024 {
        return Err("Unknown data file".into());
    }
    let dir = data_dir();
    std::fs::create_dir_all(&dir).map_err(text)?;
    let temp = dir.join(format!(".{name}.tmp"));
    std::fs::write(&temp, value).map_err(text)?;
    std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600)).map_err(text)?;
    std::fs::rename(temp, dir.join(name)).map_err(text)
}

/// Native folder chooser. FE_UI_PICK replaces it in automated window tests.
#[tauri::command(async)]
fn pick_folders(app: AppHandle, title: String) -> Vec<String> {
    if let Some(file) = std::env::var_os("FE_UI_PICK") {
        return std::fs::read_to_string(file).map(|s| s.lines().filter(|l| !l.is_empty()).map(String::from).collect()).unwrap_or_default();
    }
    use tauri_plugin_dialog::DialogExt;
    app.dialog()
        .file()
        .set_title(title)
        .blocking_pick_folders()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|p| p.into_path().ok().map(|p| p.display().to_string()))
        .collect()
}

fn show(window: &WebviewWindow) {
    window.state::<App>().presented.store(true, Ordering::SeqCst);
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    let _ = window.emit("shown", ());
}
fn toggle(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
            let _ = w.hide();
        } else {
            show(&w);
        }
    }
}

/// Window mode is a normal 960x620 window; popup mode is the compact floating launcher.
#[tauri::command]
fn window_mode(window: WebviewWindow, state: State<App>, popup: bool, taskbar: bool) -> Reply<()> {
    let changed = state.popup.swap(popup, Ordering::SeqCst) != popup;
    window.set_decorations(!popup).map_err(text)?;
    window.set_always_on_top(popup).map_err(text)?;
    window.set_skip_taskbar(!taskbar).map_err(text)?;
    if changed {
        let size = if popup { (640.0, 420.0) } else { (960.0, 620.0) };
        window.set_size(tauri::LogicalSize::new(size.0, size.1)).map_err(text)?;
        window.center().map_err(text)?;
    }
    Ok(())
}
#[tauri::command]
fn window_action(app: AppHandle, window: WebviewWindow, action: String) -> Reply<()> {
    match action.as_str() {
        "hide" => window.hide().map_err(text),
        "show" => {
            show(&window);
            Ok(())
        }
        "minimize" => window.minimize().map_err(text),
        "zoom" => {
            if window.is_maximized().map_err(text)? { window.unmaximize() } else { window.maximize() }.map_err(text)
        }
        "quit" => {
            app.exit(0);
            Ok(())
        }
        _ => Err("Unknown window action".into()),
    }
}

fn main() {
    use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
    let hotkey = Shortcut::new(Some(Modifiers::ALT), Code::Space);
    tauri::Builder::default()
        // `find-everything --toggle` reaches the running window; bind it to a desktop shortcut on Wayland.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _| {
            if argv.iter().any(|a| a == "--toggle") {
                toggle(app);
            } else if let Some(w) = app.get_webview_window("main") {
                show(&w);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, _, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle(app);
                    }
                })
                .build(),
        )
        .manage(App::default())
        .setup(move |app| {
            // The window starts hidden and the UI shows it once the search field has focus, so keys typed
            // right after it appears are never lost to a page that is still loading (slow or busy machines).
            // If the UI never gets that far, show the window anyway so its error is visible.
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(45));
                if !handle.state::<App>().presented.load(Ordering::SeqCst) {
                    if let Some(w) = handle.get_webview_window("main") {
                        show(&w);
                    }
                }
            });
            if app.global_shortcut().register(hotkey).is_err() {
                eprintln!("Alt+Space is unavailable");
            }
            let item = |id: &str, label: &str| MenuItem::with_id(app, id, label, true, None::<&str>);
            let menu = Menu::with_items(app, &[
                &item("show", "Show Find Everything")?,
                &item("catch-up", "Smart Catch-Up Index")?,
                &item("add-folder", "Add Folder or Project…")?,
                &item("settings", "Settings && De-index…")?, // && is a literal ampersand
                &PredefinedMenuItem::separator(app)?,
                &item("mode", "Switch Window / Popup")?,
                &PredefinedMenuItem::separator(app)?,
                &item("quit", "Quit Find Everything")?,
            ])?;
            let mut tray = TrayIconBuilder::with_id("main").menu(&menu).tooltip("Find Everything").on_menu_event(|app, event| {
                let id = event.id().as_ref().to_string();
                if id == "quit" {
                    app.exit(0);
                } else if let Some(w) = app.get_webview_window("main") {
                    show(&w);
                    let _ = w.emit("tray", id);
                }
            });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            if let Err(e) = tray.build(app) {
                eprintln!("No system tray: {e}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            let state = window.state::<App>();
            match event {
                // Closing hides the launcher like on macOS; Ctrl+Q quits.
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                tauri::WindowEvent::Focused(false) if state.popup.load(Ordering::SeqCst) && std::env::var_os("FE_KEEP_VISIBLE").is_none() => {
                    let _ = window.hide();
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            env_info, fe, job_signal, set_live, api, stat, read_text, media_url, open_paths, open_url, apps_for,
            reveal, trash_paths, duplicate, compress, share, terminal, copy_files, copy_text, read_clipboard, run_clean, pum_status,
            load_data, save_data, pick_folders, window_mode, window_action
        ])
        .build(tauri::generate_context!())
        .expect("Find Everything could not start")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                stop_service(&app.state::<App>());
            }
        });
}
