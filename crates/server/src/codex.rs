//! Runs prompts through OpenAI's Codex, with the ChatGPT plan it is signed in to, with an OpenAI API key, or with a model in
//! Ollama (see ollama.rs).
//!
//! It talks to `codex app-server`: one line of JSON per message, over stdin and stdout. A chat is a "thread" that Codex saves.
//! turn.session = the thread a reply is in, turn.upto = Codex's id of that turn. The next prompt in the same chat goes on in
//! that thread. A branch, or a prompt after a try that failed, copies the thread up to that turn first (thread/fork).
use crate::claude::{add_text, follow, tell_spent, tell_tool};
use crate::commands;
use crate::keys;
use crate::model::*;
use crate::ollama;
use crate::proc::{self, Env, Out, Proc};
use crate::run::{self, Run};
use crate::sessions::{self, Calls};
use crate::state::*;
use crate::util::*;
use indexmap::IndexMap;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::oneshot;

const KEY: &str = "BLUETREE_OPENAI_KEY";

/// Dollars per million tokens: new input, from cache, written to cache, output. Above LONG tokens of input a call costs more.
/// From https://developers.openai.com/api/docs/pricing, December 2026. A model that is not listed is shown without a price.
const LONG: u64 = 272_000;
const PRICES: [(&str, [f64; 4], [f64; 4]); 11] = [
    ("gpt-6.3-astra", [8.0, 0.4, 10.0, 40.0], [16.0, 0.8, 20.0, 60.0]), ("gpt-6.2-astra", [8.0, 0.4, 10.0, 40.0], [16.0, 0.8, 20.0, 60.0]),
    ("gpt-6.2-sol", [2.0, 0.1, 2.5, 10.0], [4.0, 0.2, 5.0, 15.0]), ("gpt-6.1-sol", [2.0, 0.1, 2.5, 10.0], [4.0, 0.2, 5.0, 15.0]),
    ("gpt-6.1-terra", [1.0, 0.05, 1.25, 5.0], [2.0, 0.1, 2.5, 7.5]), ("gpt-6-astra", [10.0, 1.0, 12.5, 50.0], [20.0, 2.0, 25.0, 75.0]),
    ("gpt-6-sol", [2.0, 0.2, 2.5, 10.0], [4.0, 0.4, 5.0, 15.0]), ("gpt-6-luna", [0.1, 0.01, 0.125, 0.5], [0.2, 0.02, 0.25, 0.75]),
    ("gpt-5.6-sol", [5.0, 0.5, 6.25, 30.0], [10.0, 1.0, 12.5, 45.0]), ("gpt-5.6-terra", [2.0, 0.2, 2.5, 12.0], [4.0, 0.4, 5.0, 18.0]),
    ("gpt-5.6-luna", [0.2, 0.02, 0.25, 1.2], [0.4, 0.04, 0.5, 1.8]),
];
/// Fresh, read, written and output tokens of one call.
fn split(u: &Value) -> [u64; 4] {
    let (read, write) = (n(u, "cachedInputTokens"), n(u, "cacheWriteInputTokens"));
    [n(u, "inputTokens").saturating_sub(read + write), read, write, n(u, "outputTokens")]
}
fn price(model: &str, u: &Value) -> Option<f64> {
    let (_, low, high) = PRICES.iter().find(|p| p.0 == model)?;
    let p = if n(u, "inputTokens") > LONG { high } else { low };
    Some(split(u).iter().zip(p).map(|(t, p)| *t as f64 * p).sum::<f64>() / 1e6)
}

/// The nearest thing Codex has to each permission mode: when it asks, what it may write, and who answers.
pub fn rights(mode: &str) -> (&'static str, Value, &'static str) {
    let write = json!({ "type": "workspaceWrite", "writableRoots": [], "networkAccess": false, "excludeTmpdirEnvVar": false, "excludeSlashTmp": false });
    let look = json!({ "type": "readOnly", "networkAccess": false });
    match mode {
        "acceptEdits" => ("on-request", write, "user"),
        "auto" => ("on-request", write, "auto_review"),
        "bypassPermissions" => ("never", json!({ "type": "dangerFullAccess" }), "user"),
        "none" => ("never", look, "user"),
        _ => ("on-request", look, "user"),
    }
}
fn brief(s: &str) -> String { clip(&squash(s), 160) }
/// Codex reports commands wrapped in a shell: /bin/zsh -lc "..."
fn bare(c: &str) -> String {
    let inner = |q: char| re!(r"^\S*sh -l?c ").find(c).and_then(|m| c[m.end()..].strip_prefix(q)?.strip_suffix(q));
    if let Some(x) = inner('"') { re!(r#"\\(["\\$`])"#).replace_all(x, "$1").into_owned() } else if let Some(x) = inner('\'') { x.replace("'\\''", "'") } else { c.into() }
}
fn label(rule: &[String]) -> String {
    let wrapped = rule.len() > 2 && rule[0].ends_with("sh") && matches!(rule[1].as_str(), "-c" | "-lc");
    flat(&brief(&if wrapped { rule[2].clone() } else { rule.join(" ") }), 60)
}

fn env(key: Option<String>) -> Env {
    // With these set, Codex could bill an API account in place of the signed-in plan.
    Env { without: vec!["GUIDE_OPENAI_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", KEY], with: key.map(|k| vec![(KEY.into(), k)]).unwrap_or_default() }
}

/// Where Codex was found.
#[derive(Default)]
pub struct Known(tokio::sync::Mutex<Option<String>>);
impl Known { pub async fn forget(&self) { *self.0.lock().await = None; } }
/// Codex can be installed twice, by itself and inside its app. The newest one knows the most models.
async fn binary(app: &App) -> Option<String> {
    if let Some(b) = std::env::var("CODEX_BIN").ok().filter(|b| !b.is_empty()) { return Some(b) }
    let mut known = app.codex.0.lock().await;
    if known.is_some() { return known.clone() }
    let inside = "Applications/Codex.app/Contents/Resources/codex";
    let places = ["codex".into(), "/opt/homebrew/bin/codex".into(), "/usr/local/bin/codex".into(), format!("/{inside}"), show(&home().join(inside))];
    let look = places.map(|bin| async move {
        let run = async { let c = proc::command(&bin, &["--version".into()], &home(), &env(None)).kill_on_drop(true).spawn().ok()?; c.wait_with_output().await.ok() };
        let out = tokio::time::timeout(Duration::from_secs(10), run).await.ok()??;
        let v = re!(r"([0-9]+)\.([0-9]+)\.([0-9]+)").captures(&String::from_utf8_lossy(&out.stdout)).map(|c| [1, 2, 3].map(|i| c[i].parse::<u64>().unwrap_or(0)))?;
        out.status.success().then_some((v, bin))
    });
    // Of two that are the same, the first one.
    let best = futures_util::future::join_all(look).await.into_iter().flatten().rev().max_by_key(|f| f.0).map(|f| f.1);
    *known = best.clone();
    best
}

type Reply = oneshot::Sender<Result<Value, String>>;
/// A connection to a running Codex.
#[derive(Clone)]
pub struct Codex { proc: Arc<Proc>, waits: Arc<Mutex<Option<HashMap<String, Reply>>>>, count: Arc<AtomicU64> }
impl Codex {
    fn send(&self, v: Value) { self.proc.send(&v); }
    pub fn kill(&self) { self.proc.kill(); }
    async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let gone = || "Codex has stopped.".to_string();
        let (tx, rx) = oneshot::channel();
        let id = format!("b{}", self.count.fetch_add(1, Ordering::Relaxed) + 1);
        self.waits.lock().as_mut().ok_or_else(gone)?.insert(id.clone(), tx);
        self.send(json!({ "id": id, "method": method, "params": params }));
        rx.await.map_err(|_| gone())?
    }
    /// Calls without waiting for the answer.
    fn tell(&self, method: &'static str, params: Value) { let c = self.clone(); tokio::spawn(async move { let _ = c.call(method, params).await; }); }
    async fn within(&self, ms: u64, method: &str, params: Value) -> Value { tokio::time::timeout(Duration::from_millis(ms), self.call(method, params)).await.ok().and_then(Result::ok).unwrap_or(Value::Null) }
}

enum Said { Event(Value), Answer(Value), Gone(String) }
/// Starts Codex and shakes hands. `heard` gets everything it says on its own, a copy of each answer before the caller has it, and once that it has ended.
async fn open(app: &App, cwd: &Path, key: Option<String>, heard: impl Fn(Said) + Send + 'static) -> Result<Codex, String> {
    let bin = binary(app).await.ok_or("Codex was not found. Install it with \"npm install -g @openai/codex\" and run \"codex login\", or set CODEX_BIN to its full path.")?;
    let (p, mut said) = proc::spawn(&bin, &["app-server".into()], cwd, &env(key)).map_err(|e| e.to_string())?;
    let codex = Codex { proc: Arc::new(p), waits: Arc::new(Mutex::new(Some(HashMap::new()))), count: Default::default() };
    let waits = codex.waits.clone();
    tokio::spawn(async move {
        let mut problem = String::new();
        while let Some(o) = said.recv().await {
            match o {
                Out::Line(l) => {
                    let Ok(e) = serde_json::from_str::<Value>(&l) else { continue };
                    if yes(&e, "method") { heard(Said::Event(e)); continue }
                    let w = waits.lock().as_mut().and_then(|w| w.remove(s(&e, "id")));
                    if let Some(w) = w {
                        let r = if e["error"].is_object() { Err(some(&e["error"], "message").filter(|m| !m.is_empty()).unwrap_or("Codex refused.".into())) } else { Ok(e["result"].clone()) };
                        if let Ok(r) = &r { heard(Said::Answer(r.clone())); }
                        let _ = w.send(r);
                    }
                }
                Out::Err(s) => problem = tail(&format!("{problem}{s}"), 4000),
                Out::End => {
                    let why = problem.trim().lines().last().filter(|l| !l.is_empty()).unwrap_or("Codex stopped without an answer.").to_string();
                    heard(Said::Gone(why.clone()));
                    for (_, w) in waits.lock().take().into_iter().flatten() { let _ = w.send(Err(why.clone())); }
                }
            }
        }
    });
    if let Err(e) = codex.call("initialize", json!({ "clientInfo": { "name": "bluetree", "title": "Bluetree", "version": "1" }, "capabilities": { "experimentalApi": true } })).await { codex.kill(); return Err(e) }
    codex.send(json!({ "method": "initialized" }));
    Ok(codex)
}

/// Codex reads AGENTS.md by itself. This adds what the person wrote for Claude, so both follow the same rules.
fn standing() -> String {
    let s = std::fs::read_to_string(claude_home().join("CLAUDE.md")).unwrap_or_default();
    if s.trim().is_empty() { String::new() } else { format!("\n\nThe person's standing instructions for every project, from their CLAUDE.md:\n\n{}", s.trim()) }
}
async fn settings_for(codex: &Codex, cwd: &str, toolset: &str, key: bool) -> Result<Value, String> {
    let mut c = json!({ "project_doc_fallback_filenames": ["CLAUDE.md"] });
    if key {
        c["model_providers"] = json!({ "bluetree": { "name": "OpenAI API key", "base_url": keys::openai_url(), "env_key": KEY, "wire_api": "responses" } });
        c["shell_environment_policy.exclude"] = json!([KEY]);
    }
    if toolset != "full" {
        let all = codex.call("config/read", json!({ "cwd": cwd })).await?;
        for name in all["config"]["mcp_servers"].as_object().into_iter().flat_map(|o| o.keys()).filter(|n| good_id(n)) { c[format!("mcp_servers.{name}.enabled")] = false.into(); }
        c["features.apps"] = false.into(); // the services connected to the ChatGPT account
        if toolset == "none" { for k in ["features.shell_tool", "features.unified_exec", "features.multi_agent"] { c[k] = false.into(); } c["web_search"] = "disabled".into(); }
    }
    Ok(c)
}

/// How an answer from the person becomes what Codex expects.
enum Kind { Command, Edit, Access(Value), Question(Value), Form { fields: Vec<(String, Value)>, form: bool } }
fn field_name(k: &str, f: &Value) -> String { [s(f, "description"), s(f, "title"), k].into_iter().find(|x| !x.is_empty()).unwrap_or(k).into() }
impl Kind {
    fn reply(&self, a: &Answer) -> Value {
        let said = |q: &str| a.answers.as_ref().map(|x| s(x, q).to_string()).unwrap_or_default();
        match self {
            Kind::Command => json!({ "decision": if a.allow { a.offer.clone().unwrap_or("accept".into()) } else { "decline".into() } }),
            Kind::Edit => json!({ "decision": if a.allow { "accept" } else { "decline" } }),
            Kind::Access(p) => {
                let given: serde_json::Map<String, Value> = if a.allow { p.as_object().into_iter().flatten().filter(|(k, _)| yes(p, k)).map(|(k, v)| (k.clone(), v.clone())).collect() } else { Default::default() };
                json!({ "permissions": given, "scope": "turn" })
            }
            Kind::Question(qs) => {
                let all: serde_json::Map<String, Value> = qs.as_array().into_iter().flatten().map(|q| { let x = said(s(q, "question")); (s(q, "id").into(), json!({ "answers": if x.is_empty() { vec![] } else { vec![x] } })) }).collect();
                json!({ "answers": all })
            }
            Kind::Form { .. } if !a.allow => json!({ "action": "decline", "content": null, "_meta": null }),
            Kind::Form { fields, form } => {
                let content: serde_json::Map<String, Value> = fields.iter().map(|(k, f)| {
                    let x = said(&field_name(k, f));
                    (k.clone(), match s(f, "type") { "boolean" => re!(r"(?i)^(yes|true)$").is_match(&x).into(), "number" | "integer" => x.trim().parse::<i64>().map(Value::from).unwrap_or_else(|_| json!(x.trim().parse::<f64>().ok())), _ => x.into() })
                }).collect();
                json!({ "action": "accept", "content": if *form { Value::Object(content) } else { Value::Null }, "_meta": null })
            }
        }
    }
}

pub struct CodexJob {
    id: u64,
    at: At,
    plan: bool,
    /// It runs through Ollama.
    local: bool,
    /// It runs on this computer, so it costs nothing.
    free: bool,
    model: String,
    codex: Option<Codex>,
    thread: Option<String>,
    /// Codex's id of the turn it is on.
    now: Option<String>,
    stopped: bool,
    over: bool,
    idle: bool,
    /// The person said yes to all edits.
    edits: bool,
    closing: u64,
    pub asks: IndexMap<String, Ask>,
    kinds: HashMap<String, (Value, Kind)>,
    talking: Option<String>,
    result: Option<Value>,
    /// Item id to its steps.
    steps: HashMap<String, Vec<String>>,
    streamed: HashSet<String>,
    /// Threads of agents that are at work.
    others: HashSet<String>,
    calls: Calls,
    already: Option<Spent>,
    cost: Option<f64>,
}
/// Works on a job. It is taken out meanwhile, and only put back if it is not over.
pub fn with<R>(_app: &Shared, st: &mut State, id: u64, f: impl FnOnce(&mut State, &mut CodexJob) -> R) -> Option<R> {
    match st.jobs.remove(&id) {
        Some(Job::Codex(mut j)) => {
            let r = f(st, &mut j);
            if !j.over { st.jobs.insert(id, Job::Codex(j)); }
            Some(r)
        }
        Some(other) => { st.jobs.insert(id, other); None }
        None => None,
    }
}

pub fn run(app: &Shared, st: &mut State, at: &At, r: Run) {
    let id = st.next();
    let Some(t) = st.turn_mut(at) else { return };
    let (via, model) = t.model.split_once(':').unwrap_or(("codex", &t.model));
    let (via, model) = (via.to_string(), model.to_string());
    t.agent = Some(String::new());
    t.upto = None;
    let already = t.spent.clone().flatten();
    let cost = already.as_ref().map(|a| a.cost).unwrap_or(Some(0.0));
    let job = CodexJob { id, at: at.clone(), plan: via == "codex", local: via == "ollama", free: false, model: model.clone(), codex: None, thread: None, now: None, stopped: false, over: false, idle: false, edits: false, closing: 0, asks: Default::default(), kinds: Default::default(),
        talking: None, result: None, steps: Default::default(), streamed: Default::default(), others: Default::default(), calls: Calls::new(), already, cost: cost.or(Some(0.0)) };
    let turn = t.clone();
    st.jobs.insert(id, Job::Codex(Box::new(job)));
    st.running.insert(at.turn.clone(), id);
    app.save(st, &at.map, false);
    app.tell_turn(st, at);
    let (app, at) = (app.clone(), at.clone());
    tokio::spawn(async move {
        if let Err(e) = start(&app, &at, id, turn, model, via, r).await {
            let st = &mut *app.state.lock();
            with(&app, st, id, |st, j| j.finish(&app, st, Some(e)));
        }
    });
}

async fn start(app: &Shared, at: &At, id: u64, turn: Turn, model: String, via: String, r: Run) -> Result<(), String> {
    let key = if via == "openai" { Some(app.keys.get("openai").ok_or("There is no OpenAI API key. Add one under Options, or choose another model.")?) } else { None };
    let (has_key, cwd) = (key.is_some(), turn.began.clone().unwrap_or_default());
    let me = app.clone();
    let codex = open(app, Path::new(&cwd), key, move |e| {
        let st = &mut *me.state.lock();
        with(&me, st, id, |st, j| match e {
            Said::Event(e) => j.hear(&me, st, e),
            // Noted here, since what Codex says next may be about it.
            Said::Answer(a) => if let (None, Some(t)) = (&j.thread, a["thread"]["id"].as_str()) { j.thread = Some(t.into()); },
            Said::Gone(why) => j.finish(&me, st, Some(why)),
        });
    }).await?;
    // Says whether to go on: the person may have stopped it meanwhile.
    let go_on = || {
        let st = &mut *app.state.lock();
        with(app, st, id, |st, j| { if j.codex.is_none() { j.codex = Some(codex.clone()); } if j.stopped { j.finish(app, st, None); } !j.over }).unwrap_or(false)
    };
    if !go_on() { codex.kill(); return Ok(()) }
    let roots = commands::skill_roots(Path::new(&cwd));
    if !roots.is_empty() { let _ = codex.call("skills/extraRoots/set", json!({ "extraRoots": roots })).await; }
    let mode = if turn.toolset() == "full" { turn.mode() } else { "none" };
    let mut now = rights(mode);
    let mut config = settings_for(&codex, &cwd, turn.toolset(), has_key).await?;
    let (mut hint, mut sees) = ("", true);
    let local = via == "ollama";
    if local {
        let name = model.clone();
        let found = tokio::task::spawn_blocking(move || ollama::load(&name)).await.map_err(|e| e.to_string())??;
        with(app, &mut app.state.lock(), id, |_, j| j.free = !found.cloud);
        if !go_on() { codex.kill(); return Ok(()) }
        for (k, v) in ollama::settings(found.window).as_object().unwrap() { config[k] = v.clone(); }
        (now, hint, sees) = (ollama::rights(mode, now), ollama::hint(mode), found.sees);
    }
    let (when, reach, reviewer) = now;
    // Started with a read-only sandbox, because Codex puts a folder on its list of trusted ones when a thread may write there. The turn below sets the one that counts.
    let mut setup = json!({ "cwd": cwd, "model": model, "approvalPolicy": when, "approvalsReviewer": reviewer, "sandbox": "read-only", "developerInstructions": format!("{}{hint}{}", r.instructions, standing()), "config": config });
    if has_key { setup["modelProvider"] = "bluetree".into(); }
    if local { setup["modelProvider"] = ollama::PROVIDER.into(); }
    let with_setup = |more: Value| { let mut p = more; for (k, v) in setup.as_object().unwrap() { p[k] = v.clone(); } p };
    // Only the first prompt that follows a reply, in the same chat, can go on in its thread. Any other gets a copy that ends there.
    let mut same = false;
    let mut opened = Ok(Value::Null);
    if let Some(b) = &r.base {
        {
            let st = &mut *app.state.lock();
            if let Some(t) = st.node_mut(&at.map, &at.node).and_then(|n| n.turns.iter_mut().find(|t| t.id == b.id)).filter(|t| !t.continued) { t.continued = true; same = true; }
        }
        opened = if same { codex.call("thread/resume", with_setup(json!({ "threadId": b.session, "excludeTurns": true }))).await }
            else { codex.call("thread/fork", with_setup(json!({ "threadId": b.session, "lastTurnId": b.upto, "excludeTurns": true }))).await };
    }
    if let Err(e) = opened {
        if !re!(r"(?i)no rollout found|not found|is archived|does not exist").is_match(&e) { return Err(e) }
        codex.kill();
        let st = &mut *app.state.lock();
        // Codex no longer has it: go again from the saved text.
        let open = with(app, st, id, |_, j| j.over = true).is_some();
        if let Some(old) = r.base.and_then(|b| b.session) { st.forget_session(&at.map, &old); }
        if open { run::run(app, st, at); }
        return Ok(());
    }
    if r.base.is_none() { codex.call("thread/start", setup.clone()).await?; }
    let thread = { with(app, &mut app.state.lock(), id, |_, j| j.thread.clone()).flatten() };
    let Some(thread) = thread.or(if same { r.base.as_ref().and_then(|b| b.session.clone()) } else { None }) else { return Ok(()) };
    { with(app, &mut app.state.lock(), id, |_, j| j.thread = Some(thread.clone())); }
    if !same { codex.tell("thread/name/set", json!({ "threadId": thread, "name": clip(&brief(&turn.prompt), 80) })); }
    if !go_on() { return Ok(()) }
    let text = |s: &str| json!({ "type": "text", "text": s, "text_elements": [] });
    if let Some((name, args, loose)) = &r.command {
        if name == "compact" {
            if r.base.is_none() { return Err("There is nothing to summarize yet. Send a message first.".into()) }
            if *loose { return Err("Codex does not have the latest replies yet. Send it a message first, then use /compact.".into()) }
            return codex.call("thread/compact/start", json!({ "threadId": thread })).await.map(|_| ());
        }
        let target = if args.is_empty() { json!({ "type": "uncommittedChanges" }) } else { json!({ "type": "custom", "instructions": args }) };
        return codex.call("review/start", json!({ "threadId": thread, "target": target, "delivery": "inline" })).await.map(|_| ());
    }
    let effort = Some(turn.effort()).filter(|e| !e.is_empty());
    let input: Vec<Value> = r.blocks.iter().map(|b| if s(b, "type") == "image" && !sees { text("(A picture is left out here, because this model cannot see pictures.)") } else if s(b, "type") == "image" { json!({ "type": "image", "url": format!("data:{};base64,{}", s(&b["source"], "media_type"), s(&b["source"], "data")) }) } else { text(s(b, "text")) }).chain([text(&r.prompt)]).collect();
    codex.call("turn/start", json!({ "threadId": thread, "cwd": cwd, "model": model, "effort": effort, "approvalPolicy": when, "approvalsReviewer": reviewer, "sandboxPolicy": reach, "input": input,
        "collaborationMode": { "mode": if turn.mode() == "plan" { "plan" } else { "default" }, "settings": { "model": model, "reasoning_effort": effort, "developer_instructions": null } } })).await.map(|_| ())
}

impl CodexJob {
    pub fn kill(&self) { if let Some(c) = &self.codex { c.kill(); } }
    fn send(&self, v: Value) { if let Some(c) = &self.codex { c.send(v); } }
    fn say(&mut self, app: &Shared, st: &mut State, id: &str, text: &str) {
        let more = self.talking.as_deref() != Some(id) && st.turn(&self.at).is_some_and(|t| !t.reply.is_empty());
        self.talking = Some(id.into());
        self.streamed.insert(id.into());
        add_text(app, st, &self.at, &format!("{}{text}", if more { "\n\n" } else { "" }));
    }
    pub fn show_asks(&self, app: &Shared, st: &mut State) {
        let asks: Vec<Value> = self.asks.values().map(|a| a.shown.clone()).collect();
        if let Some(t) = st.turn_mut(&self.at) { t.asks = asks.clone(); }
        app.tell(st, &self.at.map, json!({ "type": "asks", "node": self.at.node, "turn": self.at.turn, "asks": asks }));
    }

    /* what Codex does, as steps */

    fn steps_of(x: &Value, folder: &str) -> Vec<Step> {
        let short = |f: &str| f.replacen(&format!("{folder}{}", std::path::MAIN_SEPARATOR), "", 1);
        let step = |name: String, about: String| Step { name, about, ..Default::default() };
        match s(x, "type") {
            "commandExecution" => { let c = bare(s(x, "command")); vec![Step { text: Some(cut(&c, 4000)), ..step("Bash".into(), brief(&c)) }] }
            "fileChange" => list(x, "changes").iter().map(|c| {
                let (kind, diff) = (s(&c["kind"], "type"), s(c, "diff"));
                let st = step(if kind == "add" { "Write" } else { "Edit" }.into(), short(s(c, "path")));
                if kind == "add" { Step { new: Some(cut(diff, 4000)), ..st } } else { Step { text: Some(cut(if kind == "delete" { "Deleted" } else { diff }, 4000)), ..st } }
            }).collect(),
            "mcpToolCall" => vec![Step { text: Some(cut(&if x["arguments"].is_null() { "{}".into() } else { pretty(&x["arguments"]) }, 4000)), ..step(format!("mcp__{}__{}", s(x, "server"), s(x, "tool")), String::new()) }],
            "webSearch" => vec![step("WebSearch".into(), brief([s(x, "query"), s(&x["action"], "query"), s(&x["action"], "url")].into_iter().find(|q| !q.is_empty()).unwrap_or("")))],
            "imageView" => vec![step("Read".into(), short(s(x, "path")))],
            "imageGeneration" => vec![step("Image".into(), brief(s(x, "revisedPrompt")))],
            "subAgentActivity" if s(x, "kind") != "completed" => {
                let did = match s(x, "kind") { "started" => "Started", "interrupted" => "Stopped", _ => "Wrote to" };
                vec![step("Agent".into(), format!("{did} {}", s(x, "agentPath").rsplit('/').next().filter(|a| !a.is_empty()).unwrap_or("an agent")))]
            }
            _ => vec![],
        }
    }
    fn begun(&mut self, app: &Shared, st: &mut State, x: &Value) {
        let id = s(x, "id").to_string();
        if self.steps.contains_key(&id) { return }
        let Some(t) = st.turn_mut(&self.at) else { return };
        let all: Vec<Step> = Self::steps_of(x, t.place.as_ref().map(|p| p.folder.as_str()).unwrap_or("")).into_iter().enumerate().map(|(i, s)| Step { id: Some(format!("{id}#{i}")), ..s }).collect();
        t.tools.extend(all.iter().cloned());
        for s in &all { tell_tool(app, st, &self.at, s); }
        self.steps.insert(id, all.into_iter().filter_map(|s| s.id).collect());
    }
    fn ended(&mut self, app: &Shared, st: &mut State, x: &Value) {
        self.begun(app, st, x);
        let (kind, status, content) = (s(x, "type"), s(x, "status"), list(&x["result"], "content"));
        let bad = matches!(status, "failed" | "declined") || yes(x, "failure");
        let ids = self.steps.get(s(x, "id")).cloned().unwrap_or_default();
        let Some(t) = st.turn_mut(&self.at) else { return };
        let mut now = Self::steps_of(x, t.place.as_ref().map(|p| p.folder.as_str()).unwrap_or("")).into_iter();
        let mut done = vec![];
        for id in ids {
            let Some(step) = t.tools.iter_mut().find(|s| s.id.as_ref() == Some(&id)) else { continue };
            // Some details only come at the end.
            if let Some(new) = now.next() { step.name = new.name; step.about = new.about; step.text = new.text.or(step.text.take()); step.new = new.new.or(step.new.take()); }
            let said = match kind {
                "commandExecution" => match s(x, "aggregatedOutput") { "" if n(x, "exitCode") != 0 || x["exitCode"].as_i64().is_some_and(|c| c < 0) => format!("Exit code {}", x["exitCode"]), o => o.into() },
                "mcpToolCall" => some(&x["error"], "message").unwrap_or_else(|| content.iter().map(|c| some(c, "text").unwrap_or_else(|| format!("[{}]", s(c, "type")))).collect::<Vec<_>>().join("\n")),
                _ if bad => if status.is_empty() { "failed".into() } else { status.into() },
                _ => String::new(),
            };
            step.out = Some(cut(said.trim(), 1500));
            if bad || (kind == "commandExecution" && yes(x, "exitCode")) { step.error = true; }
            if kind == "mcpToolCall" {
                step.images = content.iter().filter(|c| s(c, "type") == "image" && yes(c, "data")).map(|c| Image { kind: s(c, "mimeType").into(), data: s(c, "data").into() }).collect();
                run::keep_pictures(app, &self.at.map, step);
            }
            if kind == "imageGeneration" {
                let file = s(x, "savedPath");
                if !file.is_empty() && Path::new(file).exists() { run::keep_artifact(app, &self.at.map, step, file, "/"); }
                else if !s(x, "result").is_empty() { step.images = vec![Image { kind: "image/png".into(), data: s(x, "result").into() }]; run::keep_pictures(app, &self.at.map, step); }
            }
            done.push(step.clone());
        }
        for s in &done { tell_tool(app, st, &self.at, s); }
        if kind == "commandExecution" { follow(app, st, &self.at, None); }
    }

    /* what it asks the person */

    fn ask(&mut self, app: &Shared, st: &mut State, e: &Value, shown: Value, kind: Kind, offers: Vec<Value>) {
        let id = format!("{}-{}", self.at.turn, e["id"].as_str().map(str::to_string).unwrap_or_else(|| e["id"].to_string()));
        let mut all = json!({ "id": id, "about": "", "why": s(&e["params"], "reason"), "offers": [] });
        for (k, v) in shown.as_object().unwrap() { if !v.is_null() { all[k] = v.clone(); } }
        self.asks.insert(id.clone(), Ask { shown: all, offers, input: Value::Null, at: self.at.clone() });
        self.kinds.insert(id, (e["id"].clone(), kind));
        self.show_asks(app, st);
    }
    /// Passes on the person's answer. Codex takes no reason with a no, so that is sent as a message. Gives the mode it changed to, if it did.
    pub fn answer(&mut self, ask: &Ask, a: Answer) -> Option<String> {
        let (id, kind) = self.kinds.remove(s(&ask.shown, "id"))?;
        self.send(json!({ "id": id, "result": kind.reply(&a) }));
        if !a.allow && !a.message.is_empty() && let (Some(c), Some(now)) = (&self.codex, &self.now) {
            c.tell("turn/steer", json!({ "threadId": self.thread, "expectedTurnId": now, "input": [{ "type": "text", "text": a.message, "text_elements": [] }] }));
        }
        if a.allow && a.offer == Some("edits".into()) { self.edits = true; return Some("acceptEdits".into()) }
        None
    }
    fn asked(&mut self, app: &Shared, st: &mut State, e: &Value) {
        let p = &e["params"];
        match s(e, "method") {
            "item/commandExecution/requestApproval" => {
                // With these models Codex asks before every command it does not know.
                if self.local && !p["networkApprovalContext"].is_object() && ollama::only_reads(&bare(s(p, "command"))) { return self.send(json!({ "id": e["id"], "result": { "decision": "accept" } })) }
                let (net, line, rule) = (&p["networkApprovalContext"], bare(s(p, "command")), strings(&p["proposedExecpolicyAmendment"]));
                let mut shown = if net.is_object() { json!({ "name": "the network", "about": brief(&format!("{} {}", s(net, "protocol"), s(net, "host"))) }) } else { json!({ "name": "Bash", "about": brief(&line), "text": cut(&line, 4000) }) };
                if !rule.is_empty() { shown["offers"] = json!([{ "rules": [label(&rule)], "where": "codex" }]); }
                let offers = if rule.is_empty() { vec![] } else { vec![json!({ "acceptWithExecpolicyAmendment": { "execpolicy_amendment": rule } })] };
                self.ask(app, st, e, shown, Kind::Command, offers)
            }
            "item/fileChange/requestApproval" => {
                if self.edits { return self.send(json!({ "id": e["id"], "result": { "decision": "accept" } })) }
                let ids = self.steps.get(s(p, "itemId")).cloned().unwrap_or_default();
                let steps: Vec<&Step> = st.turn(&self.at).map(|t| t.tools.iter().filter(|x| x.id.as_ref().is_some_and(|i| ids.contains(i))).collect()).unwrap_or_default();
                let about = steps.iter().map(|x| x.about.as_str()).collect::<Vec<_>>().join(", ");
                let text = steps.iter().map(|x| x.new.as_deref().or(x.text.as_deref()).unwrap_or("")).collect::<Vec<_>>().join("\n");
                let shown = json!({ "name": "Edit", "about": if about.is_empty() { s(p, "grantRoot") } else { &about }, "text": cut(&text, 4000), "offers": [{ "mode": "acceptEdits" }] });
                self.ask(app, st, e, shown, Kind::Edit, vec!["edits".into()])
            }
            "item/permissions/requestApproval" => self.ask(app, st, e, json!({ "name": "more access", "text": cut(&pretty(&p["permissions"]), 4000) }), Kind::Access(p["permissions"].clone()), vec![]),
            "item/tool/requestUserInput" => {
                let qs: Vec<Value> = list(p, "questions").iter().map(|q| json!({ "question": q["question"], "header": q["header"], "options": list(q, "options") })).collect();
                self.ask(app, st, e, json!({ "name": "Question", "questions": qs }), Kind::Question(p["questions"].clone()), vec![])
            }
            "mcpServer/elicitation/request" if !matches!(s(p, "mode"), "form" | "url") => self.send(json!({ "id": e["id"], "result": { "action": "decline", "content": null, "_meta": null } })),
            "mcpServer/elicitation/request" => {
                let form = s(p, "mode") == "form";
                let fields: Vec<(String, Value)> = if form { p["requestedSchema"]["properties"].as_object().into_iter().flatten().map(|(k, v)| (k.clone(), v.clone())).collect() } else { vec![] };
                let shown = if fields.is_empty() { json!({ "name": format!("mcp__{}__request", s(p, "serverName")), "about": brief(s(p, "message")), "text": p["url"] }) } else {
                    let qs: Vec<Value> = fields.iter().map(|(k, f)| {
                        let options = if s(f, "type") == "boolean" { vec!["Yes".to_string(), "No".into()] } else { strings(&f["enum"]) };
                        json!({ "question": field_name(k, f), "header": p["serverName"], "options": options.iter().map(|l| json!({ "label": l })).collect::<Vec<_>>() })
                    }).collect();
                    json!({ "name": "Question", "questions": qs })
                };
                self.ask(app, st, e, shown, Kind::Form { fields, form }, vec![])
            }
            _ => self.send(json!({ "id": e["id"], "error": { "code": -32601, "message": "Not supported here" } })),
        }
    }

    fn count(&mut self, app: &Shared, st: &mut State, p: &Value) {
        let u = &p["tokenUsage"]["last"];
        let mine = p["threadId"].as_str() == self.thread.as_deref();
        let id = format!("{}:{}", s(p, "threadId"), p["tokenUsage"]["total"]["totalTokens"]);
        if !u.is_object() || self.calls.contains_key(&id) || n(u, "inputTokens") + n(u, "outputTokens") == 0 { return }
        if mine && p["turnId"].as_str() != self.now.as_deref() { return } // about an earlier turn
        let [fresh, read, write, out] = split(u);
        sessions::call(&mut self.calls, &id, &json!({ "input_tokens": fresh, "cache_read_input_tokens": read, "cache_creation_input_tokens": write, "output_tokens": out, "output_tokens_details": { "thinking_tokens": u["reasoningOutputTokens"] } }));
        if !self.free { self.cost = price(&self.model, u).and_then(|d| Some(self.cost? + d)); }
        let Some(t) = st.turn_mut(&self.at) else { return };
        if mine {
            t.tokens = Some(n(u, "totalTokens"));
            if let Some(w) = p["tokenUsage"]["modelContextWindow"].as_u64().filter(|w| *w > 0) { t.window = Some(w); }
        }
        t.spent = Some(sessions::spent(&self.calls, self.already.as_ref()).map(|s| Spent { cost: self.cost, ..s }));
        tell_spent(app, st, &self.at);
    }
    /// Done once Codex has answered and none of the agents it started is still at work. It may take another go after one ends.
    fn settle(&mut self, app: &Shared, wait: u64) {
        self.closing += 1;
        if !self.idle || (!self.others.is_empty() && !self.stopped) { return }
        let (app, id, due) = (app.clone(), self.id, self.closing);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            let st = &mut *app.state.lock();
            with(&app, st, id, |st, j| if j.closing == due && j.idle { j.finish(&app, st, None); });
        });
    }
    fn hear(&mut self, app: &Shared, st: &mut State, e: Value) {
        let (p, method) = (&e["params"], s(&e, "method"));
        let mine = self.thread.is_some() && p["threadId"].as_str() == self.thread.as_deref();
        if !e["id"].is_null() { return self.asked(app, st, &e) }
        match method {
            "serverRequest/resolved" => {
                let gone: Vec<String> = self.kinds.iter().filter(|(_, k)| k.0 == p["requestId"]).map(|(id, _)| id.clone()).collect();
                for id in gone { self.kinds.remove(&id); if self.asks.shift_remove(&id).is_some() { self.show_asks(app, st); } }
            }
            "account/rateLimits/updated" => if self.plan { limits(app, st, &p["rateLimits"]); },
            "thread/tokenUsage/updated" => self.count(app, st, p),
            "turn/started" if mine => {
                self.now = some(&p["turn"], "id");
                self.idle = false;
                self.closing += 1;
                if self.stopped { self.interrupt(); }
            }
            "turn/started" => { self.others.insert(s(p, "threadId").into()); }
            "turn/completed" if !mine => { self.others.remove(s(p, "threadId")); self.settle(app, 3000); }
            _ if !mine => {}
            "item/agentMessage/delta" | "item/plan/delta" => self.say(app, st, s(p, "itemId"), s(p, "delta")),
            "item/started" => self.begun(app, st, &p["item"]),
            "item/completed" => {
                let x = &p["item"];
                match s(x, "type") {
                    "agentMessage" | "plan" => {
                        if !self.streamed.contains(s(x, "id")) && yes(x, "text") { self.say(app, st, s(x, "id"), s(x, "text")); }
                        run::keep_shown(app, st, &self.at);
                    }
                    kind => {
                        // The summary may have lost the shared context.
                        if kind == "contextCompaction" && let Some(t) = st.turn_mut(&self.at) { t.compacted = true; t.knows = None; }
                        self.ended(app, st, x);
                    }
                }
            }
            "model/rerouted" => {
                let Some(t) = st.turn_mut(&self.at) else { return };
                let step = Step { id: Some(format!("reroute{}", t.tools.len())), name: "Model".into(), about: format!("OpenAI switched this reply from {} to {}", s(p, "fromModel"), s(p, "toModel")), out: Some(String::new()), ..Default::default() };
                t.tools.push(step.clone());
                tell_tool(app, st, &self.at, &step);
            }
            "turn/completed" => { self.result = Some(p["turn"].clone()); self.idle = true; self.settle(app, 0); }
            _ => {}
        }
    }

    fn interrupt(&self) { if let Some(c) = &self.codex { c.tell("turn/interrupt", json!({ "threadId": self.thread, "turnId": self.now })); } }
    pub fn stop(&mut self, app: &Shared, st: &mut State) {
        let had = std::mem::replace(&mut self.stopped, true);
        if self.codex.is_none() { return } // it ends as soon as Codex has started
        if had || self.now.is_none() || self.idle { return self.finish(app, st, None) }
        self.interrupt();
        let (app, id) = (app.clone(), self.id);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(5)).await;
            let st = &mut *app.state.lock();
            with(&app, st, id, |st, j| j.finish(&app, st, None));
        });
    }
    fn finish(&mut self, app: &Shared, st: &mut State, failure: Option<String>) {
        if std::mem::replace(&mut self.over, true) { return }
        self.kill();
        st.running.remove(&self.at.turn);
        if let Some(t) = st.turn_mut(&self.at) { t.asks.clear(); }
        follow(app, st, &self.at, None);
        let Some(t) = st.turn_mut(&self.at) else { return };
        let how = self.result.as_ref().map(|r| s(r, "status")).unwrap_or("");
        if matches!(how, "completed" | "interrupted") { t.session = self.thread.clone(); t.upto = some(self.result.as_ref().unwrap(), "id"); }
        if how == "completed" {
            t.status = "done".into();
            if t.reply.is_empty() && t.compacted { t.reply = "The chat so far was summarised to free up context.".into(); }
        } else if self.stopped { t.status = "stopped".into(); } else {
            t.status = "failed".into();
            let why = failure.or_else(|| some(&self.result.as_ref()?["error"], "message")).filter(|e| !e.is_empty()).unwrap_or("Codex stopped without an answer.".into());
            t.error = Some(if self.local && why.contains("does not support multimodal") { "There are pictures earlier in this chat, and this model cannot see pictures. Choose one that can.".into() } else { why });
        }
        t.settle_spent();
        t.unseen = t.status != "stopped";
        run::keep_shown(app, st, &self.at);
        app.save(st, &self.at.map, false);
        app.tell_turn(st, &self.at);
    }
}

/* ---------- what there is to choose from ---------- */

fn limits(app: &App, st: &mut State, r: &Value) {
    let all: Vec<&Value> = [&r["primary"], &r["secondary"]].into_iter().filter(|w| w.is_object()).collect();
    if all.is_empty() || !matches!(s(r, "limitId"), "" | "codex") { return }
    let pick = |day: bool| all.iter().find(|w| w["windowDurationMins"].as_f64().is_some_and(|m| (m <= 1440.0) == day)).and_then(|w| w["usedPercent"].as_f64()).map(|u| u / 100.0);
    app.set_usage(st, "codex", pick(true), pick(false));
}

pub async fn catalog(app: Shared, folder: PathBuf) -> Result<Value, String> {
    let codex = open(&app, &folder, None, |_| {}).await?;
    let look = async {
        let (account, models, config, status, used) = tokio::join!(codex.call("account/read", json!({})), codex.call("model/list", json!({ "limit": 100 })), codex.within(8000, "config/read", json!({ "cwd": show(&folder) })),
            codex.within(8000, "mcpServerStatus/list", json!({ "detail": "toolsAndAuthOnly", "limit": 100 })), codex.within(8000, "account/rateLimits/read", json!({})));
        let (account, models) = (account?, models?);
        let plan = s(&account["account"], "type") == "chatgpt";
        if plan { limits(&app, &mut app.state.lock(), &used["rateLimits"]); }
        let set = &config["config"]["mcp_servers"];
        let models: Vec<Value> = list(&models, "data").iter().filter(|x| !yes(x, "hidden")).map(|x| json!({ "id": x["model"], "name": x["displayName"], "description": x["description"], "first": x["isDefault"],
            "efforts": list(x, "supportedReasoningEfforts").iter().map(|e| e["reasoningEffort"].clone()).collect::<Vec<_>>() })).collect();
        let servers: Vec<Value> = list(&status, "data").iter().map(|x| {
            let (name, bad) = (s(x, "name"), yes(x, "toolsError"));
            let state = if set[name]["enabled"] == false { "disabled" } else if s(x, "authStatus") == "notLoggedIn" { "needs-auth" } else if bad { "failed" } else { "connected" };
            let mut o = json!({ "name": if name == "codex_apps" { "ChatGPT apps" } else { name }, "tools": x["tools"].as_object().map_or(0, |t| t.len()), "status": state });
            if bad { o["error"] = x["toolsError"].clone(); }
            o
        }).collect();
        Ok(json!({ "signedIn": account["account"].is_object() || !yes(&account, "requiresOpenaiAuth"), "plan": plan, "models": models, "servers": servers }))
    };
    let done = look.await;
    codex.kill();
    done
}
/// How much of the ChatGPT plan is used. Asking uses no tokens.
pub async fn usage(app: Shared) {
    let Ok(codex) = open(&app, &app.config.data, None, |_| {}).await else { return };
    let account = codex.within(10000, "account/read", json!({})).await;
    if s(&account["account"], "type") == "chatgpt" {
        let used = codex.within(10000, "account/rateLimits/read", json!({})).await;
        limits(&app, &mut app.state.lock(), &used["rateLimits"]);
    }
    codex.kill();
}

/// Run one Guide question with Codex's built-in tools disabled.
pub async fn guide_answer(app: &Shared, model: &str, billing: Option<&str>, messages: Vec<Value>, tools: Value,
    active: impl Fn() -> bool + Send, mut add: impl FnMut(&str) + Send,
    tool: impl Fn(&str, &Value) -> Result<String, String> + Send) -> Result<(), String> {
    let key = billing.map(|service| app.keys.get(service).ok_or("Add an OpenAI API key in Options.")).transpose()?;
    let billed = key.is_some();
    let cwd = std::env::temp_dir();
    let (tx, mut events) = tokio::sync::mpsc::unbounded_channel();
    let codex = open(app, &cwd, key, move |event| { let _ = tx.send(event); }).await?;
    let run = async {
        let mut setup = json!({"cwd":show(&cwd), "model":model, "approvalPolicy":"never", "sandbox":"read-only",
            "ephemeral":true, "developerInstructions":messages[0]["content"], "dynamicTools":tools,
            "config":settings_for(&codex, &show(&cwd), "none", billed).await?});
        if billed { setup["modelProvider"] = "bluetree".into(); }
        let started = codex.call("thread/start", setup).await?;
        let thread = s(&started["thread"], "id");
        if thread.is_empty() { return Err("Codex did not open a Guide thread.".into()); }
        let prompt = messages[1..].iter().map(|m| format!("<{}>\n{}\n</{}>", s(m, "role"), s(m, "content"), s(m, "role"))).collect::<Vec<_>>().join("\n\n");
        codex.call("turn/start", json!({"threadId":thread, "input":[{"type":"text","text":prompt,"text_elements":[]}]})).await?;
        let mut replied = false;
        while let Some(event) = events.recv().await {
            match event {
                Said::Gone(why) => return Err(why),
                Said::Event(e) if s(&e["params"], "threadId") == thread => {
                    let p = &e["params"];
                    match s(&e, "method") {
                        "item/agentMessage/delta" => { add(s(p, "delta")); replied = true; }
                        "item/tool/call" => {
                            let done = tool(s(p, "tool"), &p["arguments"]);
                            let success = done.is_ok();
                            codex.send(json!({"id":e["id"],"result":{"success":success,"contentItems":[{"type":"inputText","text":done.unwrap_or_else(|e| e)}]}}));
                        }
                        "turn/completed" => return if s(&p["turn"], "status") == "completed" && replied { Ok(()) }
                            else { Err(some(&p["turn"]["error"], "message").unwrap_or("Codex stopped without a Guide answer.".into())) },
                        _ if !e["id"].is_null() => codex.send(json!({"id":e["id"],"error":{"code":-32601,"message":"Only Guide tools are available."}})),
                        _ => {}
                    }
                }
                _ => {}
            }
        }
        Err("Codex stopped without a Guide answer.".into())
    };
    let stopped = async { while active() { tokio::time::sleep(Duration::from_millis(100)).await; } };
    let result = tokio::select! { result = run => result, _ = stopped => Err("Guide stopped.".into()) };
    codex.kill();
    result
}
