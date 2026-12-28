//! Everything the server holds while it runs, and how pages hear about changes.
//!
//! All of it sits behind one lock. Each request or message from a chat takes the lock, does its whole step and lets go,
//! so steps never mix. Nothing slow may happen while it is held: git and the network run without it.
use crate::claude::ClaudeJob;
use crate::codex::CodexJob;
use crate::context::Every;
use crate::files::{Files, SHELF, files_of};
use crate::guide::Guide;
use crate::keys::Keys;
use crate::model::*;
use crate::trees;
use crate::util::*;
use indexmap::IndexMap;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc::UnboundedSender, watch};

/// What the page is told when something is not possible. more = what it needs to offer a way out.
pub struct Refused { pub code: u16, pub text: String, pub more: Option<Value> }
impl Refused {
    pub fn new(code: u16, text: impl Into<String>) -> Self { Refused { code, text: text.into(), more: None } }
    pub fn with(code: u16, text: impl Into<String>, more: Value) -> Self { Refused { code, text: text.into(), more: Some(more) } }
}
impl From<std::io::Error> for Refused {
    fn from(e: std::io::Error) -> Self { eprintln!("{e}"); Refused::new(500, "Something went wrong in the server.") }
}
pub fn need(ok: bool, text: &str) -> Result<(), Refused> { need_or(ok, 400, text) }
pub fn need_or(ok: bool, code: u16, text: &str) -> Result<(), Refused> { if ok { Ok(()) } else { Err(Refused::new(code, text)) } }

pub struct Config {
    /// What Claude can look at on a map that has no folder of its own.
    pub folder: PathBuf,
    pub data: PathBuf,
    /// Lets Claude run anything without asking, as one of the choices.
    pub skip: bool,
    /// Flags that go straight to Claude Code.
    pub extra: Vec<String>,
    pub claude: String,
}

/// Where a turn is.
#[derive(Clone, PartialEq, Debug)]
pub struct At { pub map: String, pub node: String, pub turn: String }

/// `named` = the connection carries several pages, so every line says which one it is for.
pub struct Listener { pub id: u64, pub map: String, pub page: Option<String>, pub tx: UnboundedSender<String>, pub named: bool }
impl Listener {
    pub fn send(&self, line: &str) {
        let _ = self.tx.send(match &self.page { Some(p) if self.named => format!("event: {p}\n{line}"), _ => line.into() });
    }
}

/// Something at work for a turn. Agents share the job of the chat that started them.
pub enum Job { Claude(Box<ClaudeJob>), Codex(Box<CodexJob>), Brief { stop: watch::Sender<bool>, stopped: bool } }

/// A question or request that waits for the person. Offers are looked up here, never taken from the page.
pub struct Ask { pub shown: Value, pub offers: Vec<Value>, pub input: Value, pub at: At }
/// Their answer. offer = the one they chose, edits = also stop asking about edits, for a plan.
pub struct Answer { pub allow: bool, pub answers: Option<Value>, pub offer: Option<Value>, pub edits: bool, pub message: String }

#[derive(Default)]
pub struct State {
    pub maps: IndexMap<String, Map>,
    /// Sessions made by this app, so the import list can leave them out.
    pub own: HashSet<String>,
    pub every: Every,
    pub listeners: Vec<Listener>,
    /// Connections for windows that show several maps at once, by the name the window gave: who it is, and where to send.
    pub windows: HashMap<String, (u64, UnboundedSender<String>)>,
    /// How much of each plan is used: { claude, codex }, each { hours, week } from 0 to 1.
    pub usage: serde_json::Map<String, Value>,
    pub usage_at: Option<Instant>,
    pub jobs: HashMap<u64, Job>,
    /// Turn id to its job.
    pub running: HashMap<String, u64>,
    pub recalling: HashSet<String>,
    pub guide: Guide,
    /// What the page remembers about how it looks. In a file, since a browser would tie it to one port.
    pub kept: serde_json::Map<String, Value>,
    /// See shelf.rs.
    pub folders: Vec<crate::shelf::Folder>,
    status_due: bool,
    status_sent: String,
    maps_sent: String,
    count: u64,
}
impl State {
    pub fn next(&mut self) -> u64 { self.count += 1; self.count }
    pub fn turn(&self, at: &At) -> Option<&Turn> { self.maps.get(&at.map)?.nodes.iter().find(|n| n.id == at.node)?.turns.iter().find(|t| t.id == at.turn) }
    pub fn turn_mut(&mut self, at: &At) -> Option<&mut Turn> { self.maps.get_mut(&at.map)?.nodes.iter_mut().find(|n| n.id == at.node)?.turns.iter_mut().find(|t| t.id == at.turn) }
    pub fn node_mut(&mut self, map: &str, node: &str) -> Option<&mut Node> { self.maps.get_mut(map)?.nodes.iter_mut().find(|n| n.id == node) }
    /// Changes every turn of a map that still points at a session which is gone.
    pub fn forget_session(&mut self, map: &str, session: &str) {
        for t in turns_mut(self.maps.get_mut(map)) { if t.session.as_deref() == Some(session) { t.session = None; } }
    }
}
pub fn turns_mut(m: Option<&mut Map>) -> impl Iterator<Item = &mut Turn> { m.into_iter().flat_map(|m| m.nodes.iter_mut().flat_map(|n| n.turns.iter_mut())) }
impl Map {
    pub fn turns(&self) -> impl Iterator<Item = &Turn> { self.nodes.iter().flat_map(|n| n.turns.iter()) }
    pub fn turn(&self, id: &str) -> Option<&Turn> { self.turns().find(|t| t.id == id) }
    pub fn node(&self, id: &str) -> Option<&Node> { self.nodes.iter().find(|n| n.id == id) }
    pub fn node_of(&self, turn: &str) -> Option<&Node> { self.nodes.iter().find(|n| n.turns.iter().any(|t| t.id == turn)) }
    pub fn frame(&self, id: Option<&str>) -> Option<&Frame> { self.boxes.iter().find(|b| Some(b.id.as_str()) == id) }
}
impl Node {
    pub fn title(&self) -> &str { self.turns.first().and_then(|t| t.name.as_deref()).or(self.sub.as_ref().map(|s| s.title.as_str()).filter(|t| !t.is_empty())).or(self.turns.first().map(|t| t.prompt.as_str())).unwrap_or("") }
}

pub type Shared = Arc<App>;
/// Does what the page asks of the websites in its panes.
pub type Browser = Box<dyn Fn(Value) -> Result<Value, String> + Send + Sync>;
/// Gets the folder to begin in and gives the chosen one.
pub type Picker = Box<dyn Fn(Option<PathBuf>) -> Option<PathBuf> + Send + Sync>;
pub struct App {
    pub(crate) phone: crate::phone::Phone,
    pub config: Config,
    pub files: Files,
    pub keys: Keys,
    pub port: OnceLock<u16>,
    pub state: Mutex<State>,
    // Desktop updates take the write lock before checking for work and keep it until exit.
    pub requests: Arc<tokio::sync::RwLock<()>>,
    /// The chats that are at work, wait for the person, or ended without the person having looked. For the desktop app.
    pub status: watch::Sender<Vec<Value>>,
    /// Lets the person choose a folder in a window of the system. Only the desktop app has one.
    pub picker: OnceLock<Picker>,
    /// Shows websites in panes. Only the desktop app can.
    pub browser: OnceLock<Browser>,
    pub teleports: crate::teleport::Jobs,
    /// Terminals in panes.
    pub shells: crate::shells::Shells,
    pub catalogs: crate::claude::Catalogs,
    pub codex: crate::codex::Known,
    /// For work that starts on a thread of its own, such as the one of the desktop app's menus.
    work: tokio::runtime::Handle,
    _lock: std::fs::File,
}

pub fn same_file(data: &Path) -> Result<std::fs::File, String> {
    let lock = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(data.join(".lock")).map_err(|e| format!("Cannot write in {}: {e}", data.display()))?;
    lock.try_lock().map_err(|_| format!("Bluetree is already running with the data in {}. Close it first, or choose another folder with --data.", data.display()))?;
    Ok(lock)
}

impl App {
    /// Reads what is saved.
    pub fn open(config: Config) -> Result<Shared, String> {
        let data = config.data.clone();
        let bad = |e: std::io::Error| format!("Cannot use {}: {e}", data.display());
        std::fs::create_dir_all(data.join("imports")).map_err(bad)?;
        let lock = same_file(&data)?;
        let mut st = State { guide: Guide::open(&data.join("guide")), ..Default::default() };
        let mut unread = false;
        let mut found: Vec<PathBuf> = std::fs::read_dir(&data).map_err(bad)?.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json")).collect();
        found.sort();
        for f in found {
            match std::fs::read(&f).map_err(|e| e.to_string()).and_then(|b| serde_json::from_slice::<Map>(&b).map_err(|e| e.to_string())) {
                Ok(mut m) => {
                    for t in turns_mut(Some(&mut m)).filter(|t| t.running()) { t.status = "stopped".into(); t.session = None; t.asks.clear(); }
                    st.maps.insert(m.id.clone(), m);
                }
                Err(e) => { unread = true; eprintln!("Skipped {}: {e}", f.display()); }
            }
        }
        st.own = std::fs::read_to_string(data.join("sessions.txt")).unwrap_or_default().lines().filter(|l| !l.is_empty()).map(str::to_string).collect();
        let mine: Vec<String> = st.maps.values().flat_map(|m| m.turns().filter_map(|t| t.session.clone())).collect();
        st.own.extend(mine);
        st.every = Every { text: std::fs::read_to_string(data.join("context.md")).unwrap_or_default(), files: std::fs::read_to_string(data.join("context-files.jsonl")).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect() };
        st.kept = std::fs::read(data.join("page/kept.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();

        st.folders = crate::shelf::read(&data);

        let files = Files::new(data.join("files"));
        for map in files.maps() {
            // A map that could not be read keeps its files.
            if map == SHELF || (!st.maps.contains_key(&map) && data.join(format!("{map}.json")).exists()) { continue }
            files.clean(&map, &st.maps.get(&map).map(|m| m.turns().flat_map(files_of).collect()).unwrap_or_default());
        }
        // Files taken out of the shared context stay while a chat still shows that it got them.
        if !unread {
            let used = st.every.files.iter().chain(st.maps.values().flat_map(|m| m.context_files.iter().chain(m.boxes.iter().flat_map(|b| b.files.iter())).chain(m.turns().flat_map(|t| t.told_files())))).map(|f| f.id.clone()).collect();
            files.clean(SHELF, &used);
        }
        Ok(Arc::new(App { phone: Default::default(), config, files, keys: Keys::default(), port: OnceLock::new(), state: Mutex::new(st), requests: Default::default(), status: watch::channel(vec![]).0, picker: OnceLock::new(), browser: OnceLock::new(), teleports: Default::default(), shells: Default::default(), catalogs: Default::default(), codex: Default::default(), work: tokio::runtime::Handle::current(), _lock: lock }))
    }

    pub fn hosts(&self) -> [String; 2] { let p = self.port.get().copied().unwrap_or(0); [format!("localhost:{p}"), format!("127.0.0.1:{p}")] }
    pub fn file_of(&self, map: &str) -> PathBuf { self.config.data.join(format!("{map}.json")) }
    pub fn imports(&self) -> PathBuf { self.config.data.join("imports") }
    pub fn import_of(&self, map: &str) -> PathBuf { self.imports().join(format!("{map}.jsonl")) }

    /// quiet = not a reason to move it up the list.
    pub fn save(self: &Arc<Self>, st: &mut State, map: &str, quiet: bool) {
        self.tell_status(st);
        let Some(m) = st.maps.get_mut(map) else { return };
        if !quiet { m.updated = now(); }
        let done = serde_json::to_vec(m).map_err(std::io::Error::other).and_then(|b| write_whole(&self.file_of(map), &b));
        if let Err(e) = done { eprintln!("Could not save a map: {e}"); }
    }
    pub fn own(&self, st: &mut State, id: &str) {
        if !st.own.insert(id.into()) { return }
        let _ = std::fs::OpenOptions::new().create(true).append(true).open(self.config.data.join("sessions.txt")).and_then(|mut f| writeln!(f, "{id}"));
    }

    /// Changes what every chat should know.
    pub fn set_context(&self, st: &mut State, text: String, files: Vec<File>) -> std::io::Result<()> {
        st.every = Every { text, files };
        let list: Vec<String> = st.every.files.iter().map(|f| json!(f).to_string()).collect();
        write_whole(&self.config.data.join("context.md"), st.every.text.as_bytes())?;
        write_whole(&self.config.data.join("context-files.jsonl"), list.join("\n").as_bytes())?;
        self.tell_all(st, &json!({ "type": "context", "text": st.every.text, "files": st.every.files }));
        Ok(())
    }
    /// Saves what the page remembers.
    pub fn keep(&self, st: &State) -> std::io::Result<()> {
        std::fs::create_dir_all(self.config.data.join("page"))?;
        write_whole(&self.config.data.join("page/kept.json"), &serde_json::to_vec(&st.kept).unwrap_or_default())
    }

    /* live updates */

    pub fn tell(self: &Arc<Self>, st: &mut State, map: &str, data: Value) {
        let line = format!("data: {data}\n\n");
        for l in st.listeners.iter().filter(|l| l.map == map) { l.send(&line); }
        if data["type"] != "delta" { self.tell_status(st); }
    }
    pub fn tell_all(&self, st: &State, data: &Value) {
        let line = format!("data: {data}\n\n");
        for l in &st.listeners { l.send(&line); }
    }
    pub fn tell_page(&self, st: &State, page: &str, data: &Value) -> bool {
        let line = format!("data: {data}\n\n");
        st.listeners.iter().filter(|l| l.page.as_deref() == Some(page)).map(|l| l.send(&line)).count() > 0
    }
    pub fn tell_turn(self: &Arc<Self>, st: &mut State, at: &At) {
        if let Some(t) = st.turn(at) { let data = json!({ "type": "turn", "node": at.node, "turn": t }); self.tell(st, &at.map, data); }
    }
    pub fn tell_boxes(self: &Arc<Self>, st: &mut State, map: &str) {
        let Some(m) = st.maps.get_mut(map) else { return };
        let inside: serde_json::Map<String, Value> = m.turns().filter_map(|t| Some((t.id.clone(), t.frame.clone()?.into()))).collect();
        m.boxes.retain(|b| inside.values().any(|v| v == &b.id));
        let data = json!({ "type": "boxes", "boxes": m.boxes, "inside": inside });
        self.tell(st, map, data);
    }
    pub fn set_usage(&self, st: &mut State, who: &str, hours: Option<f64>, week: Option<f64>) {
        st.usage.insert(who.into(), json!({ "hours": hours, "week": week }));
        self.tell_all(st, &json!({ "type": "usage", "usage": st.usage }));
    }

    /// Goes to every open page, a moment later, so that a chat the person has in front of them is marked as seen before it is counted.
    pub fn tell_status(self: &Arc<Self>, st: &mut State) {
        if std::mem::replace(&mut st.status_due, true) { return }
        let app = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let st = &mut *app.state.lock();
            st.status_due = false;
            app.tell_maps(st);
            let chats = status_list(st);
            let now = Value::from(chats.clone()).to_string();
            if now == st.status_sent { return }
            st.status_sent = now;
            app.tell_all(st, &json!({ "type": "chats", "chats": chats }));
            app.status.send_replace(chats);
        });
    }
    /// The list of maps goes once to each window, which shows it beside its panes.
    fn tell_maps(&self, st: &mut State) {
        if st.windows.is_empty() { return st.maps_sent.clear() }
        let now = crate::shelf::list(st).to_string();
        if now == st.maps_sent { return }
        for (_, tx) in st.windows.values() { let _ = tx.send(format!("event: maps\ndata: {now}\n\n")); }
        st.maps_sent = now;
    }
    pub fn see(self: &Arc<Self>, st: &mut State, map: &str, turns: &[String]) {
        let seen: Vec<String> = turns_mut(st.maps.get_mut(map)).filter(|t| t.unseen && turns.contains(&t.id)).map(|t| { t.unseen = false; t.id.clone() }).collect();
        if seen.is_empty() { return }
        self.save(st, map, true);
        self.tell(st, map, json!({ "type": "seen", "turns": seen }));
    }

    /// Whether an address of this server shows something in a window, rather than downloading it.
    pub fn shows(&self, path: &str) -> bool {
        let p: Vec<&str> = path.split('/').collect();
        let ["", "api", "maps", map, "files", id] = p[..] else { return false };
        good_id(map) && self.files.find(map, id).is_some_and(|f| !f.info.kind.is_empty() || f.info.name.to_lowercase().ends_with(".svg"))
    }

    /* places */

    /// The folder a map was started in. The one the server was started with stands in for a folder that is gone.
    pub fn folder_of(&self, m: &Map) -> PathBuf { m.folder.as_ref().map(PathBuf::from).filter(|f| f.exists()).unwrap_or_else(|| self.config.folder.clone()) }
    pub fn place_of(&self, m: &Map, folder: impl AsRef<Path>) -> Place { place(&self.folder_of(m), folder.as_ref()) }
    pub fn home_of(&self, m: &Map) -> Value {
        let folder = self.folder_of(m);
        let mut home = serde_json::to_value(place(&folder, &folder)).unwrap();
        home["git"] = trees::at(&folder).repo.is_some().into();
        home
    }

    /// Stops everything that runs and saves the maps it was for.
    pub fn shutdown(self: &Arc<Self>) {
        let _here = self.work.enter();
        let st = &mut *self.state.lock();
        for j in st.jobs.values() { match j { Job::Claude(j) => j.kill(), Job::Codex(j) => j.kill(), Job::Brief { stop, .. } => { stop.send_replace(true); } } }
        st.guide.stop();
        self.teleports.stop_all();
        self.shells.stop_all();
        let busy: Vec<String> = st.maps.values().filter(|m| m.nodes.iter().any(|n| n.turns.last().is_some_and(Turn::running))).map(|m| m.id.clone()).collect();
        for m in busy { self.save(st, &m, false); }
        crate::proc::end_all();
    }
}
pub fn place(home: &Path, folder: &Path) -> Place {
    let (here, main) = (trees::at(folder), trees::at(home));
    Place { folder: show(folder), branch: here.branch, tree: (here.root != main.root).then(|| show(&here.root)) }
}

/// The chats on every map that are at work, wait for the person, or ended without the person having looked. Agents are
/// left out while only Claude talks to them, since the chat that started them stands for them, unless they wait for the person.
pub fn status_list(st: &State) -> Vec<Value> {
    let line = |s: &str| clip(&squash(s), 160);
    let mut out = vec![];
    for m in st.maps.values() {
        for n in &m.nodes {
            let Some(t) = n.turns.last() else { continue };
            let works = t.running();
            let asks = works && !t.asks.is_empty();
            if !works && !t.unseen { continue }
            if n.sub.is_some() && !asks && (t.by.as_deref() == Some("claude") || n.turns.len() == 1) { continue }
            out.push((t.at.unwrap_or(0), json!({ "map": m.id, "on": m.title, "turn": t.id, "title": line(n.title()), "latest": if n.turns.len() > 1 { line(t.name.as_ref().unwrap_or(&t.prompt)) } else { String::new() }, "at": t.at.unwrap_or(0),
                "state": if asks { "needs" } else if works { "working" } else if t.status == "failed" { "failed" } else { "done" } })));
        }
    }
    out.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
    out.into_iter().map(|(_, v)| v).collect()
}
