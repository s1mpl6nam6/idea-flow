//! Starting and stopping prompts: what a chat already knows, what it is given, and which engine runs it.
use crate::combine::{self, Other, quoted};
use crate::commands::{self, Command};
use crate::context::{News, news};
use crate::files::{From, SHELF, files_of};
use crate::model::*;
use crate::state::*;
use crate::util::*;
use crate::{claude, codex, sessions, trees};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const STYLE: &str = "The person is talking to you through a branching chat canvas. Replies are shown as Markdown, with LaTeX between $ or $$ signs. Answer in full in your reply text. To show the person a picture, drawing, chart or page, put it in the reply itself: ![title](/path/to/file) for a png, jpg, gif, webp, svg, html or pdf file (path in <> if it has spaces), or the source in a ```svg block or in a ```html block that starts with <!doctype html>. Drawings and pages appear on white. Pages can run scripts but must be one self-contained file: no storage or network, except scripts and styles from cdnjs, jsdelivr and unpkg.";
const SHARED: &str = " Other chats may be working in this folder too, so to work on another git branch, enter a new worktree and leave the branch checked out here as it is.";
const SHARED_CODEX: &str = " Other chats may be working in this folder too, so leave the git branch that is checked out here as it is.";
pub const NO_KEY: &str = "There is no API key for this model. Add one under Options, or choose a model from your plan.";

/* Chats of the same family can carry on each other's saved sessions. A chat that changes family is passed on as text. */

pub fn family(model: &str) -> &'static str { if model.starts_with("codex:") { "codex" } else if model.starts_with("openai:") { "openai" } else if model.starts_with("ollama:") { "ollama" } else { "claude" } }
pub fn by_claude(model: &str) -> bool { family(model) == "claude" }
pub fn key_for(model: &str) -> Option<&'static str> { if model.starts_with("claude-api:") { Some("anthropic") } else if model.starts_with("openai:") { Some("openai") } else { None } }

/// Every turn leading up to (not including) `turn`, oldest first, across parent branches.
pub fn history<'a>(m: &'a Map, node: &str, turn: &str) -> Vec<&'a Turn> {
    let mut parts = vec![];
    let Some(mut n) = m.node(node) else { return vec![] };
    let mut stop = n.turns.iter().position(|t| t.id == turn).unwrap_or(n.turns.len());
    loop {
        parts.push(&n.turns[..stop]);
        let Some(up) = n.parent.as_ref().filter(|_| n.sub.is_none()).and_then(|p| m.node(p)) else { break };
        stop = up.turns.iter().position(|t| Some(&t.id) == n.from.as_ref()).map(|i| i + 1).unwrap_or(0);
        n = up;
    }
    parts.into_iter().rev().flatten().collect()
}

/// What an engine needs to run a prompt.
pub struct Run {
    /// The turn whose saved session it carries on from.
    pub base: Option<Turn>,
    pub prompt: String,
    /// What goes along before the prompt: files, shared context, notes.
    pub blocks: Vec<Value>,
    /// Folders outside its own that it may read.
    pub dirs: Vec<String>,
    pub instructions: String,
    /// One of Codex's own commands: its name, what was written after it, and whether earlier replies are not in its session.
    pub command: Option<(String, String, bool)>,
}

/// What combining would pass on, with the turn `from` as the chat that is carried on.
pub fn combined(app: &App, m: &Map, from: &str, ids: &[String]) -> Result<Vec<With>, Refused> {
    need(!ids.is_empty() && ids.len() <= 30, "Choose the chats to combine.")?;
    let line = |id: &str| -> Result<(String, Vec<&Turn>), Refused> {
        let node = m.node_of(id).ok_or_else(|| Refused::new(404, "One of these chats no longer exists."))?;
        let mut l = history(m, &node.id, id);
        l.push(m.turn(id).unwrap());
        Ok((node.title().to_string(), l))
    };
    let base = line(from)?.1;
    let mut seen = HashSet::from([from]);
    let others = ids.iter().filter(|id| seen.insert(id)).map(|id| line(id).map(|(title, line)| Other { title, line })).collect::<Result<Vec<_>, _>>()?;
    need_or(!others.iter().map(|o| &o.line).chain([&base]).any(|l| l.last().is_some_and(|t| t.running())), 409, "Wait until these chats have finished.")?;
    Ok(combine::gather(base, others, |id| app.files.path_of(&m.id, id)))
}

/// Runs a prompt, after summarizing the chats combined into it if the person asked for that.
pub fn begin(app: &Shared, st: &mut State, at: &At) {
    let Some(t) = st.turn_mut(at) else { return };
    let list: Vec<With> = t.with.iter().filter(|w| w.brief && !w.done).cloned().collect();
    if list.is_empty() { return run(app, st, at) }
    (t.status, t.reply, t.error, t.unseen) = ("running".into(), String::new(), None, false);
    t.tools.clear();
    t.asks.clear();
    let (id, (stop, stopped)) = (st.next(), tokio::sync::watch::channel(false));
    st.jobs.insert(id, Job::Brief { stop, stopped: false });
    st.running.insert(at.turn.clone(), id);
    app.save(st, &at.map, false);
    app.tell_turn(st, at);
    let (app, at) = (app.clone(), at.clone());
    tokio::spawn(async move {
        let c = &app.config;
        // Waits for all of them, so that those that worked are not made again if one fails.
        let all = futures_util::future::join_all(list.into_iter().map(|w| combine::summarize(w, c.claude.clone(), claude::env(None), c.data.clone(), c.extra.clone(), stopped.clone()))).await;
        let st = &mut *app.state.lock();
        let stopped = matches!(st.jobs.remove(&id), Some(Job::Brief { stopped: true, .. }));
        st.running.remove(&at.turn);
        let Some(t) = st.turn_mut(&at) else { return };
        let mut error = None;
        for r in all {
            match r {
                Ok(r) => {
                    for w in t.with.iter_mut().filter(|w| w.from == r.from) { w.text = r.text.clone(); w.done = true; }
                    // This counts for the turn, but is not part of its context.
                    let mut one = sessions::Calls::new();
                    sessions::call(&mut one, "", &r.usage);
                    let u = one.values().next().copied().unwrap_or_default();
                    let sp = t.spent.get_or_insert(None).get_or_insert_with(Spent::default);
                    (sp.calls, sp.fresh, sp.read, sp.write, sp.out, sp.think) = (sp.calls + 1, sp.fresh + u.fresh, sp.read + u.read, sp.write + u.write, sp.out + u.out, sp.think + u.think);
                    sp.cost = Some(sp.cost.unwrap_or(0.0) + r.cost);
                }
                Err(e) => { error.get_or_insert(e); }
            }
        }
        if !stopped && error.is_none() { return run(&app, st, &at) }
        if stopped { t.status = "stopped".into(); } else { (t.status, t.unseen, t.error) = ("failed".into(), true, error); }
        t.settle_spent();
        app.save(st, &at.map, false);
        app.tell_turn(st, &at);
    });
}

pub fn run(app: &Shared, st: &mut State, at: &At) {
    let Some((m, turn)) = st.maps.get(&at.map).and_then(|m| Some((m, m.node(&at.node)?.turns.iter().find(|t| t.id == at.turn)?))) else { return };
    let (home, claude) = (show(&app.folder_of(m)), by_claude(&turn.model));
    let past = history(m, &at.node, &at.turn);
    // Resume from the nearest turn that has a session (or an imported transcript to cut). Turns after it (stopped or failed ones, or ones whose
    // session file Claude Code has cleaned up, or that another family of models wrote) are passed along as text, so the context is never lost.
    let from = past.iter().rposition(|t| (t.session.is_some() || t.cut.is_some() || t.file.is_some()) && family(&t.model) == family(&turn.model));
    let base = from.map(|i| past[i].clone());
    let loose: Vec<&Turn> = past[from.map_or(0, |i| i + 1)..].iter().copied().filter(|t| !t.reply.is_empty() || t.status == "done").collect();
    let named = |t: &Turn| if t.files.is_empty() { String::new() } else { format!("[Attached: {}]\n", t.files.iter().map(|f| f.name.as_str()).collect::<Vec<_>>().join(", ")) };
    let text = loose.iter().map(|t| format!("<user>\n{}{}{}{}\n</user>\n<assistant>\n{}{}\n</assistant>", combine::words(&t.with), named(t), quoted(t), t.prompt, t.reply, combine::changed(t))).collect::<Vec<_>>().join("\n");
    let began = turn.began.clone().filter(|b| !b.is_empty()).unwrap_or_else(|| home.clone());
    // Claude Code knows its commands. For Codex they are written out.
    let command = if claude { None } else { commands::expand(Path::new(&began), &turn.prompt) };
    let now = match &command { Some(Command::Text(t)) => t.clone(), _ => turn.prompt.clone() };
    let command = command.and_then(|c| match c { Command::BuiltIn { name, args } => Some((name, args, !loose.is_empty())), _ => None });
    let prompt = format!("{}{}{}{now}", if text.is_empty() { String::new() } else { format!("<earlier_conversation>\n{text}\n</earlier_conversation>\n\n") }, combine::words(&turn.with), quoted(turn));
    let files: Vec<File> = loose.iter().copied().chain([turn]).flat_map(|t| t.files.iter().cloned()).collect();
    let any = past.iter().copied().chain([turn]).any(|t| !t.files.is_empty() || t.with.iter().any(|w| w.files));

    let place = app.place_of(m, &began);
    // The history says it was somewhere else, and Claude goes by that unless it is told.
    let moved = base.as_ref().and_then(|b| {
        let folder = b.began.clone().unwrap_or(home);
        let branch = b.place.as_ref().map(|p| p.branch.clone()).unwrap_or_else(|| place.branch.clone());
        (folder != began || branch != place.branch).then(|| format!("[From Idea flow, not typed by the person: this chat now works in {began}{}. Use this folder and not {}. Files may differ from what you saw earlier.]",
            place.branch.as_ref().map(|b| format!(", on git branch {b}")).unwrap_or_default(), if folder == began { "the branch from before" } else { &folder }))
    });
    // Tried before, and it was refused.
    let paths_only = turn.toolset() != "none" && re!(r"(?i)image|pdf|document|page|too (large|long)").is_match(turn.error.as_deref().unwrap_or(""));
    let mine = if files.is_empty() { crate::files::Given { out: vec![], notes: vec![], room: crate::files::TOTAL } } else { app.files.blocks(&at.map, &files, paths_only, claude) };
    let mut shared = vec![];
    let has = base.as_ref().and_then(|b| b.knows.clone());
    // Turned off, the chat gets nothing new. What it got before stays in its history, and counts as had when this is turned on again.
    let new = if turn.no_context { News { knows: has.clone().unwrap_or_default(), told: None, note: None } } else { news(has.as_ref(), &st.every, m, m.frame(turn.frame.as_deref()), |fresh, had| {
        let g = app.files.given(SHELF, fresh, paths_only, mine.room, claude);
        shared = g.out;
        fresh.iter().map(|f| f.id.clone()).zip(g.notes).chain(had.iter().map(|f| (f.id.clone(), format!("- {} (you have this from earlier in this chat)", app.files.path_of(SHELF, &f.id).unwrap_or_else(|| f.name.clone()))))).collect()
    }) };
    let mut dirs: Vec<String> = if any { vec![show(&app.files.dir(&at.map))] } else { vec![] };
    for f in past.iter().flat_map(|t| t.told_files()).chain(new.told.iter().flat_map(|t| t.files())) {
        let d = app.files.dir(SHELF).join(&f.id);
        if d.exists() && !dirs.contains(&show(&d)) { dirs.push(show(&d)); }
    }
    let line = |s: String| json!({ "type": "text", "text": s });
    // A command may not pass the note on, so it comes again with the next prompt.
    let missed = new.note.is_some() && if claude { prompt.starts_with('/') } else { command.is_some() };
    let blocks: Vec<Value> = shared.into_iter().chain(new.note.map(line)).chain(mine.out).chain(moved.map(line)).collect();
    let instructions = format!("{STYLE}{}", if trees::at(&began).repo.is_some() && turn.toolset() == "full" { if claude { SHARED } else { SHARED_CODEX } } else { "" });
    let knows = if missed || turn.no_context { has } else { Some(new.knows) };

    let no_key = key_for(&turn.model).is_some_and(|k| app.keys.get(k).is_none());
    let old = files_of(&Turn { files: vec![], ..turn.clone() });
    for id in old { app.files.remove(&at.map, &id); }
    let t = st.turn_mut(at).unwrap();
    t.began = Some(began);
    if t.before.is_none() { t.before = Some(place.clone()); }
    t.place = Some(place);
    (t.status, t.reply, t.shown, t.error, t.session, t.file, t.sent, t.unseen) = ("running".into(), String::new(), None, None, None, None, None, false);
    t.tools.clear();
    t.asks.clear();
    t.marks.retain(|h| h.part == "prompt"); // the reply the others were on is being replaced
    (t.knows, t.told) = (knows, new.told);
    if no_key {
        (t.status, t.error, t.unseen) = ("failed".into(), Some(NO_KEY.into()), true);
        t.settle_spent();
        app.save(st, &at.map, false);
        return app.tell_turn(st, at);
    }
    let r = Run { base, prompt, blocks, dirs, instructions, command };
    if claude { claude::run(app, st, at, r) } else { codex::run(app, st, at, r) }
}

pub fn stop(app: &Shared, st: &mut State, turn: &str) {
    let Some(id) = st.running.get(turn).copied() else { return };
    match st.jobs.get_mut(&id) {
        Some(Job::Brief { stop, stopped }) => { *stopped = true; stop.send_replace(true); }
        Some(Job::Claude(_)) => { claude::with(app, st, id, |st, j| j.stop(app, st, turn)); }
        Some(Job::Codex(_)) => { codex::with(app, st, id, |st, j| j.stop(app, st)); }
        None => {}
    }
}

/* what Claude shows */

fn shows(f: &str) -> bool { re!(r"(?i)\.(png|jpe?g|gif|webp|svg|html?|pdf)$").is_match(f) }
/// Takes out blocks of code, which show their source and not what it names.
fn without_code(s: &str) -> String {
    let (mut out, mut open) = (vec![], None);
    for l in s.split('\n') {
        let t = l.trim_start_matches(' ');
        match open {
            Some(fence) => if t.starts_with(fence) { open = None; },
            None => if let Some(fence) = ["```", "~~~"].into_iter().find(|f| t.starts_with(f)) { open = Some(fence); } else { out.push(l); },
        }
    }
    out.join("\n")
}
/// Copies the files a reply shows, as in ![title](chart.png), so it still shows them once they are changed or gone.
pub fn keep_shown(app: &Shared, st: &mut State, at: &At) {
    let Some(m) = st.maps.get(&at.map) else { return };
    let Some(t) = st.turn(at) else { return };
    let base = t.place.as_ref().map(|p| p.folder.clone()).or(t.began.clone()).map(PathBuf::from).unwrap_or_else(|| app.folder_of(m));
    let mut shown = t.shown.clone().unwrap_or_default();
    let mut changed = false;
    for c in re!(r"!\[[^\]\n]*\]\(\s*(<[^<>\n]+>|(?:[^()\s]|\([^()\s]*\))+)").captures_iter(&without_code(&t.reply)) {
        let to = c[1].strip_prefix('<').unwrap_or(&c[1]);
        let to = to.strip_suffix('>').unwrap_or(to);
        let key = unescape(to).unwrap_or_else(|| to.to_string());
        if !shows(&key) || re!(r"(?i)^(https?|data):").is_match(&key) { continue }
        let file = resolve(&base, untilde(key.strip_prefix("file://").unwrap_or(&key)));
        let Ok(meta) = file.metadata() else { continue }; // not there: the page says so
        let stamp = Some(format!("{} {}", sessions::millis(&meta), meta.len()));
        let old = shown.get(&key).cloned();
        if !meta.is_file() || old.as_ref().is_some_and(|o| o.stamp == stamp) { continue }
        let Some(kept) = app.files.keep(&at.map, &file.file_name().unwrap_or_default().to_string_lossy(), From::Disk(&file)) else { continue };
        shown.insert(key, File { stamp, ..kept });
        changed = true;
        if let Some(o) = old { app.files.remove(&at.map, &o.id); }
    }
    if !changed { return }
    app.tell(st, &at.map, json!({ "type": "shown", "node": at.node, "turn": at.turn, "shown": shown }));
    st.turn_mut(at).unwrap().shown = Some(shown);
}
/// Moves the pictures a tool gave back out of the step and into files.
pub fn keep_pictures(app: &App, map: &str, s: &mut Step) {
    let images = std::mem::take(&mut s.images);
    if images.is_empty() { return }
    s.pics = Some(images.iter().enumerate().filter_map(|(i, x)| {
        let ext = re!(r"^image/([A-Za-z0-9_]+)").captures(&x.kind).map(|c| c[1].to_string()).unwrap_or("png".into());
        app.files.keep(map, &format!("{}-{}.{ext}", s.name.strip_prefix("mcp__").unwrap_or(&s.name), i + 1), From::Data(&B64.decode(&x.data).ok()?))
    }).collect());
}
/// Claude Code's own artifacts are published from a file, which is shown here too.
pub fn keep_artifact(app: &App, map: &str, s: &mut Step, file: &str, folder: &str) {
    if s.error || !shows(file) { return }
    let file = resolve(Path::new(folder), file);
    if let Some(f) = app.files.keep(map, &file.file_name().unwrap_or_default().to_string_lossy(), From::Disk(&file)) { s.pics = Some(vec![f]); }
}

/// Usage of turns from before it was counted. Looks it up in what Claude Code has saved, once per turn. Takes the lock
/// only at the start and the end, so nothing else has to wait.
pub fn recall(app: &Shared, map: &str) {
    let list: Vec<Turn> = {
        let st = &mut *app.state.lock();
        let Some(m) = st.maps.get(map) else { return };
        let list: Vec<Turn> = m.turns().filter(|t| t.spent.is_none() && !t.running()).cloned().collect();
        if list.is_empty() || !st.recalling.insert(map.into()) { return }
        list
    };
    let saved: HashMap<String, PathBuf> = sessions::files().into_iter().map(|f| (f.id, f.file)).collect();
    let last = |f: &Path| sessions::lines_of(f).ok().and_then(sessions::last_spent);
    let mut imported: Option<Vec<Turn>> = None;
    let mut found: Vec<(String, Option<Spent>)> = vec![];
    for t in list {
        let spent = if let Some(f) = t.session.as_ref().and_then(|s| saved.get(s)) { last(f) }
            else if let Some(f) = &t.file { last(&app.imports().join(f)) }
            else if t.cut.is_some() { imported.get_or_insert_with(|| sessions::lines_of(&app.import_of(map)).map(|l| sessions::parsed(l).turns).unwrap_or_default()).iter().find(|x| x.cut == t.cut).and_then(|x| x.spent.clone().flatten()) }
            else { None };
        found.push((t.id, spent));
    }
    let st = &mut *app.state.lock();
    st.recalling.remove(map);
    let mut told = serde_json::Map::new();
    for t in turns_mut(st.maps.get_mut(map)).filter(|t| t.spent.is_none() && !t.running()) {
        if let Some((id, spent)) = found.iter().find(|f| f.0 == t.id) { t.spent = Some(spent.clone()); told.insert(id.clone(), json!(spent)); }
    }
    app.save(st, map, true);
    app.tell(st, map, json!({ "type": "spents", "spent": told }));
}
