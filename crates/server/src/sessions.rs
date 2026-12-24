//! Reads chats that Claude Code has already saved on this computer. Never writes to them.
//! A chat is one .jsonl file: a line per event, each pointing at the one before it through parentUuid.
use crate::model::{Image, Spent, Step, Turn};
use crate::util::*;
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

fn root() -> PathBuf { claude_home().join("projects") }
fn parse(l: &str) -> Option<Value> { serde_json::from_str(l).ok().filter(|v: &Value| v.is_object()) }

pub struct Saved { pub id: String, pub file: PathBuf, pub when: f64, pub size: u64 }
pub fn files() -> Vec<Saved> {
    let mut out = vec![];
    for d in std::fs::read_dir(root()).into_iter().flatten().flatten() {
        for f in std::fs::read_dir(d.path()).into_iter().flatten().flatten() {
            let name = f.file_name().to_string_lossy().into_owned();
            let (Some(id), Ok(m)) = (name.strip_suffix(".jsonl"), f.metadata()) else { continue };
            out.push(Saved { id: id.into(), file: f.path(), when: millis(&m), size: m.len() });
        }
    }
    out
}
pub fn millis(m: &std::fs::Metadata) -> f64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs() as f64 * 1000.0 + d.subsec_nanos() as f64 / 1e6).unwrap_or(0.0)
}

/// One tool call, kept small enough to store and show: what it was about, and the change or input itself.
pub fn step(b: &Value, root: &str) -> Step {
    let i = &b["input"];
    let about = ["file_path", "query", "url", "pattern", "command", "description", "skill", "subagent_type"].iter().find(|k| yes(i, k))
        .map(|k| i[*k].as_str().map(str::to_string).unwrap_or_else(|| i[*k].to_string())).unwrap_or_default();
    let mut st = Step { id: some(b, "id"), name: s(b, "name").into(), ..Default::default() };
    st.about = clip(&spaced(&about.replacen(&format!("{root}{}", std::path::MAIN_SEPARATOR), "", 1)), 160);
    if let Some(old) = i["old_string"].as_str() {
        st.old = Some(cut(old, 4000));
        st.new = Some(cut(s(i, "new_string"), 4000));
    } else if let (Some(c), true) = (i["content"].as_str(), yes(i, "file_path")) {
        st.new = Some(cut(c, 4000));
    } else if i.as_object().is_some_and(|o| !o.is_empty()) {
        st.text = Some(cut(&some(i, "command").unwrap_or_else(|| pretty(i)), 4000));
    }
    st
}
fn spaced(s: &str) -> String { re!(r"\s+").replace_all(s, " ").into_owned() }

pub fn outcome(st: &mut Step, b: &Value) {
    let c = &b["content"];
    let said = c.as_str().map(str::to_string).unwrap_or_else(|| list(b, "content").iter().map(|x| if s(x, "type") == "text" { s(x, "text").to_string() } else { format!("[{}]", s(x, "type")) }).collect::<Vec<_>>().join("\n"));
    st.out = Some(cut(said.trim(), 1500));
    if yes(b, "is_error") { st.error = true; }
    // Pictures the tool gave back. They are saved as files right after this.
    st.images = list(b, "content").iter().filter(|x| s(x, "type") == "image" && s(&x["source"], "type") == "base64")
        .map(|x| Image { kind: s(&x["source"], "media_type").into(), data: s(&x["source"], "data").into() }).collect();
}

/* What a turn used, added up from its calls to the model. Each call sends the whole context again. */

/// Input that is new, read from the cache or written to it, and output, of which some is thinking.
#[derive(Clone, Copy, Default)]
pub struct Call { pub fresh: u64, pub read: u64, pub write: u64, pub out: u64, pub think: u64 }
impl Call { pub fn all(&self) -> u64 { self.fresh + self.read + self.write + self.out } }
/// By message id.
pub type Calls = IndexMap<String, Call>;

/// Claude Code reports a call several times, with the final counts last.
pub fn call(calls: &mut Calls, id: &str, u: &Value) {
    let was = calls.get(id).copied().unwrap_or_default();
    let now = Call { fresh: n(u, "input_tokens").max(was.fresh), read: n(u, "cache_read_input_tokens").max(was.read), write: n(u, "cache_creation_input_tokens").max(was.write),
        out: n(u, "output_tokens").max(was.out), think: n(&u["output_tokens_details"], "thinking_tokens").max(was.think) };
    if now.all() > 0 { calls.insert(id.into(), now); }
}
/// `before` = what the turn had used already, when it is run again. `first` = the context its first call was given.
pub fn spent(calls: &Calls, before: Option<&Spent>) -> Option<Spent> {
    if calls.is_empty() { return before.cloned() }
    let mut out = before.cloned().unwrap_or_default();
    out.calls += calls.len() as u64;
    for c in calls.values() { out.fresh += c.fresh; out.read += c.read; out.write += c.write; out.out += c.out; out.think += c.think; }
    let c = &calls[0];
    out.first.get_or_insert(c.fresh + c.read + c.write);
    Some(out)
}
/// The same for the last turn of a chat that is already saved.
pub fn last_spent(lines: Vec<String>) -> Option<Spent> { parsed(lines).turns.pop()?.spent.flatten() }
/// Adds the final counts from a transcript to calls that were seen while it was still being written.
pub fn recount(calls: &mut Calls, lines: &[String]) {
    for l in lines { if let Some(e) = parse(l) { let m = &e["message"]; if m["usage"].is_object() && calls.contains_key(s(m, "id")) { call(calls, s(m, "id"), &m["usage"]); } } }
}

/// Takes out `<name ...>...</name>` for the tags Claude Code adds by itself.
fn untagged(s: &str) -> String {
    let open = re!(r"<(system-reminder|local-command-[A-Za-z0-9_]+|command-[A-Za-z0-9_]+|bash-std[A-Za-z0-9_]+|task-notification)(?:[^A-Za-z0-9_>][^>]*)?>");
    let (mut out, mut at) = (String::new(), 0);
    while let Some(c) = open.captures_at(s, at) {
        let (tag, close) = (c.get(0).unwrap(), format!("</{}>", &c[1]));
        match s[tag.end()..].find(&close) {
            Some(i) => { out.push_str(&s[at..tag.start()]); at = tag.end() + i + close.len(); }
            None => { out.push_str(&s[at..tag.end()]); at = tag.end(); }
        }
    }
    out + &s[at..]
}
/// What the person typed and whether it is a command, or nothing when the line is something Claude Code added by itself.
fn typed(e: &Value) -> Option<(String, bool)> {
    if s(e, "type") != "user" || ["isMeta", "isSidechain", "isCompactSummary", "isVisibleInTranscriptOnly"].iter().any(|k| yes(e, k)) { return None }
    let from = s(&e["origin"], "kind");
    if !from.is_empty() && from != "human" { return None }
    let m = &e["message"];
    let blocks = list(m, "content");
    if blocks.iter().any(|b| s(b, "type") == "tool_result") { return None }
    let mut t = some(m, "content").unwrap_or_else(|| blocks.iter().map(|b| match s(b, "type") { "text" => s(b, "text"), "image" => "[image]", "document" => "[file]", _ => "" }).collect::<Vec<_>>().join("\n"));
    let command = re!(r"(?s)<command-name>(.*?)</command-name>").captures(&t).map(|c| c[1].to_string());
    let is = command.is_some();
    if let Some(c) = command { t = format!("{c} {}", re!(r"(?s)<command-args>(.*?)</command-args>").captures(&t).map(|a| a[1].to_string()).unwrap_or_default()); }
    let t = re!(r"(?s)<bash-input>(.*?)</bash-input>").replace_all(&untagged(&t), "! $1").trim().to_string();
    (!t.is_empty() && !t.starts_with("[Request interrupted")).then_some((t, is))
}

/// Newest first. Reads only the start and end of each file, since long chats can be many megabytes.
pub fn recent(hide: &HashSet<String>) -> Vec<Value> {
    let mut all = files();
    all.sort_by(|a, b| b.when.total_cmp(&a.when));
    let mut out = vec![];
    for f in all.into_iter().filter(|f| !hide.contains(&f.id)) {
        if out.len() == 200 { break }
        let Ok(mut fd) = std::fs::File::open(&f.file) else { continue };
        let mut part = |at: u64, n: u64| -> Vec<Value> {
            let mut b = vec![];
            if fd.seek(SeekFrom::Start(at)).is_ok() { let _ = (&mut fd).take(n).read_to_end(&mut b); }
            String::from_utf8_lossy(&b).split('\n').filter_map(parse).collect()
        };
        let (head, tail) = (part(0, 600_000), part(f.size.saturating_sub(100_000), 100_000));
        let Some((first, _)) = head.iter().filter_map(typed).find(|t| !t.1) else { continue };
        let named = |k: &str| tail.iter().rev().chain(head.iter().rev()).map(|e| s(e, k)).find(|x| !x.is_empty()).map(str::to_string);
        let title = named("customTitle").or_else(|| named("aiTitle")).unwrap_or(first);
        out.push(json!({ "id": f.id, "when": f.when, "title": clip(&spaced(&title), 120), "folder": head.iter().map(|e| s(e, "cwd")).find(|c| !c.is_empty()).unwrap_or("") }));
    }
    out
}

pub fn alias(m: &str) -> Option<&'static str> { ["opus", "sonnet", "haiku", "fable"].into_iter().find(|a| m.contains(a)) }

pub struct Chat { pub turns: Vec<Turn>, pub lines: Vec<String>, pub folder: Option<String> }
pub struct Helper { pub task: String, pub lines: Vec<String>, pub tool: Option<String>, pub kind: String, pub title: String }

pub fn lines_of(file: &Path) -> std::io::Result<Vec<String>> {
    Ok(String::from_utf8_lossy(&std::fs::read(file)?).split('\n').filter(|l| !l.trim().is_empty()).map(str::to_string).collect())
}
pub fn read(id: &str) -> Option<Chat> {
    let f = files().into_iter().find(|f| f.id == id)?;
    lines_of(&f.file).ok().map(parsed)
}
/// The chat as turns. `cut` is how many lines of the file lead up to the end of that turn.
pub fn parsed(lines: Vec<String>) -> Chat {
    let events: Vec<Value> = lines.iter().map(|l| parse(l).unwrap_or(Value::Null)).collect();
    let folder = events.iter().map(|e| s(e, "cwd")).find(|c| !c.is_empty()).map(str::to_string);
    let at: HashMap<&str, usize> = events.iter().enumerate().filter(|(_, e)| yes(e, "uuid")).map(|(i, e)| (s(e, "uuid"), i)).collect();
    // Follow the current line of the chat back from its end, which leaves out anything that was rewound.
    let (mut chain, mut seen) = (vec![], HashSet::new());
    let mut i = events.iter().rposition(|e| !yes(e, "isSidechain") && yes(e, "uuid") && matches!(s(e, "type"), "assistant" | "user"));
    while let Some(x) = i.filter(|x| seen.insert(*x)) {
        chain.push(x);
        let e = &events[x];
        i = e["parentUuid"].as_str().or_else(|| e["logicalParentUuid"].as_str()).and_then(|p| at.get(p).copied());
    }
    chain.reverse();

    struct Open { turn: Turn, command: bool, parts: Vec<String>, calls: Calls }
    let mut turns: Vec<Open> = vec![];
    let mut steps: HashMap<String, (usize, usize)> = HashMap::new();
    // Teleport can start at a compaction boundary with no earlier user prompt.
    let has_prompt = chain.iter().any(|&i| typed(&events[i]).is_some());
    for i in chain {
        let e = &events[i];
        let prompt = typed(e).or_else(|| {
            if has_prompt || !turns.is_empty() || s(e, "type") != "user" || !yes(e, "isCompactSummary") { return None }
            let content = &e["message"]["content"];
            let summary = content.as_str().map(str::to_owned).unwrap_or_else(|| {
                content.as_array().into_iter().flatten().filter(|b| s(b, "type") == "text")
                    .map(|b| s(b, "text")).collect::<Vec<_>>().join("\n")
            });
            let summary = summary.trim();
            (!summary.is_empty()).then(|| (format!("Claude Code summary of earlier messages\n\n{summary}"), false))
        });
        if let Some((text, command)) = prompt {
            let when = chrono::DateTime::parse_from_rfc3339(s(e, "timestamp")).map(|d| d.timestamp_millis()).unwrap_or(0);
            turns.push(Open { turn: Turn { id: uuid(), prompt: text, cut: Some(i + 1), at: Some(when), ..Default::default() }, command, parts: vec![], calls: Calls::new() });
        }
        let which = turns.len().wrapping_sub(1);
        if turns.is_empty() { continue }
        turns[which].turn.cut = turns[which].turn.cut.max(Some(i + 1));
        let m = &e["message"];
        if s(e, "type") == "user" {
            for b in list(m, "content").iter().filter(|b| s(b, "type") == "tool_result") {
                if let Some((t, k)) = steps.get(s(b, "tool_use_id")) { outcome(&mut turns[*t].turn.tools[*k], b); }
            }
        }
        if s(e, "type") != "assistant" || !m["content"].is_array() { continue }
        let o = &mut turns[which];
        for b in list(m, "content") {
            if s(b, "type") == "text" && !s(b, "text").trim().is_empty() { o.parts.push(s(b, "text").trim().into()); }
            if s(b, "type") == "tool_use" { steps.insert(s(b, "id").into(), (which, o.turn.tools.len())); o.turn.tools.push(step(b, folder.as_deref().unwrap_or("undefined"))); }
        }
        if let Some(a) = alias(s(m, "model")) { o.turn.model = a.into(); }
        let u = &m["usage"];
        let size = n(u, "input_tokens") + n(u, "cache_read_input_tokens") + n(u, "cache_creation_input_tokens") + n(u, "output_tokens");
        if size > 0 { o.turn.tokens = Some(size); call(&mut o.calls, some(m, "id").as_deref().unwrap_or(s(e, "uuid")), u); }
    }
    let mut model = turns.iter().map(|o| &o.turn.model).find(|m| !m.is_empty()).cloned().unwrap_or_else(|| "sonnet".into());
    let turns = turns.into_iter().filter(|o| !o.parts.is_empty() || !o.turn.tools.is_empty() || !o.command).map(|mut o| {
        if o.turn.model.is_empty() { o.turn.model = model.clone(); } else { model = o.turn.model.clone(); }
        o.turn.spent = Some(spent(&o.calls, None));
        o.turn.status = if o.parts.is_empty() { "stopped" } else { "done" }.into();
        o.turn.reply = o.parts.join("\n\n");
        o.turn
    }).collect();
    Chat { turns, lines, folder }
}

/// Agents that a chat started. Each has its own transcript beside the chat. The lines are changed just enough
/// (no longer marked as belonging to another chat) for Claude Code to carry on from them as a chat of their own.
pub fn agents(id: &str, only: Option<&str>) -> Vec<Helper> {
    let mut out = vec![];
    for d in std::fs::read_dir(root()).into_iter().flatten().flatten() {
        let dir = d.path().join(id).join("subagents");
        for f in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let name = f.file_name().to_string_lossy().into_owned();
            let Some(task) = name.strip_prefix("agent-").and_then(|n| n.strip_suffix(".jsonl")).filter(|t| good_id(t) && only.is_none_or(|o| o == *t)) else { continue };
            let (Ok(lines), Ok(meta)) = (lines_of(&f.path()), std::fs::read_to_string(dir.join(format!("agent-{task}.meta.json")))) else { continue };
            let lines = lines.iter().filter_map(|l| parse(l)).map(|mut e| {
                let o = e.as_object_mut().unwrap();
                o.shift_remove("agentId");
                o.insert("isSidechain".into(), false.into());
                e.to_string()
            }).collect();
            let meta = parse(&meta).unwrap_or(Value::Null);
            out.push(Helper { task: task.into(), lines, tool: some(&meta, "toolUseId"), kind: s(&meta, "agentType").into(), title: s(&meta, "description").into() });
        }
    }
    out
}

/// Chats kept for one folder. Claude Code names the place after the folder, with every other character as "-".
pub fn kept(folder: &Path) -> Vec<String> {
    let Some(at) = crate::trees::real(folder) else { return vec![] };
    let dir = root().join(re!(r"[^a-zA-Z0-9]").replace_all(&show(&at), "-").as_ref());
    std::fs::read_dir(dir).into_iter().flatten().flatten().filter_map(|f| f.file_name().to_string_lossy().strip_suffix(".jsonl").map(str::to_string)).collect()
}
