//! The person's own shell in a pane of the window. It runs here and not in the page, so it goes on through a reload.
//! What it writes is kept, and a page that comes to watch gets that first and then everything new, over the one
//! connection its window has. Only this computer gets here: http.rs turns phones away.
use crate::state::*;
use crate::util::*;
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use parking_lot::Mutex;
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, mpsc};
use std::time::Duration;
use tokio::sync::mpsc::UnboundedSender;

/// How much of the output is kept. More than the page can scroll back.
const KEEP: usize = 2_000_000;
/// How far a page may fall behind. It then gets no more until it asks for all that is kept, so a flood of output slows down neither the program nor the page.
const BEHIND: u64 = 1_000_000;

/// A page that shows the terminal. window = the connection it hears through, sent and seen = in bytes, since it came.
struct Watcher { window: u64, page: String, tx: UnboundedSender<String>, sent: u64, seen: u64, behind: bool }
impl Watcher {
    fn send(&self, v: &Value) { let _ = self.tx.send(format!("event: {}\ndata: {v}\n\n", self.page)); }
}

#[derive(Default)]
struct Inner {
    kept: Vec<u8>,
    /// Settings of the terminal that programs switched, such as the mouse or the second screen, in output that is no longer kept.
    modes: BTreeMap<String, bool>,
    cut: bool,
    over: bool,
    watchers: Vec<Watcher>,
}
impl Inner {
    fn add(&mut self, new: &[u8]) {
        self.kept.extend_from_slice(new);
        // Some at a time, as the rest has to move.
        if self.kept.len() > KEEP + KEEP / 4 { self.trim(self.kept.len() - KEEP); }
        for w in self.watchers.iter_mut().filter(|w| !w.behind) {
            w.send(&json!({ "type": "out", "data": B64.encode(new) }));
            w.sent += new.len() as u64;
            if w.sent.saturating_sub(w.seen) > BEHIND { w.behind = true; w.send(&json!({ "type": "behind" })); }
        }
    }
    fn trim(&mut self, from: usize) {
        // Not in the middle of a character or of a command to the terminal.
        let at = from + self.kept[from..].iter().position(|b| matches!(b, b'\n' | 0x1b)).unwrap_or(0);
        for c in modes().captures_iter(&self.kept[..at]) {
            let on = &c[2] == b"h";
            for mode in String::from_utf8_lossy(&c[1]).split(';') { self.modes.insert(mode.into(), on); }
        }
        self.kept.drain(..at);
        self.cut = true;
    }
    fn all(&self) -> Vec<u8> {
        let mut out: Vec<u8> = self.modes.iter().flat_map(|(m, on)| format!("\x1b[?{m}{}", if *on { 'h' } else { 'l' }).into_bytes()).collect();
        out.extend_from_slice(&self.kept);
        out
    }
}
fn modes() -> &'static regex::bytes::Regex {
    static R: std::sync::LazyLock<regex::bytes::Regex> = std::sync::LazyLock::new(|| regex::bytes::Regex::new(r"\x1b\[\?([0-9;]+)([hl])").unwrap());
    &R
}

pub struct Shell {
    pub id: String,
    pid: Option<u32>,
    inner: Mutex<Inner>,
    /// What was typed, for a thread of its own, since a program that does not read holds up whoever writes.
    input: mpsc::Sender<String>,
    screen: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}
#[derive(Default)]
pub struct Shells(Mutex<HashMap<String, Arc<Shell>>>);
impl Shells {
    pub fn get(&self, id: &str) -> Result<Arc<Shell>, Refused> { self.0.lock().get(id).cloned().ok_or_else(|| Refused::new(404, "That terminal is closed.")) }
    fn all(&self) -> Vec<Arc<Shell>> { self.0.lock().values().cloned().collect() }
    /// How many have a program running in them.
    pub fn busy(&self) -> usize { self.all().iter().filter(|s| s.program().is_some()).count() }
    /// A window that is gone, or one page of it.
    pub fn leave(&self, window: u64, page: Option<&str>) {
        for s in self.all() { s.inner.lock().watchers.retain(|w| w.window != window || page.is_some_and(|p| p != w.page)); }
    }
    pub fn stop_all(&self) { for s in self.all() { s.hang_up(); } }
}

fn size(b: &Value) -> PtySize {
    let n = |k: &str, or: i64, most: i64| b[k].as_i64().unwrap_or(or).clamp(2, most) as u16;
    PtySize { rows: n("rows", 24, 1000), cols: n("cols", 80, 1000), pixel_width: 0, pixel_height: 0 }
}

/// Where a new one starts: the folder of the terminal it was split from, the one an earlier terminal here was in, the one
/// the chat works in, or else the one of the map.
fn folder(app: &Shared, b: &Value) -> PathBuf {
    let like = app.shells.get(s(b, "like")).ok().and_then(|s| s.folder());
    let before = some(b, "folder").filter(|f| !f.is_empty()).map(PathBuf::from);
    let of_map = || {
        let st = app.state.lock();
        let m = st.maps.get(s(b, "map"))?;
        let place = m.turn(s(b, "turn")).and_then(|t| t.place.as_ref()).map(|p| PathBuf::from(&p.folder));
        Some(place.filter(|f| f.is_dir()).unwrap_or_else(|| app.folder_of(m)))
    };
    like.into_iter().chain(before).find(|f| f.is_absolute() && f.is_dir()).or_else(of_map).unwrap_or_else(|| app.config.folder.clone())
}

pub fn open(app: &Shared, b: &Value) -> Result<Value, Refused> {
    let failed = |e: String| { eprintln!("{e}"); Refused::new(500, format!("Could not open a terminal: {e}")) };
    let pty = native_pty_system().openpty(size(b)).map_err(|e| failed(e.to_string()))?;
    // The person's shell, started as a terminal app does it: it reads their settings and has their programs.
    let mut cmd = CommandBuilder::new_default_prog();
    cmd.cwd(folder(app, b));
    // About the terminal or chat that Bluetree itself was started from.
    for k in ["GUIDE_OPENAI_API_KEY", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "TMUX", "TMUX_PANE", "TERM_SESSION_ID", "TERM_PROGRAM_VERSION"] { cmd.env_remove(k); }
    for (k, v) in [("TERM", "xterm-256color"), ("COLORTERM", "truecolor"), ("TERM_PROGRAM", "Bluetree")] { cmd.env(k, v); }
    // An app opened from the Dock has no language set, and then programs do not write letters beyond ASCII.
    if ["LC_ALL", "LC_CTYPE", "LANG"].iter().all(|k| std::env::var_os(k).is_none_or(|v| v.is_empty())) { cmd.env("LANG", if cfg!(target_os = "macos") { "en_US.UTF-8" } else { "C.UTF-8" }); }
    let mut child = pty.slave.spawn_command(cmd).map_err(|e| failed(e.to_string()))?;
    drop(pty.slave);
    let mut output = pty.master.try_clone_reader().map_err(|e| failed(e.to_string()))?;
    let mut writer = pty.master.take_writer().map_err(|e| failed(e.to_string()))?;
    let (input, typed) = mpsc::channel::<String>();
    let shell = Arc::new(Shell { id: uuid(), pid: child.process_id(), inner: Mutex::default(), input, screen: Mutex::new(pty.master), killer: Mutex::new(child.clone_killer()) });
    app.shells.0.lock().insert(shell.id.clone(), shell.clone());

    std::thread::spawn(move || for t in typed { if writer.write_all(t.as_bytes()).and_then(|_| writer.flush()).is_err() { return } });
    let (said, heard) = mpsc::channel::<()>();
    let me = shell.clone();
    std::thread::spawn(move || {
        let _said = said; // dropped when all has been read
        let mut buf = [0u8; 65536];
        while let Ok(n) = output.read(&mut buf) { if n == 0 { break } me.inner.lock().add(&buf[..n]); }
    });
    let (me, owner) = (shell.clone(), app.clone());
    std::thread::spawn(move || {
        let _ = child.wait();
        let _ = heard.recv_timeout(Duration::from_millis(500)); // the last words, unless something still holds the terminal
        owner.shells.0.lock().remove(&me.id);
        let inner = &mut *me.inner.lock();
        inner.over = true;
        for w in inner.watchers.drain(..) { w.send(&json!({ "type": "end" })); }
    });
    Ok(json!({ "id": shell.id }))
}

impl Shell {
    /// Gives a page all there is, and from then on what is new.
    pub fn watch(&self, window: u64, page: &str, tx: UnboundedSender<String>) {
        let inner = &mut *self.inner.lock();
        let all = inner.all();
        let w = Watcher { window, page: page.into(), tx, sent: all.len() as u64, seen: 0, behind: false };
        w.send(&json!({ "type": "all", "id": self.id, "data": B64.encode(&all), "cut": inner.cut }));
        if inner.over { w.send(&json!({ "type": "end" })); } else { inner.watchers.push(w); }
    }
    /// The process that has the terminal, unless that is the shell itself.
    fn front(&self) -> Option<i32> {
        #[cfg(unix)]
        { let p = self.screen.lock().process_group_leader()?; (self.pid != Some(p as u32) && !self.inner.lock().over).then_some(p) }
        #[cfg(not(unix))]
        None
    }
    /// The name of what runs in it, if something does.
    fn program(&self) -> Option<String> { self.front().map(|p| name(p).unwrap_or_else(|| "A program".into())) }
    fn folder(&self) -> Option<PathBuf> { cwd(self.pid? as i32) }
    /// What closing a terminal window does. A shell passes it on to what it started.
    fn hang_up(&self) {
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            let front = self.front();
            if !self.inner.lock().over { unsafe { for p in front.into_iter().chain([pid as i32]) { libc::killpg(p, libc::SIGHUP); } } }
            return;
        }
        let _ = self.killer.lock().kill();
    }
    pub fn close(self: Arc<Self>) {
        self.hang_up();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            if !self.inner.lock().over { let _ = self.killer.lock().kill(); #[cfg(unix)] if let Some(p) = self.pid { unsafe { libc::killpg(p as i32, libc::SIGKILL); } } }
        });
    }
    fn resize(&self, to: PtySize) { let _ = self.screen.lock().resize(to); }
    pub fn about(&self) -> Value { json!({ "folder": self.folder().map(|f| show(&f)), "home": show(&home()), "program": self.program() }) }
}

pub fn act(shell: Arc<Shell>, what: &str, b: &Value) -> Result<Value, Refused> {
    match what {
        "input" => { let _ = shell.input.send(b["data"].as_str().ok_or_else(|| Refused::new(400, "Expected text."))?.into()); }
        "size" => {
            let to = size(b);
            // A program that fills the screen draws all of it again when the size changes, which is needed if part of its output is gone.
            if yes(b, "redraw") { shell.resize(PtySize { rows: (to.rows - 1).max(1), ..to }); std::thread::sleep(Duration::from_millis(60)); }
            shell.resize(to);
        }
        "seen" => for w in shell.inner.lock().watchers.iter_mut().filter(|w| w.page == s(b, "page")) { w.seen = n(b, "seen"); }
        "close" => shell.close(),
        _ => return Err(Refused::new(404, "Not found.")),
    }
    Ok(json!({ "ok": true }))
}

/* what the system knows about a process */

#[cfg(target_os = "macos")]
fn name(pid: i32) -> Option<String> {
    let mut buf = [0u8; 256];
    let n = unsafe { libc::proc_name(pid, buf.as_mut_ptr().cast(), buf.len() as u32) };
    (n > 0).then(|| String::from_utf8_lossy(&buf[..n as usize]).into_owned())
}
#[cfg(target_os = "macos")]
fn cwd(pid: i32) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
    let size = size_of::<libc::proc_vnodepathinfo>() as i32;
    if unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDVNODEPATHINFO, 0, (&raw mut info).cast(), size) } != size { return None }
    let path = unsafe { std::ffi::CStr::from_ptr(info.pvi_cdir.vip_path.as_ptr().cast()) };
    Some(PathBuf::from(std::ffi::OsStr::from_bytes(path.to_bytes()))).filter(|p| p.is_absolute())
}
#[cfg(not(target_os = "macos"))]
fn name(pid: i32) -> Option<String> { std::fs::read_to_string(format!("/proc/{pid}/comm")).ok().map(|s| s.trim().into()) }
#[cfg(not(target_os = "macos"))]
fn cwd(pid: i32) -> Option<PathBuf> { std::fs::read_link(format!("/proc/{pid}/cwd")).ok() }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn output_that_is_dropped_leaves_its_settings() {
        let mut i = Inner::default();
        i.add(b"\x1b[?1049h\x1b[?1000;1006h\x1b[?25l\x1b[?25h");
        for _ in 0..(KEEP / 1000 * 2) { i.add(&[b"x".repeat(999), b"\n".to_vec()].concat()); }
        assert!(i.cut && i.kept.len() <= KEEP + KEEP / 4 && i.kept.starts_with(b"\n"));
        assert_eq!(i.modes.iter().map(|(m, on)| (m.as_str(), *on)).collect::<Vec<_>>(), [("1000", true), ("1006", true), ("1049", true), ("25", true)]);
        assert!(i.all().starts_with(b"\x1b[?1000h\x1b[?1006h\x1b[?1049h\x1b[?25h\n"));
    }
    #[test]
    fn a_page_that_falls_behind_is_told_once_and_starts_over() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut i = Inner::default();
        i.watchers.push(Watcher { window: 1, page: "p".into(), tx, sent: 0, seen: 0, behind: false });
        for _ in 0..30 { i.add(&[b'x'; 65536]); }
        let mut lines = vec![];
        while let Ok(l) = rx.try_recv() { lines.push(l); }
        assert_eq!(lines.iter().filter(|l| l.contains("behind")).count(), 1);
        assert!(lines.last().unwrap().contains("behind") && lines.len() < 20);
    }
}
