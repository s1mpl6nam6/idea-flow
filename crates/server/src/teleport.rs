//! Runs `claude --teleport`, which copies a cloud chat to this computer, in a terminal that the page shows.
//! It needs a terminal because it asks questions: whether to trust the folder, which chat, whether to stash changes.
//! Those are left to the person. Only this one command can be started, never one that the page chooses.
use crate::state::*;
use crate::util::*;
use crate::{claude, sessions, trees};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use parking_lot::Mutex;
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc::UnboundedSender, watch};

/// A link, an id, or a whole `claude --teleport ...` command. Empty = choose from the list, nothing = none of these.
fn id_in(text: &str) -> Option<String> {
    let t = text.trim();
    if t.is_empty() || re!(r"^claude\s+--teleport$").is_match(t) { return Some(String::new()) }
    re!(r"\b(?:session|cse)_[A-Za-z0-9]{1,80}\b").find(t).or_else(|| re!(r"(?i)\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b").find(t)).map(|m| m.as_str().into())
}

#[derive(Default)]
struct Inner { session: Option<String>, found: Option<String>, over: bool, page: Option<(u64, UnboundedSender<Value>)>, kept: Vec<Value>, leaving: u64 }
pub struct Terminal {
    pub id: String,
    pub folder: PathBuf,
    from: PathBuf,
    /// The branch of a worktree made for this.
    branch: Option<String>,
    before: HashSet<String>,
    inner: Mutex<Inner>,
    input: Mutex<Box<dyn Write + Send>>,
    /// Closing it closes the terminal.
    screen: Mutex<Option<Box<dyn MasterPty + Send>>>,
    killer: Mutex<Box<dyn portable_pty::ChildKiller + Send + Sync>>,
    pid: Option<u32>,
    started: i64,
    ended: watch::Sender<bool>,
}
#[derive(Default)]
pub struct Jobs(Mutex<HashMap<String, Arc<Terminal>>>);
impl Jobs {
    pub fn busy(&self) -> bool { self.0.lock().values().any(|terminal| !*terminal.ended.borrow()) }
    pub fn get(&self, id: &str) -> Option<Arc<Terminal>> { self.0.lock().get(id).cloned() }
    pub fn stop_all(&self) { for j in self.0.lock().values() { j.kill(false); } }
}

pub fn open(app: &Shared, b: &Value) -> Result<Value, Refused> {
    need(cfg!(unix), "Copying from the cloud works on macOS and Linux only.")?;
    let session = id_in(&text(&b["session"], 2000)).ok_or_else(|| Refused::new(400, "That does not look like a cloud chat. Paste its claude.ai/code link or its id."))?;
    // Without a folder it runs in the home folder, where Claude Code lists chats that belong to no project.
    let asked = text(&b["folder"], 2000);
    let at_home = asked.is_empty() || asked == "~";
    let from = if at_home { home() } else { untilde(&asked) };
    need(from.is_absolute() && from.is_dir(), "That folder does not exist.")?;
    let size = |k: &str, low: i64, high: i64| b[k].as_i64().map_or(low, |n| n.clamp(low, high)) as u16;
    let (mut folder, mut branch) = (from.clone(), None);
    if yes(b, "tree") && !at_home && trees::at(&from).repo.is_some() {
        let name = format!("cloud-{}", &uuid()[..8]);
        folder = trees::add(&from, &name, false, false).map_err(|e| Refused::new(409, format!("Could not make the worktree: {e}")))?;
        branch = Some(name);
    }
    let failed = |e: String| { eprintln!("{e}"); Refused::new(500, format!("Could not open a terminal: {e}")) };
    let pty = native_pty_system().openpty(PtySize { rows: size("rows", 10, 100), cols: size("cols", 40, 300), pixel_width: 0, pixel_height: 0 }).map_err(|e| failed(e.to_string()))?;
    let mut cmd = CommandBuilder::new(&app.config.claude);
    cmd.arg("--teleport");
    if !session.is_empty() { cmd.arg(&session); }
    cmd.cwd(&folder);
    for k in claude::env(None).without { cmd.env_remove(k); }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    let before = sessions::kept(&folder).into_iter().collect();
    let started = now();
    let mut child = pty.slave.spawn_command(cmd).map_err(|e| failed(e.to_string()))?;
    drop(pty.slave);
    let mut output = pty.master.try_clone_reader().map_err(|e| failed(e.to_string()))?;
    let input = pty.master.take_writer().map_err(|e| failed(e.to_string()))?;
    let job = Arc::new(Terminal { id: uuid(), folder: folder.clone(), from, branch, before, inner: Default::default(), input: Mutex::new(input), screen: Mutex::new(Some(pty.master)), killer: Mutex::new(child.clone_killer()), pid: child.process_id(), started, ended: watch::channel(false).0 });
    app.teleports.0.lock().insert(job.id.clone(), job.clone());

    let (said, heard) = std::sync::mpsc::channel::<()>();
    let me = job.clone();
    std::thread::spawn(move || {
        let _said = said; // dropped when all has been read
        let mut buf = [0u8; 8192];
        while let Ok(n) = output.read(&mut buf) { if n == 0 { break } me.tell(json!({ "type": "out", "data": B64.encode(&buf[..n]) })); }
    });
    let (me, owner) = (job.clone(), app.clone());
    std::thread::spawn(move || {
        let _ = child.wait();
        let _ = heard.recv_timeout(Duration::from_millis(500)); // the last words, unless something still holds the terminal
        me.look(&owner);
        {
            let mut inner = me.inner.lock();
            inner.over = true;
            if let Some((_, page)) = &inner.page { let _ = page.send(json!({ "type": "end" })); }
        }
        me.ended.send_replace(true);
    });
    let (me, owner) = (job.clone(), app.clone());
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if me.inner.lock().over { return }
            let (me, owner) = (me.clone(), owner.clone());
            let _ = tokio::task::spawn_blocking(move || me.look(&owner)).await;
        }
    });
    job.leave(app, 0, 15); // in case the page never comes to watch
    Ok(json!({ "id": job.id, "folder": show(&folder) }))
}

impl Terminal {
    fn registered_session(&self) -> Option<String> {
        let pid = self.pid?;
        let record = std::fs::read(claude_home().join("sessions").join(format!("{pid}.json"))).ok()?;
        let record: Value = serde_json::from_slice(&record).ok()?;
        let id = s(&record, "sessionId");
        (record["pid"].as_u64() == Some(u64::from(pid))
            && record["startedAt"].as_i64().is_some_and(|ms| ms >= self.started)
            && good_id(id)).then(|| id.to_owned())
    }
    fn tell(&self, e: Value) {
        let i = &mut *self.inner.lock();
        match &i.page { Some((_, p)) => { let _ = p.send(e); } None => i.kept.push(e) }
    }
    /// Looks for the copied chat.
    fn look(&self, app: &App) {
        if self.inner.lock().found.is_some() { return }
        // The CLI can reuse a transcript or save it under a different project folder.
        // Keep the ID after the CLI exits and removes its process record.
        let session = {
            let mut inner = self.inner.lock();
            if let Some(id) = self.registered_session() { inner.session = Some(id); }
            inner.session.clone()
        };
        let importable = |id: &str| {
            !app.state.lock().own.contains(id) && sessions::read(id).is_some_and(|c| !c.turns.is_empty())
        };
        let found = match session {
            Some(id) => Some(id).filter(|id| importable(id)),
            None => {
                // Older CLIs may have no process record. Only accept an unambiguous new chat in this folder.
                let mut candidates = sessions::kept(&self.folder).into_iter()
                    .filter(|id| !self.before.contains(id) && importable(id));
                candidates.next().filter(|_| candidates.next().is_none())
            }
        };
        if let Some(id) = found {
            let mut inner = self.inner.lock();
            if inner.found.is_none() {
                inner.found = Some(id);
                if let Some((_, page)) = &inner.page { let _ = page.send(json!({ "type": "found" })); }
            }
        }
    }
    fn found(&self) -> Option<String> { self.inner.lock().found.clone() }
    fn write(&self, text: &str) { let w = &mut *self.input.lock(); let _ = w.write_all(text.as_bytes()).and_then(|_| w.flush()); }
    /// Asks it to quit, the same as closing a terminal window, or ends it with `now`.
    fn kill(&self, now: bool) {
        #[cfg(unix)]
        if let Some(pid) = self.pid && !*self.ended.borrow() { unsafe { libc::killpg(pid as i32, if now { libc::SIGKILL } else { libc::SIGTERM }); } return }
        let _ = (now, self.pid, self.killer.lock().kill());
    }
    async fn stop(&self) {
        let mut ended = self.ended.subscribe();
        for now in [false, true] {
            if *ended.borrow() { break }
            self.kill(now);
            if tokio::time::timeout(Duration::from_secs(2), ended.wait_for(|e| *e)).await.is_ok() { break }
        }
    }
    pub async fn close(self: Arc<Self>, app: Shared) {
        if app.teleports.0.lock().remove(&self.id).is_none() { return }
        self.stop().await;
        *self.screen.lock() = None;
        // The worktree goes again if no chat came. If one did, only the branch made for it goes, now that it is on the chat's own.
        let _ = tokio::task::spawn_blocking(move || {
            let Some(b) = &self.branch else { return };
            if self.found().is_none() { let _ = trees::remove(&self.from, &self.folder); }
            let _ = trees::drop_branch(&self.from, b);
        }).await;
    }
    /// Closes it after some seconds, unless a page comes to watch.
    fn leave(self: &Arc<Self>, app: &Shared, page: u64, secs: u64) {
        let due = { let i = &mut *self.inner.lock(); if i.page.as_ref().is_some_and(|p| p.0 != page) { return } i.page = None; i.leaving += 1; i.leaving };
        let (me, app) = (self.clone(), app.clone());
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(secs)).await;
            let still = me.inner.lock().leaving == due;
            if still { me.close(app).await; }
        });
    }
    pub fn watch(&self, id: u64, tx: UnboundedSender<Value>) {
        let i = &mut *self.inner.lock();
        i.leaving += 1;
        for e in i.kept.drain(..) { let _ = tx.send(e); }
        if i.found.is_some() { let _ = tx.send(json!({ "type": "found" })); }
        if i.over { let _ = tx.send(json!({ "type": "end" })); }
        i.page = Some((id, tx));
    }
    /// A reload or a lost page.
    pub fn unwatch(self: &Arc<Self>, app: &Shared, id: u64) { self.leave(app, id, 5) }
}

pub async fn act(app: &Shared, job: Arc<Terminal>, what: &str, b: Value) -> Result<Value, Refused> {
    match what {
        "input" => {
            let data = b["data"].as_str().filter(|d| d.len() < 200_000).ok_or_else(|| Refused::new(400, "Too long."))?.to_string();
            let _ = tokio::task::spawn_blocking(move || job.write(&data)).await;
            Ok(json!({ "ok": true }))
        }
        "import" => {
            let id = job.found().ok_or_else(|| Refused::new(409, "No chat has been copied yet."))?;
            job.stop().await; // so that all of it is saved
            let (me, folder) = (app.clone(), job.folder.clone());
            let made = tokio::task::spawn_blocking(move || import(&me, &id, folder)).await.map_err(|_| Refused::new(500, "Something went wrong in the server."))??;
            job.close(app.clone()).await;
            Ok(made)
        }
        _ => { job.close(app.clone()).await; Ok(json!({ "ok": true })) }
    }
}
fn import(app: &Shared, id: &str, folder: impl AsRef<Path>) -> Result<Value, Refused> { crate::actions::import(app, &json!({ "session": id }), Some(folder.as_ref())) }
