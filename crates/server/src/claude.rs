//! Runs prompts through the Claude Code CLI.
//!
//! A job stands for one run of it: what it waits for the person to answer (asks), the agents it started (subs), and what
//! it has said so far. What is the same for every engine, such as which turns came before, shared context and where a chat
//! works, is in run.rs.
use crate::context::{News, news};
use crate::files::SHELF;
use crate::model::*;
use crate::proc::{self, Env, Out, Proc};
use crate::run::{self, Run};
use crate::sessions::{self, Calls};
use crate::state::*;
use crate::trees;
use crate::util::*;
use futures_util::FutureExt;
use futures_util::future::{BoxFuture, Shared as Awaited};
use indexmap::IndexMap;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const WEB: &str = "WebSearch,WebFetch";
const READ: &str = "Read,Glob,Grep,WebSearch,WebFetch";
/// full = everything Claude Code is set up with here, MCP servers included.
pub const TOOLSETS: [&str; 3] = ["full", "read", "none"];
fn tools(set: &str) -> &'static [&'static str] {
    match set {
        "read" => &["--tools", READ, "--allowedTools", WEB, "--strict-mcp-config"],
        "none" => &["--tools", "", "--strict-mcp-config"],
        _ => &[],
    }
}
const PROTOCOL: [&str; 8] = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio"];

/// With these set, Claude Code would bill an API account in place of the signed-in plan. So only a chat that is meant to gets a key.
pub fn env(key: Option<String>) -> Env {
    Env { without: vec!["GUIDE_OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], with: key.map(|k| vec![("ANTHROPIC_API_KEY".into(), k)]).unwrap_or_default() }
}
fn missing(claude: &str) -> String { format!("Could not find \"{claude}\". Install Claude Code and run \"claude\" once to sign in, or set CLAUDE_BIN to its full path.") }
pub fn why(claude: &str, e: &std::io::Error) -> String { if e.kind() == std::io::ErrorKind::NotFound { missing(claude) } else { e.to_string() } }

/// An agent that Claude started. Each is shown as a chat of its own.
struct Sub { node: String, tool: Option<String>, title: String, kind: String, turn: String, calls: Option<Calls>, located: bool }

pub struct ClaudeJob {
    id: u64,
    at: At,
    /// Billed to an API key, and so are its agents.
    via: bool,
    base: Option<Turn>,
    cut_file: Option<PathBuf>,
    proc: Option<Proc>,
    stopped: bool,
    /// It has answered, and may be waiting for its agents.
    idle: bool,
    over: bool,
    pub asks: IndexMap<String, Ask>,
    /// By task id.
    subs: IndexMap<String, Sub>,
    problem: String,
    session: Option<String>,
    result: Option<Value>,
    already: Option<Spent>,
    calls: Calls,
    calling: Option<String>,
    model: Option<String>,
    closing: u64,
}

/// Works on a job. It is taken out meanwhile, and only put back if it is not over.
pub fn with<R>(_app: &Shared, st: &mut State, id: u64, f: impl FnOnce(&mut State, &mut ClaudeJob) -> R) -> Option<R> {
    match st.jobs.remove(&id) {
        Some(Job::Claude(mut j)) => {
            let r = f(st, &mut j);
            if !j.over { st.jobs.insert(id, Job::Claude(j)); }
            Some(r)
        }
        Some(other) => { st.jobs.insert(id, other); None }
        None => None,
    }
}

pub fn run(app: &Shared, st: &mut State, at: &At, r: Run) {
    let Some(t) = st.turn_mut(at) else { return };
    let via = t.model.starts_with("claude-api:");
    let key = if via { app.keys.get("anthropic") } else { None };
    let mut argv: Vec<String> = PROTOCOL.iter().map(|s| s.to_string()).collect();
    let mut add = |list: &[&str]| argv.extend(list.iter().map(|s| s.to_string()));
    add(&["--include-partial-messages", "--forward-subagent-text", "--model", t.model.strip_prefix("claude-api:").unwrap_or(&t.model), "--permission-mode", t.mode()]);
    if !r.dirs.is_empty() { add(&["--add-dir"]); add(&r.dirs.iter().map(String::as_str).collect::<Vec<_>>()); }
    add(&["--append-system-prompt", &r.instructions]);
    add(tools(t.toolset()));
    if !t.agent().is_empty() { add(&["--agent", t.agent()]); }
    if !t.effort().is_empty() { add(&["--effort", t.effort()]); }
    if app.config.skip { add(&["--allow-dangerously-skip-permissions"]); }
    // Claude Code reuses the instructions a chat began with, so a change of agent needs them written afresh from there on.
    t.rewrite = r.base.as_ref().is_some_and(|b| b.rewrite || b.agent() != t.agent());
    if t.rewrite { add(&["--system-prompt-snapshot", "off"]); }
    let (cwd, already) = (t.began.clone().unwrap_or_default(), t.spent.clone().flatten());
    let mut cut_file = None;
    if let Some(b) = &r.base {
        let from = if let Some(s) = &b.session { s.clone() } else if let Some(f) = &b.file {
            let file = app.imports().join(f);
            if !file.exists() { return again(app, st, at, &b.id, |t| t.file = None) }
            show(&file)
        } else {
            // Give Claude the imported chat exactly as it stood at the end of that turn, tool results included.
            let file = app.imports().join(format!("cut-{}.jsonl", at.turn));
            let part = std::fs::read(app.import_of(&at.map)).map(|raw| String::from_utf8_lossy(&raw).split('\n').take(b.cut.unwrap_or(0)).collect::<Vec<_>>().join("\n") + "\n");
            if part.and_then(|s| std::fs::write(&file, s)).is_err() { return again(app, st, at, &b.id, |t| t.cut = None) }
            cut_file = Some(file.clone());
            show(&file)
        };
        add(&["--resume", &from, "--fork-session"]);
    }
    argv.extend(app.config.extra.iter().cloned());

    let id = st.next();
    let mut job = ClaudeJob { id, at: at.clone(), via, base: r.base, cut_file, proc: None, stopped: false, idle: false, over: false, asks: Default::default(), subs: Default::default(), problem: String::new(),
        session: None, result: None, already, calls: Calls::new(), calling: None, model: None, closing: 0 };
    st.running.insert(at.turn.clone(), id);
    app.save(st, &at.map, false);
    app.tell_turn(st, at);
    match proc::spawn(&app.config.claude, &argv, Path::new(&cwd), &env(key)) {
        Err(e) => return job.finish(app, st, Some(why(&app.config.claude, &e))),
        Ok((p, mut said)) => {
            p.send(&json!({ "type": "control_request", "request_id": "start", "request": { "subtype": "initialize" } }));
            let content = if r.blocks.is_empty() { json!(r.prompt) } else { Value::from([r.blocks, vec![json!({ "type": "text", "text": r.prompt })]].concat()) };
            p.send(&json!({ "type": "user", "message": { "role": "user", "content": content } }));
            job.proc = Some(p);
            let app = app.clone();
            tokio::spawn(async move {
                while let Some(o) = said.recv().await {
                    let st = &mut *app.state.lock();
                    with(&app, st, id, |st, j| match o {
                        Out::Line(l) => match serde_json::from_str::<Value>(&l) { Ok(e) => j.hear(&app, st, e), Err(_) => { j.problem += &l; j.problem.push('\n'); } },
                        Out::Err(s) => j.problem = tail(&format!("{}{s}", j.problem), 4000),
                        Out::End => j.finish(&app, st, None),
                    });
                }
            });
        }
    }
    st.jobs.insert(id, Job::Claude(Box::new(job)));
}
/// Runs a turn again after noting that what it carried on from is gone, so its text is used.
fn again(app: &Shared, st: &mut State, at: &At, base: &str, forget: impl FnOnce(&mut Turn)) {
    if let Some(t) = turns_mut(st.maps.get_mut(&at.map)).find(|t| t.id == base) { forget(t); }
    run::run(app, st, at)
}

fn count(app: &Shared, st: &mut State, at: &At, calls: &mut Calls, id: &str, u: &Value, before: Option<&Spent>) {
    sessions::call(calls, id, u);
    let Some(size) = calls.get(id).map(|c| c.all()) else { return };
    let Some(t) = st.turn_mut(at) else { return };
    t.tokens = Some(size);
    let cost = t.spent.iter().flatten().find_map(|s| s.cost);
    let mut now = sessions::spent(calls, before);
    if let (Some(s), Some(_)) = (&mut now, cost) { s.cost = cost; }
    t.spent = Some(now);
    tell_spent(app, st, at);
}
pub fn tell_spent(app: &Shared, st: &mut State, at: &At) {
    let Some(t) = st.turn(at) else { return };
    let data = json!({ "type": "spent", "node": at.node, "turn": at.turn, "tokens": t.tokens, "window": t.window, "spent": t.spent });
    app.tell(st, &at.map, data);
}
pub fn tell_tool(app: &Shared, st: &mut State, at: &At, step: &Step) { app.tell(st, &at.map, json!({ "type": "tool", "node": at.node, "turn": at.turn, "tool": step })); }
pub fn add_text(app: &Shared, st: &mut State, at: &At, text: &str) {
    let Some(t) = st.turn_mut(at) else { return };
    t.reply += text;
    app.tell(st, &at.map, json!({ "type": "delta", "node": at.node, "turn": at.turn, "text": text }));
}
/// Notes where a turn works now, if that changed.
pub fn follow(app: &Shared, st: &mut State, at: &At, folder: Option<&str>) {
    let Some(m) = st.maps.get(&at.map) else { return };
    let Some(t) = st.turn(at) else { return };
    let Some(was) = t.place.clone() else { return };
    let to = folder.unwrap_or(&was.folder);
    let now = app.place_of(m, if Path::new(to).exists() { to } else { t.began.as_deref().unwrap_or(to) });
    if now == was { return }
    if now.tree.is_some() && now.tree != was.tree {
        let folder = PathBuf::from(&now.folder);
        tokio::task::spawn_blocking(move || if let Err(e) = trees::hide(&folder) { eprintln!("Could not hide worktrees from git: {e}"); });
    }
    st.turn_mut(at).unwrap().place = Some(now.clone());
    app.save(st, &at.map, true);
    app.tell(st, &at.map, json!({ "type": "place", "node": at.node, "turn": at.turn, "place": now }));
}

impl ClaudeJob {
    fn send(&self, v: Value) { if let Some(p) = &self.proc { p.send(&v); } }
    fn control(&self, id: String, request: Value) { self.send(json!({ "type": "control_request", "request_id": id, "request": request })); }
    pub fn kill(&self) { if let Some(p) = &self.proc { p.kill(); } }
    fn place(&self, s: &Sub) -> At { At { map: self.at.map.clone(), node: s.node.clone(), turn: s.turn.clone() } }
    fn place_of(&self, agent: &str) -> At { self.subs.get(agent).map(|s| self.place(s)).unwrap_or_else(|| self.at.clone()) }
    pub fn has_agent(&self, node: &str) -> bool { self.subs.values().any(|s| s.node == node) }
    fn working(&self, st: &State) -> bool { self.subs.values().any(|s| st.turn(&self.place(s)).is_some_and(Turn::running)) }

    pub fn show_asks(&self, app: &Shared, st: &mut State, at: &At) {
        let asks: Vec<Value> = self.asks.values().filter(|a| a.at == *at).map(|a| a.shown.clone()).collect();
        if let Some(t) = st.turn_mut(at) { t.asks = asks.clone(); }
        app.tell(st, &at.map, json!({ "type": "asks", "node": at.node, "turn": at.turn, "asks": asks }));
    }

    /// The chat is over when Claude has answered and no agent is still at work. After an agent ends Claude gets another go,
    /// so wait a little for that before closing.
    fn settle(&mut self, app: &Shared, st: &State, wait: u64) {
        self.closing += 1;
        if !self.idle || (self.working(st) && !self.stopped) { return }
        let (app, id, due) = (app.clone(), self.id, self.closing);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            let st = &mut *app.state.lock();
            with(&app, st, id, |_, j| if j.closing == due && j.idle && let Some(p) = &mut j.proc { p.end(); });
        });
    }

    fn begun(&self, app: &Shared, st: &mut State, at: &At, b: &Value) {
        let Some(t) = st.turn_mut(at) else { return };
        let mut step = sessions::step(b, t.place.as_ref().map(|p| p.folder.as_str()).unwrap_or(""));
        if s(b, "name") == "Artifact" { step.shows = some(&b["input"], "file_path"); }
        if s(b, "name") == "SendMessage" { step.to = some(&b["input"], "to"); }
        t.tools.push(step.clone());
        tell_tool(app, st, at, &step);
    }
    /// Notes what a step gave back. Gives the step.
    fn ended(&self, app: &Shared, st: &mut State, at: &At, b: &Value) -> Option<Step> {
        let id = s(b, "tool_use_id");
        let t = st.turn_mut(at)?;
        let folder = t.place.as_ref().map(|p| p.folder.clone()).unwrap_or_default();
        let step = t.tools.iter_mut().find(|x| x.id.as_deref() == Some(id))?;
        sessions::outcome(step, b);
        run::keep_pictures(app, &at.map, step);
        if let Some(f) = step.shows.take() { run::keep_artifact(app, &at.map, step, &f, &folder); }
        let step = step.clone();
        tell_tool(app, st, at, &step);
        Some(step)
    }
    /// Claude can change where it works in the middle of a prompt, by entering a worktree or switching branches.
    fn moved_to(step: Option<&Step>, e: &Value) -> Option<String> {
        let step = step.filter(|s| !s.error)?;
        let key = match step.name.as_str() { "EnterWorktree" => "worktreePath", "ExitWorktree" => "restoredCwd", _ => return None };
        some(&e["tool_use_result"], key)
    }

    /* agents that Claude starts */

    fn new_turn(&mut self, app: &Shared, st: &mut State, task: &str, prompt: &str, more: impl FnOnce(&mut Turn)) {
        let Some(sub) = self.subs.get_mut(task) else { return };
        let Some(main) = st.turn(&self.at).cloned() else { return };
        let Some(m) = st.maps.get(&self.at.map) else { return };
        let Some(node) = m.node(&sub.node) else { return };
        let last = node.turns.last();
        let start = node.from.as_ref().and_then(|f| m.turn(f));
        let place = last.or(start).unwrap_or(&main).place.clone();
        let mut t = Turn { id: uuid(), prompt: prompt.into(), model: main.model.clone(), mode: main.mode.clone(), agent: Some(if sub.kind == "general-purpose" { String::new() } else { sub.kind.clone() }),
            effort: main.effort.clone(), toolset: main.toolset.clone(), no_context: main.no_context, at: Some(now()), status: "running".into(), rewrite: true, knows: last.and_then(|t| t.knows.clone()),
            by: Some("claude".into()), began: place.as_ref().map(|p| p.folder.clone()), before: place.clone(), place, color: last.and_then(|t| t.color.clone()), frame: last.or(start).and_then(|t| t.frame.clone()).filter(|id| m.frame(Some(id)).is_some_and(|b| !b.turns_only)), ..Default::default() };
        more(&mut t);
        sub.calls = Some(Calls::new());
        sub.turn = t.id.clone();
        st.running.insert(t.id.clone(), self.id);
        let node = sub.node.clone();
        st.node_mut(&self.at.map, &node).unwrap().turns.push(t);
        app.save(st, &self.at.map, false);
    }
    fn sub_started(&mut self, app: &Shared, st: &mut State, e: &Value) {
        let task = s(e, "task_id").to_string();
        if !self.subs.contains_key(&task) {
            let above = self.place_of(s(e, "parent_task_id"));
            let Some(m) = st.maps.get_mut(&self.at.map) else { return };
            // The same agent, woken again later in this chat. If the person took it somewhere else since, it gets a new card.
            let known = m.nodes.iter().find(|n| n.sub.as_ref().is_some_and(|x| x.task == task) && n.parent.as_ref() == Some(&above.node) && !n.turns.iter().any(|t| t.session.is_some()) && n.turns.last().is_some_and(|t| !t.running())).cloned();
            let new = known.is_none();
            let node = known.unwrap_or_else(|| Node { id: format!("n{}", uuid()), parent: Some(above.node), from: Some(above.turn),
                sub: Some(Agent { task: task.clone(), tool: some(e, "tool_use_id"), kind: s(e, "subagent_type").into(), title: s(e, "description").into() }), ..Default::default() });
            let about = node.sub.clone().unwrap();
            self.subs.insert(task.clone(), Sub { node: node.id.clone(), tool: about.tool, title: about.title, kind: about.kind, turn: node.turns.last().map(|t| t.id.clone()).unwrap_or_default(), calls: None, located: false });
            if new { m.nodes.push(node.clone()); app.tell(st, &self.at.map, json!({ "type": "node", "node": node })); }
        }
        let at = self.place_of(&task);
        match st.turn_mut(&at) {
            Some(t) if t.running() => return,
            Some(t) if t.sent.is_some() && t.reply.is_empty() && t.tools.is_empty() => {
                (t.status, t.sent, t.error) = ("running".into(), Some("passed".into()), None);
                st.running.insert(at.turn.clone(), self.id);
            }
            _ => {
                let prompt = [s(e, "prompt"), s(e, "description"), "Carry on"].into_iter().find(|p| !p.is_empty()).unwrap().to_string();
                self.new_turn(app, st, &task, &prompt, |_| {});
            }
        }
        app.tell_turn(st, &self.place_of(&task));
    }
    fn transcript(&self, task: &str) -> Option<Vec<String>> { sessions::agents(self.session.as_ref()?, Some(task)).into_iter().next().map(|a| a.lines) }
    /// An agent can be given a worktree of its own from the start, which only its transcript tells.
    fn locate(&mut self, app: &Shared, st: &mut State, task: &str) {
        let at = self.place_of(task);
        let folder = self.transcript(task).and_then(|l| l.iter().rev().filter_map(|l| serde_json::from_str::<Value>(l).ok()).find_map(|e| some(&e, "cwd").filter(|c| !c.is_empty())));
        if let (Some(f), Some(m)) = (folder, st.maps.get(&at.map)) {
            let (there, home) = (trees::at(&f), trees::at(app.folder_of(m)));
            let here = st.turn(&at).and_then(|t| t.place.as_ref()).map(|p| trees::at(&p.folder).root);
            if there.repo.is_some() && there.repo == home.repo && Some(&there.root) != here.as_ref() { follow(app, st, &at, Some(&f)); }
        }
        if let Some(x) = self.subs.get_mut(task) { x.located = true; }
    }
    fn copy(&self, app: &Shared, st: &mut State, task: &str) {
        let at = self.place_of(task);
        let Some(t) = st.turn_mut(&at).filter(|t| t.session.is_none()) else { return };
        let Some(lines) = self.transcript(task).filter(|l| !l.is_empty()) else { return };
        let file = format!("sub-{}.jsonl", t.id);
        if std::fs::write(app.imports().join(&file), lines.join("\n") + "\n").is_ok() { t.file = Some(file); }
    }
    fn sub_ended(&mut self, app: &Shared, st: &mut State, task: &str, status: &str, summary: &str) {
        let at = self.place_of(task);
        let Some(t) = st.turn_mut(&at).filter(|t| t.running()) else { st.running.remove(&at.turn); return };
        t.status = match status { "completed" => "done", "failed" => "failed", _ => "stopped" }.into();
        if t.status == "failed" { t.error = Some(if summary.is_empty() { "The agent stopped because of an error." } else { summary }.into()); }
        if t.sent.as_deref() == Some("waiting") { (t.sent, t.status, t.knows, t.told) = (Some("failed".into()), "stopped".into(), None, None); }
        else if t.reply.is_empty() && t.status == "done" { t.reply = summary.into(); }
        t.asks.clear();
        t.unseen = t.status != "stopped";
        self.asks.retain(|_, a| a.at != at);
        st.running.remove(&at.turn);
        self.locate(app, st, task);
        // Its own worktree may have been cleaned up.
        let gone = st.turn(&at).and_then(|t| t.place.as_ref().filter(|p| !Path::new(&p.folder).exists()).map(|_| t.began.clone().unwrap_or_default()));
        if let Some(began) = gone {
            let m = &st.maps[&at.map];
            let place = app.place_of(m, if Path::new(&began).exists() { PathBuf::from(began) } else { app.folder_of(m) });
            st.turn_mut(&at).unwrap().place = Some(place);
        }
        follow(app, st, &at, None);
        self.copy(app, st, task);
        let lines = self.transcript(task).unwrap_or_default();
        if let Some(calls) = self.subs.get_mut(task).and_then(|s| s.calls.as_mut()).filter(|c| !c.is_empty()) {
            sessions::recount(calls, &lines);
            let spent = sessions::spent(calls, None);
            if let Some(t) = st.turn_mut(&at) { t.spent = Some(spent); }
        }
        run::keep_shown(app, st, &at);
        app.save(st, &at.map, false);
        app.tell_turn(st, &at);
        self.settle(app, st, 8000);
    }
    /// Claude Code has no direct line to an agent at work, so the chat that started it is asked to pass the message on.
    pub fn message(&mut self, app: &Shared, st: &mut State, node: &str, prompt: &str, files: Vec<File>) {
        let Some(task) = self.subs.iter().find(|(_, s)| s.node == node).map(|(t, _)| t.clone()) else { return };
        let at = self.place_of(&task);
        let Some(was) = st.turn_mut(&at) else { return };
        was.status = "done".into();
        let was = was.clone();
        st.running.remove(&at.turn);
        app.tell_turn(st, &at);
        let m = &st.maps[&at.map];
        let mut new = if was.no_context { News { knows: was.knows.clone().unwrap_or_default(), told: None, note: None } } else { news(was.knows.as_ref(), &st.every, m, m.frame(was.frame.as_deref()), |fresh, had| {
            fresh.iter().map(|f| f.id.clone()).zip(app.files.given(SHELF, fresh, true, 0, true).notes).chain(had.iter().map(|f| (f.id.clone(), format!("- {} (you have this from earlier in this chat)", app.files.path_of(SHELF, &f.id).unwrap_or_else(|| f.name.clone()))))).collect()
        }) };
        new.knows.files = was.knows.map(|k| k.files).unwrap_or_default(); // it only gets the paths
        let attached: Vec<String> = files.iter().map(|f| format!("- {}", app.files.path_of(&at.map, &f.id).unwrap_or_default())).collect();
        self.new_turn(app, st, &task, prompt, |t| { (t.by, t.sent, t.model, t.files, t.knows, t.told) = (None, Some("waiting".into()), was.model, files, Some(new.knows), new.told); });
        let now = self.place_of(&task);
        app.tell_turn(st, &now);
        let sub = &self.subs[&task];
        // An agent that Claude is waiting for has to move to the background first, or Claude cannot read this until it ends.
        if let Some(tool) = &sub.tool { self.control(format!("back{}", now.turn), json!({ "subtype": "background_tasks", "tool_use_id": tool })); }
        let attached = if attached.is_empty() { String::new() } else { format!("\n\nAttached files:\n{}", attached.join("\n")) };
        let note = new.note.map(|n| format!("\n\n{n}")).unwrap_or_default();
        self.send(json!({ "type": "user", "message": { "role": "user", "content": format!("I have a message for the agent \"{}\" (agent id {task}). Pass it on word for word with SendMessage, then carry on as before.\n\n<message>\n{prompt}{attached}{note}\n</message>", sub.title) } }));
        self.idle = false;
        self.closing += 1;
    }
    fn stop_agent(&self, node: &str) {
        for (task, s) in self.subs.iter().filter(|(_, s)| s.node == node) { self.control(format!("end{}", s.turn), json!({ "subtype": "stop_task", "task_id": task })); }
    }
    fn from_agent(&mut self, app: &Shared, st: &mut State, e: &Value) {
        let by_tool = || self.subs.iter().find(|(_, x)| x.tool.as_deref() == e["parent_tool_use_id"].as_str()).map(|(t, _)| t.clone());
        let Some(task) = some(e, "agent_id").filter(|a| self.subs.contains_key(a)).or_else(by_tool) else { return };
        let (m, talks) = (&e["message"], s(e, "type") == "assistant");
        if !m["content"].is_array() { return }
        let at = self.place_of(&task);
        if talks {
            if m["usage"].is_object() && let Some(calls) = &mut self.subs[&task].calls { count(app, st, &at, calls, s(m, "id"), &m["usage"], None); }
            if let (Some(a), Some(t)) = (sessions::alias(s(m, "model")), st.turn_mut(&at)) { t.model = format!("{}{a}", if self.via { "claude-api:" } else { "" }); }
        }
        for b in list(m, "content") {
            match s(b, "type") {
                "text" if talks && !s(b, "text").trim().is_empty() => {
                    let more = st.turn(&at).is_some_and(|t| !t.reply.is_empty());
                    add_text(app, st, &at, &format!("{}{}", if more { "\n\n" } else { "" }, s(b, "text").trim()));
                    run::keep_shown(app, st, &at);
                }
                "tool_use" => self.begun(app, st, &at, b),
                "tool_result" => {
                    // The step may be in an earlier turn of this agent.
                    let whose = st.maps.get(&at.map).and_then(|m| m.node(&at.node)).and_then(|n| n.turns.iter().find(|t| t.tools.iter().any(|x| x.id.as_deref() == Some(s(b, "tool_use_id"))))).map(|t| At { turn: t.id.clone(), ..at.clone() });
                    let step = whose.and_then(|w| self.ended(app, st, &w, b));
                    if !self.subs[&task].located { self.locate(app, st, &task); }
                    follow(app, st, &at, Self::moved_to(step.as_ref(), e).as_deref());
                }
                _ => {}
            }
        }
    }

    fn hear(&mut self, app: &Shared, st: &mut State, e: Value) {
        let at = self.at.clone();
        let (kind, sub) = (s(&e, "type").to_string(), s(&e, "subtype").to_string());
        if kind == "rate_limit_event" {
            let w = &e["rate_limit_info"]["unifiedWindows"];
            if w.is_object() && !self.via { app.set_usage(st, "claude", w["five_hour"]["utilization"].as_f64(), w["seven_day"]["utilization"].as_f64()); }
        }
        if kind == "control_request" {
            if s(&e["request"], "subtype") == "can_use_tool" { return self.asked(app, st, &e) }
            return self.send(json!({ "type": "control_response", "response": { "subtype": "error", "request_id": e["request_id"], "error": "Not supported here" } }));
        }
        if kind == "control_cancel_request" { if let Some(a) = self.asks.shift_remove(s(&e, "request_id")) { self.show_asks(app, st, &a.at); } return }
        if kind == "system" && sub == "task_started" && s(&e, "task_type") == "local_agent" && !yes(&e, "ambient") && !yes(&e, "skip_transcript") { return self.sub_started(app, st, &e) }
        if kind == "system" && sub == "task_notification" && self.subs.contains_key(s(&e, "task_id")) { return self.sub_ended(app, st, s(&e, "task_id"), s(&e, "status"), s(&e, "summary")) }
        if yes(&e, "parent_tool_use_id") { return self.from_agent(app, st, &e) }
        if kind == "assistant" || kind == "stream_event" { self.idle = false; self.closing += 1; }
        if kind == "system" && sub == "init" && let Some(id) = some(&e, "session_id") { app.own(st, &id); self.session = Some(id); }
        // The summary may have lost the shared context.
        if kind == "system" && sub == "compact_boundary" && let Some(t) = st.turn_mut(&at) { t.compacted = true; t.knows = None; }
        let m = &e["message"];
        let mut calls = std::mem::take(&mut self.calls);
        let already = self.already.clone();
        if kind == "stream_event" {
            let ev = &e["event"];
            match s(ev, "type") {
                "message_start" if ev["message"]["usage"].is_object() => {
                    let id = s(&ev["message"], "id").to_string();
                    self.model = some(&ev["message"], "model");
                    count(app, st, &at, &mut calls, &id, &ev["message"]["usage"], already.as_ref());
                    self.calling = Some(id);
                }
                "message_delta" if ev["usage"].is_object() => if let Some(id) = &self.calling { count(app, st, &at, &mut calls, id, &ev["usage"], already.as_ref()); },
                "content_block_start" if s(&ev["content_block"], "type") == "text" && st.turn(&at).is_some_and(|t| !t.reply.is_empty()) => add_text(app, st, &at, "\n\n"),
                "content_block_delta" if s(&ev["delta"], "type") == "text_delta" => add_text(app, st, &at, s(&ev["delta"], "text")),
                _ => {}
            }
        }
        if kind == "assistant" {
            if m["usage"].is_object() { count(app, st, &at, &mut calls, s(m, "id"), &m["usage"], already.as_ref()); }
            for b in list(m, "content") { match s(b, "type") { "tool_use" => self.begun(app, st, &at, b), "text" => run::keep_shown(app, st, &at), _ => {} } }
        }
        self.calls = calls;
        if kind == "user" {
            for b in list(m, "content").iter().filter(|b| s(b, "type") == "tool_result") {
                let Some(step) = self.ended(app, st, &at, b) else { continue };
                follow(app, st, &at, Self::moved_to(Some(&step), &e).as_deref());
                let Some(to) = step.to.filter(|t| !step.error && self.subs.contains_key(t)).map(|t| self.place_of(&t)) else { continue };
                if let Some(t) = st.turn_mut(&to).filter(|t| t.sent.as_deref() == Some("waiting")) { t.sent = Some("passed".into()); app.tell_turn(st, &to); }
            }
        }
        if kind == "result" {
            // The total Claude Code gives includes the chat it resumed, so only what is new since its last result is added.
            let since: Vec<f64> = e["model_usage_since_last_result"].as_object().map(|o| o.values().map(|x| x["costUSD"].as_f64().unwrap_or(0.0)).collect()).unwrap_or_default();
            let used = &e["modelUsage"];
            let size = self.model.as_ref().and_then(|m| used.get(m)).or_else(|| used.as_object().and_then(|o| o.values().next())).map(|x| n(x, "contextWindow")).unwrap_or(0);
            if let Some(t) = st.turn_mut(&at) {
                if size > 0 { t.window = Some(size); }
                let known = if let Some(Some(sp)) = &mut t.spent { if !since.is_empty() { sp.cost = Some(sp.cost.unwrap_or(0.0) + since.iter().sum::<f64>()); } true } else { false };
                if known { tell_spent(app, st, &at); }
            }
            self.result = Some(e);
            self.idle = true;
            self.settle(app, st, 0);
        }
    }

    fn asked(&mut self, app: &Shared, st: &mut State, e: &Value) {
        let (q, id) = (&e["request"], s(e, "request_id").to_string());
        let at = self.place_of(s(q, "agent_id"));
        let folder = st.turn(&at).and_then(|t| t.place.as_ref()).map(|p| p.folder.clone()).unwrap_or_default();
        let step = sessions::step(&json!({ "name": q["tool_name"], "input": q["input"] }), &folder);
        // Offers such as "always allow this command", exactly as Claude Code words them.
        let offers: Vec<Value> = list(q, "permission_suggestions").iter().filter(|o| s(o, "type") == "addRules" || (s(o, "type") == "setMode" && s(o, "mode") == "acceptEdits")).cloned().collect();
        let mut shown = json!(step);
        shown["id"] = id.clone().into();
        shown["about"] = some(q, "description").filter(|d| !d.is_empty()).unwrap_or(step.about).into();
        shown["why"] = s(q, "decision_reason").into();
        shown["offers"] = offers.iter().map(|o| if s(o, "type") == "setMode" { json!({ "mode": o["mode"] }) } else {
            let rules: Vec<String> = list(o, "rules").iter().map(|x| match s(x, "ruleContent") { "" => s(x, "toolName").into(), c => format!("{}({c})", s(x, "toolName")) }).collect();
            json!({ "rules": rules, "where": o["destination"] })
        }).collect();
        if s(q, "tool_name") == "AskUserQuestion" { shown["questions"] = q["input"]["questions"].clone(); }
        if s(q, "tool_name") == "ExitPlanMode" { shown["plan"] = s(&q["input"], "plan").into(); }
        self.asks.insert(id, Ask { shown, offers, input: q["input"].clone(), at: at.clone() });
        self.show_asks(app, st, &at)
    }
    /// Passes on the person's answer. Gives the permission mode it changed to, if it did.
    pub fn answer(&self, ask: &Ask, a: Answer) -> Option<String> {
        let mut out;
        let mut new = None;
        if a.allow {
            let mut input = ask.input.clone();
            if let Some(answers) = a.answers { input["answers"] = answers; }
            out = json!({ "behavior": "allow", "updatedInput": input });
            new = a.offer;
            if ask.shown.get("plan").is_some() { new = Some(json!({ "type": "setMode", "mode": if a.edits { "acceptEdits" } else { "default" }, "destination": "session" })); }
            if let Some(p) = &new { out["updatedPermissions"] = json!([p]); }
        } else { out = json!({ "behavior": "deny", "message": if a.message.is_empty() { "The person said no to this.".to_string() } else { a.message } }); }
        self.send(json!({ "type": "control_response", "response": { "subtype": "success", "request_id": ask.shown["id"], "response": out } }));
        new.filter(|p| s(p, "type") == "setMode").and_then(|p| some(&p, "mode"))
    }

    /// Asks Claude to stop, as Esc does in the terminal, and only kills it if that does not work.
    pub fn stop(&mut self, _app: &Shared, st: &mut State, turn: &str) {
        if let Some(s) = self.subs.values().find(|s| s.turn == turn) { return self.stop_agent(&s.node) }
        if self.stopped { return self.kill() }
        self.stopped = true;
        for s in self.subs.values() { if st.turn(&self.place(s)).is_some_and(Turn::running) { self.stop_agent(&s.node); } }
        // If it has answered it was only waiting for its agents.
        if self.idle { if let Some(p) = &mut self.proc { p.end(); } } else { self.control("stop".into(), json!({ "subtype": "interrupt" })); }
        if let Some(kill) = self.proc.as_ref().map(Proc::killer) { tokio::spawn(async move { tokio::time::sleep(Duration::from_secs(5)).await; let _ = kill.send(()); }); }
    }

    fn finish(&mut self, app: &Shared, st: &mut State, failure: Option<String>) {
        if std::mem::replace(&mut self.over, true) { return }
        let at = self.at.clone();
        for task in self.subs.keys().cloned().collect::<Vec<_>>() {
            let a = self.place_of(&task);
            if st.turn(&a).is_some_and(Turn::running) { self.sub_ended(app, st, &task, "stopped", ""); }
            else {
                st.running.remove(&a.turn);
                if st.maps.get(&a.map).and_then(|m| m.node(&a.node)).and_then(|n| n.turns.last()).is_some_and(|t| t.id == a.turn) { self.copy(app, st, &task); }
            }
        }
        st.running.remove(&at.turn);
        if let Some(t) = st.turn_mut(&at) { t.asks.clear(); }
        follow(app, st, &at, None);
        if let Some(f) = &self.cut_file { let _ = std::fs::remove_file(f); }
        let result = self.result.take();
        let bad = result.as_ref().is_some_and(|r| yes(r, "is_error"));
        let why = [failure.unwrap_or_default(), self.problem.trim().to_string(), result.as_ref().map(|r| strings(&r["errors"]).join("\n")).unwrap_or_default(), if bad { s(result.as_ref().unwrap(), "result").to_string() } else { String::new() }]
            .into_iter().find(|w| !w.is_empty()).unwrap_or_default();
        let Some(t) = st.turn_mut(&at) else { return };
        if !self.stopped && t.reply.is_empty() && let Some(b) = &self.base {
            if why.to_lowercase().contains("no conversation found") {
                if let Some(s) = &b.session { st.forget_session(&at.map, s); }
                return run::run(app, st, &at); // the session file is gone: go again from the saved text
            }
            if self.cut_file.is_some() && result.is_none() { return again(app, st, &at, &b.id, |t| t.cut = None) }
        }
        match &result {
            Some(r) if !bad => {
                (t.status, t.session) = ("done".into(), self.session.clone());
                if t.reply.is_empty() { t.reply = match s(r, "result") { "" if t.compacted => "The chat so far was summarised to free up context.", x => x }.into(); }
            }
            _ if self.stopped => { t.status = "stopped".into(); t.session = result.as_ref().and(self.session.clone()); } // a clean stop keeps its context
            _ => { t.status = "failed".into(); t.error = Some(if why.is_empty() { "Claude Code stopped without an answer.".into() } else { why }); }
        }
        t.settle_spent();
        t.unseen = t.status != "stopped";
        run::keep_shown(app, st, &at);
        app.save(st, &at.map, false);
        app.tell_turn(st, &at);
    }
}

/* ---------- what is available in a folder ---------- */

type Answered = Awaited<BoxFuture<'static, Result<Value, String>>>;
#[derive(Default)]
pub struct Catalogs(Mutex<HashMap<(PathBuf, bool), (Instant, Answered)>>);
impl Catalogs {
    /// What was found in a folder in the last five minutes, or looks again. Failures are not kept.
    pub async fn get(&self, folder: PathBuf, codex: bool, fresh: bool, look: impl Future<Output = Result<Value, String>> + Send + 'static) -> Result<Value, String> {
        let key = (folder, codex);
        let wait = {
            let mut all = self.0.lock();
            match all.get(&key).filter(|k| !fresh && k.0.elapsed().as_secs() < 300) {
                Some(k) => k.1.clone(),
                None => {
                    let task = tokio::spawn(look);
                    let wait = async move { task.await.unwrap_or_else(|_| Err("Something went wrong in the server.".into())) }.boxed().shared();
                    all.insert(key.clone(), (Instant::now(), wait.clone()));
                    wait
                }
            }
        };
        let done = wait.await;
        if done.is_err() { self.0.lock().remove(&key); }
        done
    }
}

fn pick(l: &[Value], keys: &[&str]) -> Value {
    l.iter().map(|x| Value::Object(keys.iter().filter_map(|k| Some((k.to_string(), x.get(*k)?.clone()))).collect())).collect()
}
/// Starts Claude Code without a prompt (which uses no tokens) and asks for its agents, commands, models and MCP servers.
pub async fn catalog(app: Shared, folder: PathBuf) -> Result<Value, String> {
    let args: Vec<String> = PROTOCOL.iter().map(|s| s.to_string()).chain(app.config.extra.iter().cloned()).collect();
    let claude = &app.config.claude;
    let (p, mut said) = proc::spawn(claude, &args, &folder, &env(None)).map_err(|e| why(claude, &e))?;
    let ask = |id: String, what: &str| p.send(&json!({ "type": "control_request", "request_id": id, "request": { "subtype": what } }));
    ask("start".into(), "initialize");
    let (mut info, mut servers, mut asked, mut problem) = (None, json!([]), 0, String::new());
    let talk = async {
        while let Some(o) = said.recv().await {
            let e = match o { Out::Line(l) => serde_json::from_str::<Value>(&l).unwrap_or(Value::Null), Out::Err(s) => { problem = tail(&format!("{problem}{s}"), 2000); continue } Out::End => break };
            if s(&e, "type") != "control_response" { continue }
            let r = &e["response"]["response"];
            if s(&e["response"], "request_id") == "start" {
                info = Some(json!({ "folder": show(&folder), "models": pick(list(r, "models"), &["value", "displayName", "description", "supportedEffortLevels"]),
                    "agents": pick(list(r, "agents"), &["name", "description"]), "commands": pick(list(r, "commands"), &["name", "description", "argumentHint"]) }));
            } else {
                servers = list(r, "mcpServers").iter().map(|x| { let mut o = json!({ "name": x["name"], "status": x["status"], "tools": list(x, "tools").len() }); if let Some(e) = x.get("error") { o["error"] = e.clone(); } o }).collect();
                if info.is_some() && !servers.as_array().unwrap().iter().any(|x| x["status"] == "pending") { break }
                tokio::time::sleep(Duration::from_millis(600)).await;
            }
            asked += 1;
            ask(format!("mcp{asked}"), "mcp_status");
        }
    };
    let _ = tokio::time::timeout(Duration::from_secs(20), talk).await;
    p.kill();
    let Some(mut info) = info else { return Err(if problem.trim().is_empty() { "Claude Code did not answer.".into() } else { problem.trim().into() }) };
    info["servers"] = servers;
    Ok(info)
}

/// How much of the plan is used. Asking uses no tokens. Nothing is reported for an account without a plan, or if Claude Code is too old to say.
pub async fn usage(app: Shared) {
    let args: Vec<String> = PROTOCOL.iter().chain(&["--tools", "", "--strict-mcp-config"]).map(|s| s.to_string()).chain(app.config.extra.iter().cloned()).collect();
    let Ok((p, mut said)) = proc::spawn(&app.config.claude, &args, &app.config.data, &env(None)) else { return };
    let ask = |id: &str, what: &str| p.send(&json!({ "type": "control_request", "request_id": id, "request": { "subtype": what } }));
    ask("start", "initialize");
    let _ = tokio::time::timeout(Duration::from_secs(20), async {
        while let Some(o) = said.recv().await {
            let Out::Line(l) = o else { continue };
            let e: Value = serde_json::from_str(&l).unwrap_or(Value::Null);
            if s(&e, "type") != "control_response" { continue }
            if s(&e["response"], "request_id") == "start" { ask("usage", "get_usage"); continue }
            let r = &e["response"]["response"]["rate_limits"];
            let part = |w: &Value| w["utilization"].as_f64().map(|u| u / 100.0);
            if r["five_hour"].is_object() || r["seven_day"].is_object() { app.set_usage(&mut app.state.lock(), "claude", part(&r["five_hour"]), part(&r["seven_day"])); }
            break;
        }
    }).await;
    p.kill();
}
