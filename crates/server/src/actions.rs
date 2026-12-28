//! What the person does to a map: prompts, answers, boxes, colors and so on. Each takes the map's id and what the page sent.
use crate::files::SHELF;
use crate::model::*;
use crate::run::{self, NO_KEY};
use crate::state::*;
use crate::util::*;
use crate::{claude, codex, combine, notes, sessions, trees};
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

type Done = Result<Value, Refused>;
fn ok() -> Done { Ok(json!({ "ok": true })) }
fn gone(text: &str) -> Refused { Refused::new(404, text) }
const NO_MAP: &str = "That map no longer exists.";
const NO_CHAT: &str = "That chat no longer exists.";
const BUSY: &str = "The last reply in this chat is still being written.";
/// The last two only with some GPT models.
const EFFORTS: [&str; 9] = ["", "none", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

pub fn modes(app: &App) -> Vec<&'static str> {
    let mut m = vec!["default", "acceptEdits", "plan", "auto"];
    if app.config.skip { m.push("bypassPermissions"); }
    m
}
pub fn map<'a>(st: &'a State, id: &str) -> Result<&'a Map, Refused> { st.maps.get(id).ok_or_else(|| gone(NO_MAP)) }

/// A folder this map may work in: its own, or another copy of the same project.
fn good_folder(app: &App, m: &Map, folder: &str) -> Result<PathBuf, Refused> {
    let (home, dir) = (app.folder_of(m), PathBuf::from(folder));
    if dir == home { return Ok(home) }
    let repo = if dir.is_absolute() && dir.exists() { trees::at(&dir).repo } else { None };
    need(repo.is_some() && repo == trees::at(&home).repo, "That folder is not part of this project.")?;
    Ok(dir)
}
pub fn good_context(text: &str) -> Result<String, Refused> {
    need_or(units(text) <= 50000, 413, "Context can be up to 50,000 characters.")?;
    Ok(text.trim().into())
}
fn once(v: &Value) -> Vec<String> { let mut seen = HashSet::new(); strings(v).into_iter().filter(|x| seen.insert(x.clone())).collect() }
pub fn good_shared(app: &App, v: &Value) -> Result<Vec<File>, Refused> {
    need(v.is_array(), "Expected files.")?;
    let ids = once(v);
    need(ids.len() <= 20, "Context can have up to 20 files.")?;
    ids.iter().map(|id| app.files.find(SHELF, id).map(|f| File { shared: true, ..f.info }).ok_or_else(|| Refused::new(400, "A file is missing. Add it again."))).collect()
}

pub fn new_map(app: &Shared, only_if_empty: bool) -> Done {
    let st = &mut *app.state.lock();
    if only_if_empty { if let Some(id) = st.maps.keys().next() { return Ok(json!({ "id": id })) } }
    let m = Map { id: uuid(), title: "New chat".into(), updated: now(), folder: Some(show(&app.config.folder)), ..Default::default() };
    let id = m.id.clone();
    st.maps.insert(id.clone(), m);
    app.save(st, &id, false);
    Ok(json!(st.maps[&id]))
}

/// Copies a saved Claude Code chat into a new map, as one card. folder = where to work, if not where the chat was.
pub fn import(app: &Shared, b: &Value, folder: Option<&Path>) -> Done {
    let session = s(b, "session");
    need(good_id(session), "Bad chat id.")?;
    let chat = sessions::read(session).ok_or_else(|| gone(NO_CHAT))?;
    need(!chat.turns.is_empty(), "There is nothing to show in that chat.")?;
    let title = Some(text(&b["title"], 60)).filter(|t| !t.is_empty()).unwrap_or_else(|| clip(&squash(&chat.turns[0].prompt), 60));
    let node = |turns| Node { id: format!("n{}", uuid()), turns, ..Default::default() };
    let mut m = Map { id: uuid(), title, updated: now(), folder: folder.map(show).or(chat.folder), nodes: vec![node(chat.turns)], ..Default::default() };
    std::fs::write(app.import_of(&m.id), chat.lines.join("\n") + "\n")?;
    // Agents it started become cards of their own, under the turn or the agent that started them.
    let mut left: Vec<_> = sessions::agents(session, None).into_iter().filter(|a| a.tool.is_some()).collect();
    loop {
        let before = left.len();
        for a in std::mem::take(&mut left) {
            let from = m.nodes.iter().find_map(|n| Some((n.id.clone(), n.turns.iter().find(|t| t.tools.iter().any(|x| x.id == a.tool))?.id.clone())));
            let Some((parent, from)) = from else { left.push(a); continue };
            let mut turns = sessions::parsed(a.lines.clone()).turns;
            let Some(last) = turns.last().map(|t| format!("sub-{}.jsonl", t.id)) else { continue };
            for t in &mut turns { (t.cut, t.rewrite, t.by, t.agent) = (None, true, Some("claude".into()), Some(if a.kind == "general-purpose" { String::new() } else { a.kind.clone() })); }
            std::fs::write(app.imports().join(&last), a.lines.join("\n") + "\n")?;
            turns.last_mut().unwrap().file = Some(last);
            m.nodes.push(Node { parent: Some(parent), from: Some(from), sub: Some(Agent { task: a.task, tool: a.tool, kind: a.kind, title: a.title }), ..node(turns) });
        }
        if left.len() == before || left.is_empty() { break }
    }
    let id = m.id.clone();
    for x in turns_mut(Some(&mut m)).flat_map(|t| &mut t.tools) { run::keep_pictures(app, &id, x); }
    let all: Vec<At> = m.nodes.iter().flat_map(|n| n.turns.iter().map(|t| At { map: id.clone(), node: n.id.clone(), turn: t.id.clone() })).collect();
    let st = &mut *app.state.lock();
    st.maps.insert(id.clone(), m);
    for at in all { run::keep_shown(app, st, &at); }
    app.save(st, &id, false);
    Ok(json!({ "id": id }))
}

pub fn act(app: &Shared, id: &str, action: &str, b: &Value) -> Done {
    // Git can take long, so this one does not hold the lock.
    if action == "worktree" { return worktree(app, id, b) }
    let st = &mut *app.state.lock();
    map(st, id)?;
    match action {
        "prompt" => prompt(app, st, id, b),
        "retry" => retry(app, st, id, b),
        "answer" => answer(app, st, id, b),
        "folder" => folder(app, st, id, b),
        "color" => color(app, st, id, b),
        "name" => name(app, st, id, b),
        "box" => change_box(app, st, id, b),
        "context" => map_context(app, st, id, b),
        "undo-box" => undo_box(app, st, id, b),
        "note" => note(app, st, id, b),
        "highlight" => highlight(app, st, id, b),
        "delete" => delete(app, st, id, b),
        "rename" => rename(app, st, id, b),
        "star" => crate::shelf::star(app, st, id, b),
        "group" => crate::shelf::group(app, st, id, b),
        "delete-map" => delete_map(app, st, id),
        // The person has looked at these turns, so they no longer count as newly completed.
        "seen" => { need(b["turns"].is_array(), "Nothing was selected.")?; app.see(st, id, &strings(&b["turns"])); ok() }
        "stop" => {
            if let Some(t) = st.maps[id].node(s(b, "node")).and_then(|n| n.turns.last()).map(|t| t.id.clone()) { run::stop(app, st, &t); }
            ok()
        }
        _ => Err(gone("Not found.")),
    }
}

/// Adds a turn to `node`. If that node does not exist yet it is created under `parent`, after turn `from`.
fn prompt(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    let m = &st.maps[id];
    let ids = if b["files"].is_array() { once(&b["files"]) } else { vec![] };
    need(ids.len() <= 20, "You can attach up to 20 files at once.")?;
    let files = ids.iter().map(|f| app.files.find(id, f).map(|f| f.info).ok_or_else(|| Refused::new(400, "An attached file is missing. Add it again."))).collect::<Result<Vec<File>, _>>()?;
    let mut prompt = text(&b["prompt"], 200_000);
    if prompt.is_empty() && !files.is_empty() {
        let what = if files.iter().all(|f| f.view || f.kind.starts_with("image/")) { "image" } else { "file" };
        prompt = format!("See the attached {what}{}.", if files.len() > 1 { "s" } else { "" });
    }
    need(!prompt.is_empty(), "Write a prompt first.")?;
    let (node, model, mode, toolset, agent) = (s(b, "node"), s(b, "model"), s(b, "mode"), s(b, "toolset"), s(b, "agent"));
    need(good_id(node), "Bad node id.")?;
    need(good_name(model), "Unknown model.")?;
    need(run::key_for(model).is_none_or(|k| app.keys.get(k).is_some()), NO_KEY)?;
    need(!yes(b, "agent") || good_name(agent), "Unknown agent.")?;
    need(mode.is_empty() || modes(app).contains(&mode), "That permission mode is not available.")?;
    need(EFFORTS.contains(&s(b, "effort")), "Unknown effort.")?;
    need(toolset.is_empty() || claude::TOOLSETS.contains(&toolset), "Unknown tool set.")?;

    let (parent, from) = (some(b, "parent").filter(|p| !p.is_empty()), some(b, "from"));
    let old = m.node(node);
    let is_new = old.is_none();
    if is_new && let Some(p) = &parent {
        let up = m.node(p).ok_or_else(|| gone(NO_CHAT))?;
        let t = up.turns.iter().find(|t| Some(&t.id) == from.as_ref()).ok_or_else(|| gone("That reply no longer exists."))?;
        need_or(!t.running(), 409, "Wait for that reply to finish first.")?;
    }
    let last = old.and_then(|n| n.turns.last()).cloned();
    if let Some(t) = last.as_ref().filter(|t| t.running()) && old.is_some_and(|n| n.sub.is_some())
        && let Some(job) = st.running.get(&t.id).copied() && matches!(st.jobs.get(&job), Some(Job::Claude(j)) if j.has_agent(node)) {
        need_or(t.sent.as_deref() != Some("waiting"), 409, "Your last message is still on its way.")?;
        claude::with(app, st, job, |st, j| j.message(app, st, node, &prompt, files));
        return ok();
    }
    need_or(!last.as_ref().is_some_and(Turn::running), 409, BUSY)?;
    // It starts where the turn before it ended, unless another place was chosen.
    let from = match old { Some(n) => n.from.clone(), None => parent.as_ref().and(from) };
    let prev = last.clone().or_else(|| from.as_ref().and_then(|f| m.turn(f)).cloned());
    let before = prev.as_ref().and_then(|t| t.place.clone()).unwrap_or_else(|| app.place_of(m, app.folder_of(m)));
    let began = if yes(b, "folder") { show(&good_folder(app, m, s(b, "folder"))?) } else { before.folder.clone() };
    if !Path::new(&began).exists() { return Err(Refused::with(409, format!("{began} no longer exists. Choose where to carry on."), json!({ "gone": true }))) }
    let place = app.place_of(m, &began);
    // `branch` is what the page showed the person. Someone may have switched that folder to another one since.
    if let Some(was) = b["branch"].as_str() && was != place.branch.as_deref().unwrap_or("") {
        let or = |b: &str| if b.is_empty() { "no branch".to_string() } else { b.to_string() };
        return Err(Refused::with(409, format!("This folder is now on {}, not {}.", or(place.branch.as_deref().unwrap_or("")), or(was)), json!({ "was": was, "now": place })));
    }
    let mut with = vec![];
    if is_new && yes(b, "with") {
        need(parent.is_some(), "Choose a chat to carry on from.")?;
        need(!prompt.starts_with('/'), "Start the combined chat with a normal message. Commands work after that.")?;
        with = run::combined(app, m, from.as_deref().unwrap_or(""), &strings(&b["with"]))?;
        need(!with.is_empty(), "The chat you carry on from already knows all of this.")?;
        for w in &mut with { w.brief = yes(b, "brief"); }
    }
    let turn = Turn {
        id: uuid(), began: Some(began), before: Some(before), place: Some(place), quote: Some(text(&b["quote"], 20000)).filter(|q| !q.is_empty()), model: model.into(),
        mode: Some(if mode.is_empty() { "default" } else { mode }.into()), agent: Some(if run::by_claude(model) { agent } else { "" }.into()), effort: Some(s(b, "effort").into()),
        toolset: Some(if toolset.is_empty() { "full" } else { toolset }.into()), no_context: b["context"] == false, at: Some(now()), files, with, color: last.as_ref().and_then(|t| t.color.clone()), frame: prev.and_then(|t| t.frame).filter(|id| m.frame(Some(id)).is_some_and(|b| !b.turns_only)), prompt, ..Default::default()
    };
    let at = At { map: id.into(), node: node.into(), turn: turn.id.clone() };
    if let Some(t) = &last { app.see(st, id, std::slice::from_ref(&t.id)); } // replying to it means it was read
    let title = clip(&squash(&turn.prompt), 60);
    let m = st.maps.get_mut(id).unwrap();
    if is_new { m.nodes.push(Node { id: node.into(), parent, from, ..Default::default() }); }
    m.nodes.iter_mut().find(|n| n.id == node).unwrap().turns.push(turn);
    let told = is_new.then(|| json!({ "type": "node", "node": m.node(node) }));
    if !m.named && m.nodes.len() == 1 && m.nodes[0].turns.len() == 1 {
        m.title = title.clone();
        app.tell(st, id, json!({ "type": "title", "title": title }));
    }
    if let Some(n) = told { app.tell(st, id, n); }
    run::begin(app, st, &at);
    ok()
}

/// Runs the last prompt of a chat again, for example after an error.
fn retry(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    let m = &st.maps[id];
    let turn = m.node(s(b, "node")).and_then(|n| n.turns.last()).ok_or_else(|| gone(NO_CHAT))?;
    need_or(!turn.running(), 409, BUSY)?;
    need_or(!m.nodes.iter().any(|n| n.from.as_ref() == Some(&turn.id) && n.sub.is_none()), 409, "Other chats already branch from this reply.")?;
    if let Some(f) = turn.began.as_ref().filter(|f| !Path::new(f).exists()) { return Err(Refused::new(409, format!("{f} no longer exists. Send the prompt again from another place."))) }
    let at = At { map: id.into(), node: s(b, "node").into(), turn: turn.id.clone() };
    run::begin(app, st, &at);
    ok()
}

/// The person's answer to something Claude is waiting on. Offers are looked up here, never taken from the page.
fn answer(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    let (node, which) = (s(b, "node"), s(b, "ask"));
    let turn = st.maps[id].node(node).and_then(|n| n.turns.last()).map(|t| t.id.clone()).ok_or_else(|| gone(NO_CHAT))?;
    let job = st.running.get(&turn).copied();
    let ask = job.and_then(|j| match st.jobs.get(&j)? { Job::Claude(j) => j.asks.get(which), Job::Codex(j) => j.asks.get(which), _ => None });
    let (Some(job), Some(ask)) = (job, ask.filter(|a| a.at.node == node)) else { return Err(Refused::new(409, "This chat is no longer waiting for that.")) };
    let mut answers = None;
    if yes(b, "allow") && let Some(questions) = ask.shown["questions"].as_array() {
        let mut all = serde_json::Map::new();
        for q in questions {
            let said = text(&b["answers"][s(q, "question")], 5000);
            need(!said.is_empty(), "Answer every question first.")?;
            all.insert(s(q, "question").into(), said.into());
        }
        answers = Some(Value::Object(all));
    }
    let a = Answer { allow: yes(b, "allow"), answers, offer: b["offer"].as_u64().and_then(|i| ask.offers.get(i as usize).cloned()), edits: yes(b, "edits"), message: text(&b["message"], 5000) };
    let at = ask.at.clone();
    let mode = if matches!(st.jobs.get(&job), Some(Job::Claude(_))) {
        claude::with(app, st, job, |st, j| { let ask = j.asks.shift_remove(which)?; let mode = j.answer(&ask, a); j.show_asks(app, st, &at); mode })
    } else {
        codex::with(app, st, job, |st, j| { let ask = j.asks.shift_remove(which)?; let mode = j.answer(&ask, a); j.show_asks(app, st); mode })
    }.flatten();
    if let Some(mode) = mode {
        if let Some(t) = st.turn_mut(&at) { t.mode = Some(mode.clone()); }
        app.tell(st, id, json!({ "type": "mode", "node": at.node, "turn": at.turn, "mode": mode }));
    }
    ok()
}

/// Chooses where a chat works. Only before it has started.
fn folder(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    need_or(st.maps[id].nodes.is_empty(), 409, "The folder can only be changed before the first prompt.")?;
    let dir = text(&b["folder"], 2000);
    need(!dir.is_empty(), "Write a folder path.")?;
    let dir = untilde(&dir);
    need(dir.is_absolute() && dir.is_dir(), "That folder does not exist.")?;
    let dir = show(&normal(&dir));
    st.maps.get_mut(id).unwrap().folder = Some(dir.clone());
    app.save(st, id, false);
    Ok(json!({ "folder": dir, "home": app.home_of(&st.maps[id]) }))
}

/// Makes a git worktree for a prompt to work in: a new branch from where the chat is now, or an existing one.
fn worktree(app: &Shared, id: &str, b: &Value) -> Done {
    let branch = text(&b["branch"], 200);
    let from = { let st = app.state.lock(); let m = map(&st, id)?; need(!branch.is_empty(), "Write a name for the branch.")?; good_folder(app, m, s(b, "from"))? };
    need(!branch.starts_with('-'), "Git does not allow that as a branch name.")?;
    let made = trees::add(&from, &branch, yes(b, "existing"), yes(b, "copy")).map_err(|e| Refused::new(409, format!("Could not make the worktree: {}", e.text)))?;
    let st = app.state.lock();
    Ok(json!(app.place_of(map(&st, id)?, made)))
}

/// Names a prompt. Without a name it goes by its text again.
fn name(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    need(b["name"].is_string(), "Enter a name.")?;
    let name = Some(squash(&text(&b["name"], 120))).filter(|n| !n.is_empty());
    let turn = turns_mut(st.maps.get_mut(id)).find(|t| t.id == s(b, "turn")).ok_or_else(|| gone("That prompt no longer exists."))?;
    turn.name = name.clone();
    app.save(st, id, false);
    app.tell(st, id, json!({ "type": "name", "turn": b["turn"], "name": name }));
    app.tell_status(st);
    Ok(json!({ "name": name }))
}

/// Colors turns, and so the cards they are on. No color puts them back to normal.
fn color(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    need(!yes(b, "color") || good_color(s(b, "color")), "Unknown color.")?;
    need(b["turns"].is_array(), "Nothing was selected.")?;
    let (want, color) = (strings(&b["turns"]), some(b, "color").filter(|c| !c.is_empty()));
    let turns: Vec<String> = turns_mut(st.maps.get_mut(id)).filter(|t| want.contains(&t.id)).map(|t| { t.color = color.clone(); t.id.clone() }).collect();
    app.save(st, id, false);
    app.tell(st, id, json!({ "type": "color", "turns": turns, "color": color }));
    ok()
}

/// Makes a box around turns (`add`), or changes one: puts turns in or takes them `out`, sets its looks, or removes it
/// (`gone`), which leaves the chats alone. A turn is in one box at most, and a box without turns goes away.
/// Changes what every chat on this map should know.
fn map_context(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    need(b["text"].is_string(), "Expected text.")?;
    let text = good_context(s(b, "text"))?;
    let files = if yes(b, "files") { Some(good_shared(app, &b["files"])?) } else { None };
    let m = st.maps.get_mut(id).unwrap();
    m.context = text;
    if let Some(f) = files { m.context_files = f; }
    let data = json!({ "type": "mapContext", "text": m.context, "files": m.context_files });
    app.save(st, id, false);
    app.tell(st, id, data);
    ok()
}

/// Returns the change, which `undo_box` takes back.
fn change_box(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    let frame = s(b, "box");
    need(good_id(frame), "Bad box id.")?;
    for k in ["color", "ink"] { need(!yes(b, k) || good_color(s(b, k)), "Unknown color.")?; }
    let pick = |k: &str| if b[k].is_array() { strings(&b[k]) } else { vec![] };
    let (add, out, remove) = (pick("add"), pick("out"), yes(b, "gone"));
    let context = b["context"].as_str().map(good_context).transpose()?;
    let files = if yes(b, "files") { Some(good_shared(app, &b["files"])?) } else { None };
    let m = st.maps.get_mut(id).unwrap();
    let before = Boxes::of(m);
    if !m.boxes.iter().any(|x| x.id == frame) {
        need_or(m.turns().any(|t| add.contains(&t.id)), 404, "That box no longer exists.")?;
        m.boxes.push(Frame { id: frame.into(), ..Default::default() });
    }
    let x = m.boxes.iter_mut().find(|x| x.id == frame).unwrap();
    if b["title"].is_string() { x.title = text(&b["title"], 200); }
    let look = |k: &str| some(b, k).filter(|c| !c.is_empty());
    if b.get("color").is_some() { x.color = look("color"); }
    if b.get("ink").is_some() { x.ink = look("ink"); }
    if let Some(v) = b["small"].as_bool() { x.small = v; }
    if let Some(c) = context { x.context = c; }
    if let Some(f) = files { x.files = f; }
    for t in turns_mut(Some(m)) {
        if add.contains(&t.id) { t.frame = Some(frame.into()); }
        if (remove || out.contains(&t.id)) && t.frame.as_deref() == Some(frame) { t.frame = None; }
    }
    app.tell_boxes(st, id);
    app.save(st, id, false);
    Ok(json!({ "ok": true, "change": before.change(&st.maps[id]) }))
}

/// The boxes of a map and which one each turn is in.
struct Boxes { boxes: IndexMap<String, Frame>, turns: IndexMap<String, Option<String>> }
impl Boxes {
    fn of(m: &Map) -> Boxes { Boxes { boxes: m.boxes.iter().map(|b| (b.id.clone(), b.clone())).collect(), turns: m.turns().map(|t| (t.id.clone(), t.frame.clone())).collect() } }
    /// What is different in `m` by now, as [before, after] by id. Nothing if all is the same.
    fn change(&self, m: &Map) -> Value {
        let now = Boxes::of(m);
        let turns: serde_json::Map<String, Value> = self.turns.iter().filter_map(|(id, was)| { let n = now.turns.get(id)?; (n != was).then(|| (id.clone(), json!([was, n]))) }).collect();
        let mut boxes = serde_json::Map::new();
        for id in self.boxes.keys().chain(now.boxes.keys()) {
            let (was, n) = (self.boxes.get(id), now.boxes.get(id));
            if was != n { boxes.insert(id.clone(), json!([was, n])); }
        }
        if turns.is_empty() && boxes.is_empty() { Value::Null } else { json!({ "turns": turns, "boxes": boxes }) }
    }
}

/// Takes back a `change` that `change_box` or this returned. Only what is still as that change left it: later changes
/// stay. Returns what it changed, so undoing that is redo.
fn undo_box(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    type Was<T> = IndexMap<String, (Option<T>, Option<T>)>;
    let bad = |_| Refused::new(400, "Bad change.");
    let turns: Was<String> = serde_json::from_value(b["change"]["turns"].clone()).map_err(bad)?;
    let mut boxes: Was<Frame> = serde_json::from_value(b["change"]["boxes"].clone()).map_err(bad)?;
    for (id, (was, _)) in &mut boxes {
        let Some(w) = was else { continue };
        need(good_id(id) && w.id == *id, "Bad box id.")?;
        for c in [&w.color, &w.ink] { need(c.as_deref().is_none_or(|c| c.is_empty() || good_color(c)), "Unknown color.")?; }
        w.title = text(&w.title.as_str().into(), 200);
        w.context = good_context(&w.context)?;
        w.files = w.files.iter().take(20).filter_map(|f| app.files.find(SHELF, &f.id)).map(|f| File { shared: true, ..f.info }).collect();
    }
    let m = st.maps.get_mut(id).unwrap();
    let before = Boxes::of(m);
    for (id, change) in &boxes {
        match (change, m.boxes.iter_mut().find(|x| x.id == *id)) {
            ((Some(was), None), None) => m.boxes.push(was.clone()),
            ((Some(was), Some(now)), Some(x)) => {
                if was.title != now.title && x.title == now.title { x.title = was.title.clone(); }
                if was.color != now.color && x.color == now.color { x.color = was.color.clone(); }
                if was.ink != now.ink && x.ink == now.ink { x.ink = was.ink.clone(); }
                if was.small != now.small && x.small == now.small { x.small = was.small; }
            }
            _ => {}
        }
    }
    let there: HashSet<String> = m.boxes.iter().map(|x| x.id.clone()).collect();
    for t in turns_mut(Some(m)) {
        if let Some((was, now)) = turns.get(&t.id) && t.frame == *now && was.as_ref().is_none_or(|w| there.contains(w)) { t.frame = was.clone(); }
        // A box that was not there goes away again, also with chats that joined it since.
        if t.frame.as_ref().is_some_and(|f| matches!(boxes.get(f), Some((None, _)))) { t.frame = None; }
    }
    app.tell_boxes(st, id);
    let change = before.change(&st.maps[id]);
    if !change.is_null() { app.save(st, id, false); }
    Ok(json!({ "ok": true, "change": change }))
}

/// Makes, changes or removes a post-it. `page` = the window it was done in, which has the change already.
fn note(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    let made = notes::change(st.maps.get_mut(id).unwrap(), b)?;
    let mut e = match made { Some(n) => json!({ "type": "note", "note": n }), None => json!({ "type": "noteGone", "id": b["note"] }) };
    if let Some(p) = b.get("page") { e["page"] = p.clone(); }
    app.tell(st, id, e);
    app.save(st, id, !["title", "text", "items"].iter().any(|k| b.get(k).is_some()));
    ok()
}

/// Highlights part of a prompt or reply, recolors a highlight (`id`), or takes some away (`remove`).
fn highlight(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    let turn = turns_mut(st.maps.get_mut(id)).find(|t| t.id == s(b, "turn")).ok_or_else(|| gone("That reply no longer exists."))?;
    let color = s(b, "color").to_string();
    if b["remove"].is_array() {
        let out = strings(&b["remove"]);
        turn.marks.retain(|h| !out.contains(&h.id));
    } else {
        need(good_color(&color), "Unknown color.")?;
        if yes(b, "id") { turn.marks.iter_mut().find(|h| h.id == s(b, "id")).ok_or_else(|| gone("That highlight no longer exists."))?.color = color; }
        else {
            let (part, said) = (s(b, "part"), text(&b["text"], 200_000));
            need(["prompt", "reply"].contains(&part), "Unknown part.")?;
            let at = b["at"].as_i64().filter(|a| *a >= 0).ok_or_else(|| Refused::new(400, "Bad position."))?;
            need(!said.is_empty(), "Nothing was selected.")?;
            let h = Mark { id: uuid(), part: part.into(), text: said, at, color };
            let end = |x: &Mark| x.at + x.text.split_whitespace().map(units).sum::<usize>() as i64;
            turn.marks.retain(|x| x.part != h.part || x.at < h.at || end(x) > end(&h)); // replaces the ones it covers
            turn.marks.push(h);
        }
    }
    let e = json!({ "type": "marks", "turn": turn.id, "marks": turn.marks });
    app.save(st, id, false);
    app.tell(st, id, e);
    ok()
}

fn rename(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    let title = text(&b["title"], 120);
    need(!title.is_empty(), "Enter a map name.")?;
    let mut m = st.maps[id].clone();
    m.title = title.clone();
    m.named = true;
    write_whole(&app.file_of(id), &serde_json::to_vec(&m).map_err(std::io::Error::other)?)?;
    st.maps.insert(id.into(), m);
    app.tell_all(st, &json!({ "type": "mapRenamed", "map": id, "title": title }));
    app.tell_status(st);
    Ok(json!({ "title": title }))
}

fn delete_map(app: &Shared, st: &mut State, id: &str) -> Done {
    need_or(!st.maps[id].nodes.iter().flat_map(|n| &n.turns).any(Turn::running), 409,
        "Wait until the chats on this map have finished.")?;
    remove_map(app, st, id)
}

fn remove_map(app: &Shared, st: &mut State, id: &str) -> Done {
    match std::fs::remove_file(app.file_of(id)) {
        Ok(()) => (),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    let m = st.maps.shift_remove(id).unwrap();
    for t in m.nodes.iter().flat_map(|n| &n.turns) {
        if let Some(f) = &t.file { let _ = std::fs::remove_file(app.imports().join(f)); }
    }
    let _ = std::fs::remove_file(app.import_of(id));
    app.files.remove_all(id);
    for k in ["cards", "archived"] { st.kept.shift_remove(&format!("{k}:{id}")); }
    if let Err(e) = app.keep(st) { eprintln!("Could not save page settings: {e}"); }
    app.tell_all(st, &json!({ "type": "mapGone", "map": id }));
    app.tell_status(st);
    ok()
}

/// Removes a chat and everything that branches from it. Removing the first chat removes the map.
fn delete(app: &Shared, st: &mut State, id: &str, b: &Value) -> Done {
    let m = &st.maps[id];
    let mut out = vec![m.node(s(b, "node")).ok_or_else(|| gone(NO_CHAT))?.id.clone()];
    let mut i = 0;
    while i < out.len() {
        for n in &m.nodes { if n.parent.as_ref() == Some(&out[i]) && !out.contains(&n.id) { out.push(n.id.clone()); } }
        i += 1;
    }
    let last: Vec<String> = m.nodes.iter().filter(|n| out.contains(&n.id)).filter_map(|n| Some(n.turns.last()?.id.clone())).collect();
    for t in last { run::stop(app, st, &t); }
    if st.maps[id].nodes.len() == out.len() { return remove_map(app, st, id) }
    let m = st.maps.get_mut(id).unwrap();
    for t in m.nodes.iter().filter(|n| out.contains(&n.id)).flat_map(|n| &n.turns) {
        if let Some(f) = &t.file { let _ = std::fs::remove_file(app.imports().join(f)); }
        for f in crate::files::files_of(t) { app.files.remove(id, &f); }
    }
    m.nodes.retain(|n| !out.contains(&n.id));
    app.tell_boxes(st, id);
    app.save(st, id, false);
    app.tell(st, id, json!({ "type": "gone", "ids": out }));
    ok()
}

/// How large a combined chat would get.
pub fn combine(app: &Shared, id: &str, from: &str, with: &str) -> Done {
    let st = app.state.lock();
    let m = map(&st, id)?;
    let list = run::combined(app, m, from, &with.split(',').map(str::to_string).collect::<Vec<_>>())?;
    let chats: Vec<Value> = list.iter().map(|w| json!({ "from": w.from, "title": w.title, "turns": w.turns.len(), "tokens": combine::guess(&w.text) })).collect();
    let base = m.turn(from);
    Ok(json!({ "chats": chats, "tokens": base.and_then(|t| t.tokens), "window": base.and_then(|t| t.window) }))
}
/// The places this map can work in, and how many changes in the chat's current one are not committed.
pub fn places(app: &Shared, id: &str, from: &str) -> Done {
    let (m, home) = { let st = app.state.lock(); let m = map(&st, id)?; (Map { folder: m.folder.clone(), ..Default::default() }, app.home_of(m)) };
    let list = trees::list(&app.folder_of(&m)).map_err(|e| { eprintln!("{}", e.text); Refused::new(500, "Something went wrong in the server.") })?;
    let root = if from.is_empty() { None } else { Some(trees::at(from).root) };
    let changes = match list.iter().find(|p| Some(&p.root) == root.as_ref()) { Some(p) => trees::changes(&p.root).unwrap_or(0), None => 0 };
    let places: Vec<Value> = if list.is_empty() { vec![home.clone()] } else { list.iter().map(|p| json!(app.place_of(&m, &p.folder))).collect() };
    Ok(json!({ "home": home, "changes": changes, "places": places }))
}
