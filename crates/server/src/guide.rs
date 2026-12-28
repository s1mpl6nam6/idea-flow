//! The guide: a Claude that sees every chat on every map. It can look through them, take the person to one, put chats in
//! boxes, color their cards, read their post-its, and read (never change) the projects the chats work in. Its tools live here and reach
//! Claude Code as an MCP server (the way to give Claude tools) on this server's own port, behind a secret address.
//! What it is told is in guide.md, and its tools are described in guide-tools.json.
use crate::claude;
use crate::model::{File, Frame, Map, Node, Note, Turn};
use crate::notes;
use crate::proc::{self, Out, Proc};
use crate::project;
use crate::state::*;
use crate::trees;
use crate::util::*;
use indexmap::IndexMap;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use unicode_normalization::UnicodeNormalization;

/// Characters: one go at reading chats, and at an outline.
const PAGE: usize = 30000;
const LINES: usize = 40000;

#[derive(Clone, Serialize, Deserialize)]
struct Was<T> { was: T, now: Option<T> }
/// How the boxes and card colors of a map were before the guide changed them, and how it left them.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Undo { turns: IndexMap<String, Was<Option<String>>>, boxes: IndexMap<String, Was<Frame>>, #[serde(default)] colors: IndexMap<String, Was<Option<String>>> }

#[derive(Clone, Default, Serialize, Deserialize)]
struct Said { name: String, #[serde(default)] about: String }
#[derive(Clone, Default, Serialize, Deserialize)]
struct Talk {
    id: String,
    #[serde(default)] prompt: String,
    #[serde(default)] reply: String,
    #[serde(default)] status: String,
    #[serde(default)] error: Option<String>,
    #[serde(default)] tools: Vec<Said>,
    #[serde(default)] at: i64,
    #[serde(default)] model: String,
    #[serde(default)] session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] undo: Option<IndexMap<String, Undo>>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")] undone: bool,
}
impl Talk {
    /// What the page gets.
    fn seen(&self) -> Value {
        let mut v = json!(self);
        v["undo"] = self.undo.is_some().into();
        v.as_object_mut().unwrap().shift_remove("session");
        v
    }
}

struct Working { id: u64, proc: Option<Proc>, turn: String, page: String, map: String, chat: String, stopped: bool, base: Option<String>, session: Option<String>, result: Option<Value>, problem: String }

#[derive(Default)]
pub struct Guide { dir: PathBuf, key: String, turns: Vec<Talk>, job: Option<Working> }
impl Guide {
    pub fn open(dir: &Path) -> Self {
        let _ = std::fs::create_dir_all(dir);
        let mut turns: Vec<Talk> = std::fs::read(dir.join("guide.json")).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| serde_json::from_value(v["turns"].clone()).ok()).unwrap_or_default();
        for t in &mut turns { if t.status == "running" { t.status = "stopped".into(); } }
        Guide { dir: dir.into(), key: uuid(), turns, job: None }
    }
    pub fn busy(&self) -> bool { self.job.is_some() }
    pub fn state(&self) -> Value { self.turns.iter().map(Talk::seen).collect() }
    pub fn stop(&mut self) { if let Some(j) = &mut self.job { j.stopped = true; if let Some(p) = &j.proc { p.kill(); } } }
    fn save(&self) { if let Err(e) = write_whole(&self.dir.join("guide.json"), &serde_json::to_vec(&json!({ "turns": self.turns })).unwrap_or_default()) { eprintln!("Could not save the guide's talk: {e}"); } }
    fn turn(&mut self, id: &str) -> Option<&mut Talk> { self.turns.iter_mut().find(|t| t.id == id) }
}
fn tell(app: &App, st: &mut State, id: &str) {
    if let Some(turn) = st.guide.turn(id).map(|t| t.seen()) { app.tell_all(st, &json!({ "type": "guideTurn", "turn": turn })); }
}
pub fn clear(app: &App, st: &mut State) {
    st.guide.stop();
    st.guide.turns.clear();
    st.guide.save();
    app.tell_all(st, &json!({ "type": "guide", "turns": [] }));
}

/* finding chats */

fn short(id: &str) -> String { clip(id, 11) }
fn all(st: &State) -> Vec<&Map> { let mut v: Vec<&Map> = st.maps.values().collect(); v.sort_by_key(|m| std::cmp::Reverse(m.updated)); v }
#[derive(Clone, Copy)]
struct Hit<'a> { m: &'a Map, frame: Option<&'a Frame>, note: Option<&'a Note>, node: Option<&'a Node>, turn: Option<&'a Turn> }
fn find<'a>(st: &'a State, id: &str) -> Option<Hit<'a>> {
    let id = id.strip_prefix('#').unwrap_or(id);
    let id = id.strip_prefix("go-").unwrap_or(id).trim();
    if id.is_empty() { return None }
    let hits = |same: &dyn Fn(&str) -> bool| {
        let mut out = vec![];
        for m in all(st) {
            let on = Hit { m, frame: None, note: None, node: None, turn: None };
            if same(&m.id) { out.push(on); }
            out.extend(m.boxes.iter().filter(|b| same(&b.id)).map(|b| Hit { frame: Some(b), ..on }));
            out.extend(m.notes.iter().filter(|x| same(&x.id)).map(|x| Hit { note: Some(x), ..on }));
            for n in &m.nodes {
                if same(&n.id) { out.push(Hit { node: Some(n), ..on }); }
                out.extend(n.turns.iter().filter(|t| same(&t.id)).map(|t| Hit { node: Some(n), turn: Some(t), ..on }));
            }
        }
        out
    };
    if let Some(h) = hits(&|x| x == id).first() { return Some(*h) }
    let near = if id.len() >= 8 { hits(&|x| x.starts_with(id)) } else { vec![] };
    if near.len() == 1 { Some(near[0]) } else { None }
}
fn gone(what: &str, id: &str) -> String { format!("There is no {what} with ID {id}. It may be gone. Look at the outline again.") }
fn must<'a>(st: &'a State, id: &str) -> Result<Hit<'a>, String> { find(st, id).ok_or_else(|| gone("such thing", id)) }
fn must_node<'a>(st: &'a State, id: &str) -> Result<(&'a Map, &'a Node, Option<&'a Turn>), String> { find(st, id).and_then(|h| Some((h.m, h.node?, h.turn))).ok_or_else(|| gone("chat", id)) }
/// What the person called a prompt, in front of its text.
fn name_of(t: &Turn) -> String { t.name.as_ref().map(|n| format!("(named \"{n}\") ")).unwrap_or_default() }
fn title_of(n: &Node) -> String { flat(n.title(), 90) }
fn box_of<'a>(m: &'a Map, n: &Node) -> Option<&'a Frame> { m.frame(n.turns.first()?.frame.as_deref()).filter(|b| !b.turns_only) }
fn box_name(b: &Frame) -> String { format!("\"{}\"", if b.title.is_empty() { "Unnamed" } else { &b.title }) }
/// Maps used to save names for these.
fn hex(c: &str) -> &str { match c { "yellow" => "#f2cf5b", "orange" => "#ff9f5a", "green" => "#6fd39a", "blue" => "#6db8ff", "pink" => "#ff8fc7", c => c } }
/// The turns whose cards are archived. The page keeps its archive, and which cards were split or joined, in its settings
/// on this server. A turn in the middle of a chat only counts while it starts a card of its own.
fn archived<'a>(st: &State, m: &'a Map) -> HashSet<&'a str> {
    let kept = |k: &str| st.kept.get(&format!("{k}:{}", m.id)).and_then(Value::as_str).and_then(|s| serde_json::from_str::<Value>(s).ok()).unwrap_or_default();
    let away: HashSet<String> = strings(&kept("archived")).into_iter().collect();
    if away.is_empty() { return HashSet::new() }
    let links: HashMap<String, bool> = serde_json::from_value(kept("cards")).map(|l: Vec<(String, bool)>| l.into_iter().collect()).unwrap_or_default();
    let tree = |t: &Turn| t.place.as_ref().and_then(|p| p.tree.clone()).unwrap_or_default();
    let mut out = HashSet::new();
    for n in &m.nodes {
        for (i, t) in n.turns.iter().enumerate() {
            let starts = if i == 0 { links.get(&t.id) != Some(&true) } else { links.get(&t.id) == Some(&false) || tree(t) != tree(&n.turns[i - 1]) };
            if starts && away.contains(&t.id) { out.insert(t.id.as_str()); }
        }
    }
    out
}
/// What the map shows about a chat besides its box: the color of its card, if it is archived, and what was combined into it.
fn looks(m: &Map, n: &Node, away: &HashSet<&str>) -> String {
    let mut out = String::new();
    let Some(first) = n.turns.first() else { return out };
    if let Some(c) = &first.color { out += &format!(", color {}", hex(c)); }
    if away.contains(first.id.as_str()) { out += ", archived"; }
    let with: Vec<String> = n.turns.iter().flat_map(|t| &t.with).map(|w| match m.node_of(&w.from) {
        Some(x) => format!("\"{}\" (chat {}) up to turn {}", title_of(x), short(&x.id), short(&w.from)),
        None => format!("\"{}\" (deleted since)", flat(&w.title, 90)),
    }).collect();
    if !with.is_empty() { out += &format!(", combined with {}", with.join(" and ")); }
    out
}
fn days(at: Option<i64>) -> String { day(at.unwrap_or(0)) }
fn part(text: &str, start: i64) -> String {
    let (from, size) = (start.max(0) as usize, text.chars().count());
    let said: String = text.chars().skip(from).take(PAGE).collect();
    let end = from + PAGE;
    if size > end { format!("{said}\n\n(Cut off. {} characters left: call again with start {end}.)", size - end) } else { said }
}

/* post-its */

fn note_by(m: &Map, x: &Note) -> String {
    let by = x.by.as_ref();
    if let Some(n) = by.and_then(|b| b.turn.as_ref()).and_then(|t| m.node_of(t)) {
        return format!("next to chat \"{}\" (chat {}){}", title_of(n), short(&n.id), box_of(m, n).map(|b| format!(" in box {}", box_name(b))).unwrap_or_default());
    }
    by.and_then(|b| m.frame(b.frame.as_deref())).map(|b| format!("next to box {} (box {})", box_name(b), short(&b.id))).unwrap_or("on its own".into())
}
fn note_head(m: &Map, x: &Note) -> String {
    let name = flat(&notes::name_of(x), 90);
    let what = if x.kind == "todo" { format!("To-do list \"{name}\", {} of {} still to do", notes::left(x), x.items.len()) } else { format!("Note \"{name}\"") };
    format!("{what} (note {}), {}, last written {}", short(&x.id), note_by(m, x), day(x.at))
}
fn note_full(m: &Map, x: &Note) -> String {
    let words = notes::words(x);
    format!("=== {}, on map \"{}\" ({})\n{}", note_head(m, x), flat(&m.title, 60), short(&m.id), if words.trim().is_empty() { "(empty)" } else { words.trim() })
}
/// The map that is named, or all of them.
fn maps_in<'a>(st: &'a State, a: &Value) -> Result<Vec<&'a Map>, String> { if yes(a, "map") { Ok(vec![must(st, s(a, "map"))?.m]) } else { Ok(all(st)) } }
fn show_notes(st: &State, a: &Value) -> Result<String, String> {
    let kind = s(a, "kind");
    let found: Vec<String> = maps_in(st, a)?.into_iter().flat_map(|m| m.notes.iter().filter(|x| kind.is_empty() || x.kind == kind).map(move |x| note_full(m, x))).collect();
    Ok(if found.is_empty() { "There are none.".into() } else { part(&format!("{} found.\n\n{}", found.len(), found.join("\n\n")), a["start"].as_i64().unwrap_or(0)) })
}

/* shared context: what the person wants chats to know. The guide can read it, and never changes it. */

const NO_CONTEXT: (&str, &[File]) = ("", &[]);
fn has_context(b: &Frame) -> bool { !b.context.trim().is_empty() || !b.files.is_empty() }
fn map_has_context(m: &Map) -> bool { !m.context.trim().is_empty() || !m.context_files.is_empty() }
/// Every context there is, or what applies on one map: who gets it, the text and the files.
fn contexts_in<'a>(st: &'a State, a: &Value) -> Result<Vec<(String, &'a str, &'a [File])>, String> {
    let mut out = vec![("every chat, on all maps".to_string(), st.every.text.as_str(), st.every.files.as_slice())];
    for m in maps_in(st, a)? {
        let map = format!("map \"{}\" (map {})", flat(&m.title, 60), short(&m.id));
        out.push((format!("the chats on {map}"), &m.context, &m.context_files));
        out.extend(m.boxes.iter().filter(|b| !b.turns_only).map(|b| (format!("the chats in box {} (box {}) on {map}", box_name(b), short(&b.id)), b.context.as_str(), b.files.as_slice())));
    }
    out.retain(|(_, text, files)| (text.trim(), *files) != NO_CONTEXT);
    Ok(out)
}
fn context_file<'a>(st: &'a State, id: &str) -> Option<&'a File> {
    let all = contexts_in(st, &json!({})).ok()?;
    all.into_iter().flat_map(|(_, _, files)| files).find(|f| f.id == id || (id.len() >= 8 && f.id.starts_with(id)))
}
fn contexts(app: &App, a: &Value) -> Result<String, String> {
    let start = a["start"].as_i64().unwrap_or(0);
    let id = s(a, "file");
    if !id.is_empty() {
        let f = context_file(&app.state.lock(), id).cloned().ok_or_else(|| gone("context file", id))?;
        let found = app.files.find("shared", &f.id).ok_or_else(|| format!("{} is not on this computer any more.", f.name))?;
        let text = if found.info.size > 5_000_000 { None } else { std::fs::read(&found.path).ok().and_then(|b| String::from_utf8(b).ok()).filter(|t| !t.contains('\0')) };
        return text.map(|t| part(&t, start)).ok_or_else(|| format!("{} is not a text file, or is too large.", f.name));
    }
    let st = app.state.lock();
    let all: Vec<String> = contexts_in(&st, a)?.into_iter().map(|(who, text, files)| {
        let files: Vec<String> = files.iter().map(|f| format!("- {} (file {}), {} bytes", f.name, short(&f.id), f.size)).collect();
        format!("=== For {who}\n{}{}", if text.trim().is_empty() { "(no text)" } else { text.trim() }, if files.is_empty() { String::new() } else { format!("\nFiles:\n{}", files.join("\n")) })
    }).collect();
    Ok(if all.is_empty() { "There is no shared context.".into() } else { part(&all.join("\n\n"), start) })
}
/// A box goes away with its last chat, and its context with it. Says no to that until the person has agreed.
fn keep_context(a: &Value, lost: &[String]) -> Result<(), String> {
    if lost.is_empty() || yes(a, "delete_context") { return Ok(()) }
    Err(format!("Nothing was changed. This would remove box {} and delete its shared context. Tell the person and ask. Only if they agree, call again with delete_context.", lost.join(" and box ")))
}
/// The boxes with context that would be empty without these turns.
fn emptied(m: &Map, turns: &[String], to: Option<&str>) -> Vec<String> {
    m.boxes.iter().filter(|b| has_context(b) && Some(b.id.as_str()) != to && m.turns().filter(|t| t.frame.as_ref() == Some(&b.id)).all(|t| turns.contains(&t.id))).map(box_name).collect()
}

fn open_map(st: &State) -> Option<&Map> { st.maps.get(&st.guide.job.as_ref()?.map) }
fn outline(st: &State, a: &Value) -> Result<String, String> {
    let (maps, open, brief) = (all(st), open_map(st), yes(a, "brief"));
    let one = yes(a, "map");
    let Some(m) = (if one { Some(must(st, s(a, "map"))?.m) } else { open.or(maps.first().copied()) }) else { return Ok("There are no chats yet.".into()) };
    let mut out = vec![];
    if !one {
        if !st.every.text.trim().is_empty() || !st.every.files.is_empty() { out.push("There is shared context for every chat.".into()); }
        out.push("All maps, latest first:".to_string());
        out.extend(maps.iter().map(|x| format!("- \"{}\" (map {}), {} chats, {}{}{}", flat(&x.title, 80), short(&x.id), x.nodes.len(), day(x.updated), if map_has_context(x) { ", has context" } else { "" }, if open.is_some_and(|o| o.id == x.id) { ", open now" } else { "" })));
        out.push(String::new());
    }
    out.push(format!("Tree of \"{}\" (map {}){}:", flat(&m.title, 80), short(&m.id), if map_has_context(m) { ", has context" } else { "" }));
    for b in &m.boxes { out.push(format!("Box {} (box {}), {} chats{}", box_name(b), short(&b.id), m.nodes.iter().filter(|n| box_of(m, n).is_some_and(|x| x.id == b.id)).count(), if has_context(b) { ", has context" } else { "" })); }
    for x in &m.notes { out.push(note_head(m, x)); }
    let away = archived(st, m);
    fn add(m: &Map, n: &Node, depth: usize, brief: bool, away: &HashSet<&str>, out: &mut Vec<String>) {
        let pad = "  ".repeat(depth);
        out.push(format!("{pad}- \"{}\" (chat {}), {} turns, {}{}{}{}{}", title_of(n), short(&n.id), n.turns.len(), days(n.turns.last().and_then(|t| t.at)), if n.sub.is_some() { ", an agent Claude started" } else { "" },
            box_of(m, n).map(|b| format!(", in box {}", box_name(b))).unwrap_or_default(), n.from.as_ref().map(|f| format!(", follows turn {}", short(f))).unwrap_or_default(), looks(m, n, away)));
        if !brief { for (i, t) in n.turns.iter().enumerate() { out.push(format!("{pad}    turn {}: {}{}", short(&t.id), name_of(t), flat(&t.prompt, 110)) + &m.frame(t.frame.as_deref()).filter(|b| b.turns_only).map(|b| format!(" in prompt box {}", box_name(b))).unwrap_or_default()
            + &t.color.as_ref().filter(|_| t.color != n.turns[0].color).map(|c| format!(", color {}", hex(c))).unwrap_or_default() + if i > 0 && away.contains(t.id.as_str()) { ", archived as a card from here on" } else { "" }); } }
        for k in m.nodes.iter().filter(|k| k.parent.as_ref() == Some(&n.id)) { add(m, k, depth + 1, brief, away, out); }
    }
    for n in m.nodes.iter().filter(|n| n.parent.is_none()) { add(m, n, 0, brief, &away, &mut out); }
    let text = out.join("\n");
    if text.chars().count() <= LINES { return Ok(text) }
    Ok(format!("{}\n\nCut off here: the map is too large to show whole.{}", clip(&text, LINES), if brief { " Use search for the rest." } else { " Ask again with brief." }))
}

/// Without case and accents, but with every character in its old place, so a hit can be shown as it was written.
fn plain(s: &str) -> String {
    s.nfc().map(|c| {
        if c.is_ascii() { return c.to_ascii_lowercase() }
        let p: String = std::iter::once(c).nfd().filter(|c| !unicode_normalization::char::is_combining_mark(*c)).flat_map(char::to_lowercase).collect();
        let mut p = p.chars();
        match (p.next(), p.next()) { (Some(x), None) => x, _ => c }
    }).collect()
}
/// Matches the start of words, in scripts that have them.
struct Word { re: Regex, start: bool }
impl Word {
    fn new(w: &str) -> Option<Self> {
        let pattern = re!(r"\s+").replace_all(&regex::escape(w), r"\s+").into_owned();
        Some(Word { re: Regex::new(&pattern).ok()?, start: re!(r"^[\p{Latin}\p{N}]").is_match(w) })
    }
    /// Where it is in a text, in characters: the first place, and how many there are.
    fn at(&self, s: &str) -> Option<(usize, usize)> {
        let (mut from, mut first, mut count) = (0, None, 0);
        while let Some(m) = self.re.find_at(s, from) {
            if self.start && s[..m.start()].chars().next_back().is_some_and(char::is_alphanumeric) {
                from = m.start() + s[m.start()..].chars().next().map_or(1, char::len_utf8);
                continue;
            }
            count += 1;
            first.get_or_insert(m.start());
            from = m.end().max(m.start() + 1);
        }
        first.map(|f| (s[..f].chars().count(), count))
    }
}
fn piece(s: &str, at: usize, before: usize, after: usize, n: usize) -> String {
    let from = at.saturating_sub(before);
    flat(&s.chars().skip(from).take(at + after - from).collect::<String>(), n)
}
fn search(st: &State, a: &Value) -> Result<String, String> {
    let mut seen = HashSet::new();
    let words: Vec<String> = strings(&a["words"]).iter().map(|w| plain(w).trim().to_string()).filter(|w| !w.is_empty() && seen.insert(w.clone())).take(40).collect();
    if words.is_empty() { return Err("Give at least one word.".into()) }
    let res: Vec<Word> = words.iter().filter_map(|w| Word::new(w)).collect();
    struct Mine { word: usize, part: &'static str, at: usize, text: String }
    struct In<'a> { t: &'a Turn, mine: Vec<Mine>, score: usize }
    struct Found<'a> { m: &'a Map, n: &'a Node, has: Vec<usize>, hits: Vec<In<'a>>, score: usize }
    let maps = maps_in(st, a)?;
    let mut found: Vec<Found> = vec![];
    for m in &maps {
        for n in &m.nodes {
            let (mut has, mut hits) = (vec![], vec![]);
            for t in &n.turns {
                let (mut mine, mut count) = (vec![], 0);
                for (part, raw) in [("name", t.name.as_deref().unwrap_or("")), ("prompt", &t.prompt), ("reply", &t.reply)] {
                    let (text, low) = (raw.nfc().collect::<String>(), plain(raw));
                    for (i, w) in res.iter().enumerate() {
                        let Some((at, times)) = w.at(&low) else { continue };
                        if !has.contains(&i) { has.push(i); }
                        count += times.min(8);
                        mine.push(Mine { word: i, part, at, text: piece(&text, at, 90, 130, 220) });
                    }
                }
                let score = mine.iter().map(|x| x.word).collect::<HashSet<_>>().len() * 10 + count;
                if !mine.is_empty() { hits.push(In { t, mine, score }); }
            }
            if hits.is_empty() { continue }
            hits.sort_by_key(|h| std::cmp::Reverse(h.score));
            found.push(Found { m, n, score: has.len() * 20 + hits[0].score, has, hits });
        }
    }
    found.sort_by_key(|f| std::cmp::Reverse(f.score));
    let mut jotted: Vec<(usize, String)> = vec![];
    for m in &maps {
        for x in &m.notes {
            let raw: String = notes::words(x).nfc().collect();
            let low = plain(&raw);
            let at: Vec<usize> = res.iter().filter_map(|w| w.at(&low)).map(|h| h.0).collect();
            if let Some(first) = at.first() { jotted.push((at.len(), format!("{}, on map \"{}\" ({})\n    ...{}...", note_head(m, x), flat(&m.title, 50), short(&m.id), piece(&raw, *first, 90, 200, 280)))); }
        }
    }
    jotted.sort_by_key(|j| std::cmp::Reverse(j.0));
    let posted = if jotted.is_empty() { String::new() } else { format!("\n\n{} notes and to-do lists match.\n\n{}", jotted.len(), jotted.iter().take(30).map(|j| j.1.as_str()).collect::<Vec<_>>().join("\n")) };
    if found.is_empty() { return Ok(if posted.is_empty() { "Nothing matches. Try other words, or look at the outline.".into() } else { format!("No chat matches.{posted}") }) }
    let away: HashMap<&str, HashSet<&str>> = maps.iter().map(|m| (m.id.as_str(), archived(st, m))).collect();
    let lines: Vec<String> = found.iter().take(50).enumerate().map(|(rank, f)| {
        let mut out = format!("\"{}\" (chat {}) on map \"{}\" ({}){}{}. Has: {}. {} of {} turns match.", title_of(f.n), short(&f.n.id), flat(&f.m.title, 50), short(&f.m.id), box_of(f.m, f.n).map(|b| format!(", in box {}", box_name(b))).unwrap_or_default(), looks(f.m, f.n, &away[f.m.id.as_str()]),
            f.has.iter().map(|i| words[*i].as_str()).collect::<Vec<_>>().join(", "), f.hits.len(), f.n.turns.len());
        for h in f.hits.iter().take(if rank < 15 { 3 } else { 1 }) {
            out += &format!("\n  turn {}, {}, {}\"{}\"", short(&h.t.id), days(h.t.at), name_of(h.t), flat(&h.t.prompt, 70));
            let apart = h.mine.iter().enumerate().filter(|(i, x)| !h.mine[..*i].iter().any(|y| y.part == x.part && y.at.abs_diff(x.at) < 100));
            for (_, x) in apart.take(2) { out += &format!("\n    in the {}: ...{}...", x.part, x.text); }
        }
        out
    }).collect();
    let rest: Vec<String> = found.iter().skip(50).map(|f| format!("\"{}\" (chat {})", flat(&title_of(f.n), 50), short(&f.n.id))).collect();
    Ok(format!("{} chats match.\n\n{}{}{posted}", found.len(), lines.join("\n\n"), if rest.is_empty() { String::new() } else { format!("\n\nAlso, weaker: {}", rest.join("; ")) }))
}

fn read(st: &State, a: &Value) -> Result<String, String> {
    let mut out = vec![];
    for id in strings(&a["ids"]) {
        if let Some(Hit { m, note: Some(x), .. }) = find(st, &id) { out.push(note_full(m, x)); continue }
        let (m, n, turn) = must_node(st, &id)?;
        let turns: Vec<&Turn> = turn.map(|t| vec![t]).unwrap_or_else(|| n.turns.iter().collect());
        let said: Vec<String> = turns.iter().map(|t| format!("--- turn {}, {}{}\n[{}] {}{}{}\n[Claude] {}", short(&t.id), days(t.at), t.name.as_ref().map(|n| format!(", named \"{n}\"")).unwrap_or_default(), if t.by.as_deref() == Some("claude") { "Claude, to this agent" } else { "The person" },
            t.quote.as_ref().filter(|q| !q.is_empty()).map(|q| format!("(about: \"{q}\") ")).unwrap_or_default(), t.prompt, if t.files.is_empty() { String::new() } else { format!("\n(attached: {})", t.files.iter().map(|f| f.name.as_str()).collect::<Vec<_>>().join(", ")) },
            if t.reply.is_empty() { format!("(no reply, {})", t.status) } else { t.reply.clone() })).collect();
        out.push(format!("=== Chat \"{}\" (chat {}) on map \"{}\"{}\n{}", title_of(n), short(&n.id), flat(&m.title, 60), looks(m, n, &archived(st, m)), said.join("\n")));
    }
    Ok(part(&out.join("\n\n"), a["start"].as_i64().unwrap_or(0)))
}

/* the projects the chats work in. Git runs without the lock, so these first collect what they need from the maps. */

fn now_at(st: &State) -> Option<(&Map, Option<&Node>)> {
    let m = open_map(st).or(all(st).first().copied())?;
    Some((m, st.guide.job.as_ref().and_then(|j| m.node(&j.chat))))
}
/// The folder meant by a branch or a path. Only folders that maps and their chats work in, and worktrees of the same projects.
fn place_for(app: &App, name: &str) -> Result<PathBuf, String> {
    let (here, folders) = {
        let st = app.state.lock();
        let (m, node) = now_at(&st).ok_or("There are no chats yet.")?;
        let at = node.and_then(|n| n.turns.last()).and_then(|t| t.place.as_ref()).map(|p| PathBuf::from(&p.folder)).filter(|f| f.exists());
        let folders: Vec<PathBuf> = std::iter::once(m).chain(all(&st).into_iter().filter(|x| x.id != m.id)).map(|m| app.folder_of(m)).collect();
        (at.unwrap_or_else(|| app.folder_of(m)), folders)
    };
    if name.is_empty() { return Ok(trees::at(here).root) }
    let (want, mut seen) = (resolve(&app.config.data, name), HashSet::new());
    for folder in folders {
        let w = trees::at(&folder);
        if !seen.insert(w.repo.clone().unwrap_or(w.root.clone())) { continue }
        let list: Vec<(PathBuf, Option<String>)> = if w.repo.is_some() { trees::list(&folder).map_err(|e| e.text)?.into_iter().map(|c| (c.root, c.branch)).collect() } else { vec![(w.root, None)] };
        let hit = list.iter().find(|p| p.1.as_deref() == Some(name)).or_else(|| list.iter().find(|p| p.0 == want || p.0.file_name().is_some_and(|f| f == name) || trees::at(&want).root == p.0));
        if let Some(h) = hit { return Ok(h.0.clone()) }
    }
    Err(format!("No chat works in a project with a worktree or folder called {name}. Look at the list of worktrees."))
}
fn worktrees(app: &App, a: &Value) -> Result<String, String> {
    let (folders, chats) = {
        let st = app.state.lock();
        let maps = match s(a, "map") { "all" => all(&st), "" => now_at(&st).map(|x| vec![x.0]).unwrap_or_default(), id => vec![must(&st, id)?.m] };
        let mut chats: HashMap<String, Vec<String>> = HashMap::new();
        for n in all(&st).iter().flat_map(|m| &m.nodes) {
            let trees: HashSet<&String> = n.turns.iter().filter_map(|t| t.place.as_ref()?.tree.as_ref()).collect();
            for r in trees { chats.entry(r.clone()).or_default().push(format!("\"{}\" (chat {}){}", flat(&title_of(n), 60), short(&n.id), if n.turns.last().is_some_and(Turn::running) { ", working now" } else { "" })); }
        }
        (maps.iter().map(|m| app.folder_of(m)).collect::<Vec<_>>(), chats)
    };
    if folders.is_empty() { return Ok("There are no chats yet.".into()) }
    let (mut seen, mut out) = (HashSet::new(), vec![]);
    for folder in folders {
        let w = trees::at(&folder);
        if !seen.insert(w.repo.clone().unwrap_or(w.root.clone())) { continue }
        if w.repo.is_none() { out.push(format!("{} is not a git project, so it has no worktrees.", folder.display())); continue }
        let list = project::worktrees(&folder).map_err(|e| e.text)?;
        let first = list.first();
        out.push(format!("Project {}, main branch {}:", first.map(|f| &f.root).unwrap_or(&w.root).display(), first.and_then(|f| f.base.as_deref()).unwrap_or("unknown")));
        for t in &list {
            let base = t.base.as_deref().unwrap_or("the main branch");
            let merged = match (&t.error, t.merged) {
                (Some(e), _) => format!("could not be compared: {e}"),
                (_, Some(false)) => format!("NOT MERGED: {} commits that {base} does not have{}. {}", t.ahead, if t.behind > 0 { format!(", and {base} has {} newer ones", t.behind) } else { String::new() }, match &t.conflicts {
                    Some(c) if !c.is_empty() => format!("Merging would conflict in {}", c.iter().take(12).map(String::as_str).collect::<Vec<_>>().join(", ")),
                    _ if t.clash => "Merging would conflict".into(),
                    _ => "Merging would not conflict".into(),
                }),
                (_, Some(true)) if t.ahead > 0 => format!("its commits are in {base} already, squashed or picked"),
                (_, Some(true)) => format!("no commits that {base} does not have"),
                _ => String::new(),
            };
            let open = [merged, if t.changes > 0 { format!("NOT COMMITTED: {} changed files", t.changes) } else { "nothing uncommitted".into() }].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(". ");
            let who = match chats.get(&show(&t.root)) { Some(w) => format!("\n    Chats that worked here: {}", w.iter().take(12).map(String::as_str).collect::<Vec<_>>().join("; ")), None if t.main => String::new(), None => "\n    No chat here worked in it.".into() };
            out.push(format!("- {}{} in {}\n    {open}.\n    Last commit: {}{who}", t.branch.as_ref().map(|b| format!("branch {b}")).unwrap_or("no branch".into()), if t.main { " (the main folder)" } else { "" }, t.root.display(), flat(&t.last, 120)));
        }
    }
    Ok(out.join("\n") + "\n\nBranches named origin/... are as they were at the last git fetch.")
}
fn find_files(app: &App, a: &Value) -> Result<String, String> {
    let root = place_for(app, s(a, "worktree"))?;
    let f = project::find_files(&root, a["name"].as_str(), &strings(&a["words"]))?;
    let head = format!("In {}, {} files in all.\n", root.display(), f.total);
    let or = |s: String, none: &str| if s.is_empty() { none.to_string() } else { s };
    if let Some(hits) = f.hits {
        let all: Vec<String> = hits.iter().map(|h| format!("{}\n{}{}", h.file, h.lines.iter().take(6).map(|l| format!("    {l}")).collect::<Vec<_>>().join("\n"), if h.lines.len() > 6 { format!("\n    and {} more lines", h.lines.len() - 6) } else { String::new() })).collect();
        return Ok(format!("{head}{}{}", or(clip(&all.join("\n"), PAGE), "No file has any of that."), if hits.len() >= 100 { "\n\nStopped at 100 files. Ask for something narrower." } else { "" }));
    }
    let more = if f.list.len() > 400 { format!("\n\nand {} more. Give part of a name.", f.list.len() - 400) } else { String::new() };
    Ok(format!("{head}{}{more}", or(f.list.iter().take(400).map(String::as_str).collect::<Vec<_>>().join("\n"), "No file has that in its name.")))
}

/* doing things */

pub fn go(app: &App, st: &State, page: &str, id: &str, quote: &str) -> Result<String, String> {
    let x = must(st, id)?;
    let mut to = json!({ "type": "guideGo", "map": x.m.id, "quote": clip(quote, 2000) });
    if let Some(b) = x.frame { to["box"] = b.id.clone().into(); }
    if let Some(n) = x.note { to["note"] = n.id.clone().into(); }
    if let Some(t) = x.turn.or(x.node.and_then(|n| n.turns.first())) { to["turn"] = t.id.clone().into(); }
    let bare = |s: &str| re!(r"[\s*_`]+").replace_all(s, "").into_owned();
    let missed = !quote.is_empty() && x.turn.is_some_and(|t| ![&t.prompt, &t.reply].iter().any(|s| bare(s).contains(&bare(quote))));
    if !app.tell_page(st, page, &to) { return Err("The page is not open any more.".into()) }
    Ok(format!("Done, the person is there now.{}", if missed { " The quote is not in that turn word for word, so nothing is marked." } else { "" }))
}
/// Tells the pages which turns have another color now.
fn tell_colors(app: &Shared, st: &mut State, map: &str, turns: Vec<(String, Option<String>)>) {
    let mut by: IndexMap<Option<String>, Vec<String>> = IndexMap::new();
    for (t, c) in turns { by.entry(c).or_default().push(t); }
    for (color, turns) in by { app.tell(st, map, json!({ "type": "color", "turns": turns, "color": color })); }
}
/// Runs a change to the boxes or card colors of a map and notes how things were, for Undo.
fn change(app: &Shared, st: &mut State, map: &str, act: impl FnOnce(&mut Map)) {
    let look = |m: &Map| (m.boxes.iter().map(|b| (b.id.clone(), b.clone())).collect::<IndexMap<_, _>>(), m.turns().map(|t| (t.id.clone(), t.frame.clone(), t.color.clone())).collect::<Vec<_>>());
    let Some(m) = st.maps.get_mut(map) else { return };
    let (boxes, inside) = look(m);
    act(m);
    let (then, left) = look(m);
    if then != boxes || left.iter().zip(&inside).any(|(a, b)| a.1 != b.1) { app.tell_boxes(st, map); }
    tell_colors(app, st, map, left.into_iter().zip(&inside).filter(|(a, b)| a.2 != b.2).map(|(a, _)| (a.0, a.2)).collect());
    app.save(st, map, false);
    let (now, after) = look(&st.maps[map]);
    let Some(id) = st.guide.job.as_ref().map(|j| j.turn.clone()) else { return };
    let Some(t) = st.guide.turn(&id) else { return };
    let u = t.undo.get_or_insert_default().entry(map.into()).or_default();
    for ((t, was, tint), (_, now, new)) in inside.into_iter().zip(after) {
        if new != tint { let was = u.colors.get(&t).map(|x| x.was.clone()).unwrap_or(tint); u.colors.insert(t.clone(), Was { was, now: Some(new) }); }
        if now != was { let was = u.turns.get(&t).map(|x| x.was.clone()).unwrap_or(was); u.turns.insert(t, Was { was, now: Some(now) }); }
    }
    for (id, was) in boxes {
        if now.get(&id) != Some(&was) { let was = u.boxes.get(&id).map(|x| x.was.clone()).unwrap_or(was); u.boxes.insert(id.clone(), Was { was, now: now.get(&id).cloned() }); }
    }
    st.guide.save();
    tell(app, st, &id);
}
pub fn undo(app: &Shared, st: &mut State, id: &str) -> bool {
    let Some(undo) = st.guide.turn(id).and_then(|t| { let u = t.undo.take(); t.undone |= u.is_some(); u }) else { return false };
    for (map, u) in undo {
        let Some(m) = st.maps.get_mut(&map) else { continue };
        // Only what is still as the guide left it. Later changes by the person stay.
        for x in turns_mut(Some(m)) { if let Some(w) = u.turns.get(&x.id) && w.now.clone().flatten() == x.frame { x.frame = w.was.clone(); } }
        let mut tinted = vec![];
        for x in turns_mut(Some(m)) { if let Some(w) = u.colors.get(&x.id) && w.now.clone().flatten() == x.color { x.color = w.was.clone(); tinted.push((x.id.clone(), x.color.clone())); } }
        for (id, w) in u.boxes {
            match m.boxes.iter().position(|b| b.id == id) { None => m.boxes.push(w.was), Some(i) => if w.now.as_ref() == Some(&m.boxes[i]) { m.boxes[i] = w.was; } }
        }
        app.tell_boxes(st, &map);
        tell_colors(app, st, &map, tinted);
        app.save(st, &map, false);
    }
    st.guide.save();
    tell(app, st, id);
    true
}
fn by_map(st: &State, a: &Value) -> Result<IndexMap<String, Vec<String>>, String> {
    let mut out: IndexMap<String, Vec<String>> = IndexMap::new();
    for id in strings(&a["chats"]) {
        let (m, n, _) = must_node(st, &id)?;
        let l = out.entry(m.id.clone()).or_default();
        for t in &n.turns { if !l.contains(&t.id) { l.push(t.id.clone()); } }
    }
    if out.is_empty() { Err("Name at least one chat.".into()) } else { Ok(out) }
}
fn color(a: &Value) -> Result<Option<String>, String> {
    let c = s(a, "color").to_lowercase();
    if c.is_empty() { return Ok(None) }
    if re!(r"^#[0-9a-f]{6}$").is_match(&c) { Ok(Some(c)) } else { Err("Give the color as # and six digits.".into()) }
}
fn put_in(m: &mut Map, turns: &[String], frame: Option<&str>) { for t in turns_mut(Some(m)).filter(|t| turns.contains(&t.id)) { t.frame = frame.map(str::to_string); } }
fn make_box(app: &Shared, st: &mut State, a: &Value, turns_only: bool) -> Result<String, String> {
    let name = flat(s(a, "name"), 200);
    if name.is_empty() { return Err("The box needs a name.".into()) }
    let (color, mut said) = (color(a)?, vec![]);
    let groups = if turns_only {
        let mut groups: IndexMap<String, Vec<String>> = IndexMap::new();
        for id in strings(&a["turns"]) {
            let (m, _, t) = must_node(st, &id)?;
            let t = t.ok_or_else(|| gone("turn", &id))?;
            let ids = groups.entry(m.id.clone()).or_default();
            if !ids.contains(&t.id) { ids.push(t.id.clone()); }
        }
        if groups.is_empty() { return Err("Name at least one turn.".into()) }
        groups
    } else { by_map(st, a)? };
    let same = |b: &&Frame| b.turns_only == turns_only && plain(&b.title) == plain(&name);
    let lost: Vec<String> = groups.iter().flat_map(|(map, list)| { let m = &st.maps[map]; emptied(m, list, m.boxes.iter().find(same).map(|b| b.id.as_str())) }).collect();
    keep_context(a, &lost)?;
    for (map, list) in groups {
        let m = &st.maps[&map];
        let old = m.boxes.iter().find(same).cloned();
        let from: Vec<String> = m.turns().filter(|t| list.contains(&t.id))
            .filter_map(|t| Some((t, m.frame(t.frame.as_deref())?)))
            .filter(|(_, b)| old.as_ref().is_none_or(|old| old.id != b.id))
            .map(|(t, b)| format!("\"{}\" from {}", flat(&t.prompt, 50), box_name(b))).collect();
        let title = flat(&m.title, 60);
        let new = old.is_none();
        let b = old.unwrap_or_else(|| Frame { id: uuid(), turns_only, title: name.clone(), ..Default::default() });
        change(app, st, &map, |m| {
            if new { m.boxes.push(b.clone()); }
            if let Some(c) = &color && let Some(x) = m.boxes.iter_mut().find(|x| x.id == b.id) { x.color = Some(c.clone()); }
            put_in(m, &list, Some(&b.id));
        });
        said.push(format!("Map \"{title}\": {} box {} (box {}), {} turns put in.{}", if new { "made" } else { "used the existing" }, box_name(&b), short(&b.id), list.len(), if from.is_empty() { String::new() } else { format!(" Taken out of another box: {}.", from.join("; ")) }));
    }
    Ok(said.join("\n"))
}
fn unbox(app: &Shared, st: &mut State, a: &Value) -> Result<String, String> {
    let groups = by_map(st, a)?;
    keep_context(a, &groups.iter().flat_map(|(map, list)| emptied(&st.maps[map], list, None)).collect::<Vec<_>>())?;
    for (map, list) in groups { change(app, st, &map, |m| put_in(m, &list, None)); }
    Ok("Done. A box left empty is gone.".into())
}
fn change_box(app: &Shared, st: &mut State, a: &Value) -> Result<String, String> {
    let (map, id) = find(st, s(a, "box")).and_then(|h| Some((h.m.id.clone(), h.frame?.id.clone()))).ok_or_else(|| gone("box", s(a, "box")))?;
    let (color, name, remove) = (color(a)?, flat(s(a, "name"), 200), yes(a, "remove"));
    if remove { keep_context(a, &st.maps[&map].boxes.iter().filter(|b| b.id == id && has_context(b)).map(box_name).collect::<Vec<_>>())?; }
    change(app, st, &map, |m| {
        if remove { for t in turns_mut(Some(m)) { if t.frame.as_ref() == Some(&id) { t.frame = None; } } }
        let Some(b) = m.boxes.iter_mut().find(|b| b.id == id) else { return };
        if !name.is_empty() { b.title = name; }
        if color.is_some() { b.color = color; }
    });
    Ok("Done.".into())
}
/// Colors cards. Colors belong to turns, so a chat gets it on all of them, and a turn that is named only on itself.
fn color_cards(app: &Shared, st: &mut State, a: &Value) -> Result<String, String> {
    let clear = s(a, "color").eq_ignore_ascii_case("none");
    let color = if clear { None } else { Some(color(a)?.ok_or("Give a color as # and six digits, or none to take it away.")?) };
    let mut by: IndexMap<String, Vec<String>> = IndexMap::new();
    for id in strings(&a["ids"]) {
        let (m, n, t) = must_node(st, &id)?;
        by.entry(m.id.clone()).or_default().extend(match t { Some(t) => vec![t.id.clone()], None => n.turns.iter().map(|t| t.id.clone()).collect() });
    }
    if by.is_empty() { return Err("Name at least one chat or turn.".into()) }
    for (map, list) in by { change(app, st, &map, |m| for t in turns_mut(Some(m)).filter(|t| list.contains(&t.id)) { t.color = color.clone(); }); }
    Ok("Done.".into())
}

fn does(app: &Shared, name: &str, a: &Value) -> Option<Result<String, String>> {
    let start = a["start"].as_i64().unwrap_or(0);
    let place = || place_for(app, s(a, "worktree"));
    Some(match name {
        "usage" => usage(&app.state.lock(), a),
        "outline" => outline(&app.state.lock(), a),
        "search" => search(&app.state.lock(), a),
        "notes" => show_notes(&app.state.lock(), a),
        "contexts" => contexts(app, a),
        "read" => read(&app.state.lock(), a),
        "go" => { let st = app.state.lock(); let page = st.guide.job.as_ref().map(|j| j.page.clone()).unwrap_or_default(); go(app, &st, &page, s(a, "id"), s(a, "quote")) }
        "box" => make_box(app, &mut app.state.lock(), a, false),
        "box_turns" => make_box(app, &mut app.state.lock(), a, true),
        "unbox" => unbox(app, &mut app.state.lock(), a),
        "change_box" => change_box(app, &mut app.state.lock(), a),
        "color_cards" => color_cards(app, &mut app.state.lock(), a),
        "worktrees" => worktrees(app, a),
        "changes" => place().and_then(|p| project::changes(&p, a["file"].as_str())).map(|t| part(&t, start)),
        "find_files" => find_files(app, a),
        "read_file" => place().and_then(|p| project::read_file(&p, s(a, "file"))).map(|t| part(&t, start)),
        _ => return None,
    })
}
/// What the panel shows next to a tool that was used.
fn saying(st: &State, name: &str, a: &Value) -> String {
    let map = || find(st, s(a, "map")).map(|h| h.m.title.clone()).unwrap_or_default();
    let named = |n: &Note| flat(&notes::name_of(n), 90);
    match name {
        "search" => strings(&a["words"]).join(", "),
        "read" => strings(&a["ids"]).iter().filter_map(|id| find(st, id)).filter_map(|h| h.node.map(title_of).or(h.note.map(named))).collect::<Vec<_>>().join(", "),
        "go" => find(st, s(a, "id")).map(|h| h.frame.map(|b| b.title.clone()).filter(|t| !t.is_empty()).or(h.note.map(named)).or(h.turn.map(|t| flat(&t.prompt, 90))).or(h.node.map(title_of)).unwrap_or_else(|| h.m.title.clone())).unwrap_or_default(),
        "box" | "box_turns" => s(a, "name").into(),
        "change_box" => some(a, "name").filter(|n| !n.is_empty()).or_else(|| Some(find(st, s(a, "box"))?.frame?.title.clone())).unwrap_or_default(),
        "color_cards" => strings(&a["ids"]).iter().filter_map(|id| find(st, id)).filter_map(|h| h.turn.map(|t| flat(&t.prompt, 90)).or(h.node.map(title_of))).collect::<Vec<_>>().join(", "),
        "contexts" if yes(a, "file") => context_file(st, s(a, "file")).map(|f| f.name.clone()).unwrap_or_default(),
        "outline" | "notes" | "contexts" => map(),
        "changes" => [s(a, "file"), s(a, "worktree")].into_iter().filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" in "),
        "find_files" => std::iter::once(s(a, "name").to_string()).chain(strings(&a["words"])).filter(|x| !x.is_empty()).collect::<Vec<_>>().join(", "),
        "read_file" => s(a, "file").into(),
        _ => String::new(),
    }
}

/// One message from Claude Code to the MCP server. Returns the status and the answer, if one is due.
pub fn mcp(app: &Shared, secret: &str, e: &Value) -> (u16, Option<Value>) {
    { let st = app.state.lock(); if secret != st.guide.key || !st.guide.job.as_ref().is_some_and(|j| j.proc.is_some() && !j.stopped) { return (404, None) } }
    if e["id"].is_null() { return (202, None) }
    let ok = |result: Value| (200, Some(json!({ "jsonrpc": "2.0", "id": e["id"], "result": result })));
    let said = |text: String| json!([{ "type": "text", "text": text }]);
    match s(e, "method") {
        "initialize" => ok(json!({ "protocolVersion": some(&e["params"], "protocolVersion").unwrap_or("2025-06-18".into()), "capabilities": { "tools": {} }, "serverInfo": { "name": "idea-flow", "version": "1" } })),
        "ping" => ok(json!({})),
        "tools/list" => ok(json!({ "tools": serde_json::from_str::<Value>(include_str!("guide-tools.json")).unwrap() })),
        "tools/call" if let Some(done) = does(app, s(&e["params"], "name"), &e["params"]["arguments"]) => match done {
            Ok(t) => ok(json!({ "content": said(t) })),
            Err(t) => ok(json!({ "content": said(t), "isError": true })),
        },
        _ => (200, Some(json!({ "jsonrpc": "2.0", "id": e["id"], "error": { "code": -32601, "message": "Not supported" } }))),
    }
}

/* talking to it */

pub fn ask(app: &Shared, st: &mut State, prompt: String, page: &str, model: &str, map: &str, chat: &str) {
    let turn = Talk { id: uuid(), prompt, status: "running".into(), at: now(), model: model.into(), ..Default::default() };
    st.guide.turns.push(turn.clone());
    run(app, st, &turn.id, page.into(), map.into(), chat.into());
}
/// Only this user can read it, since it holds the secret address.
fn write_secret(file: &Path, text: &str) -> std::io::Result<()> {
    let mut o = std::fs::OpenOptions::new();
    o.create(true).truncate(true).write(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; o.mode(0o600); }
    std::io::Write::write_all(&mut o.open(file)?, text.as_bytes())
}
fn run(app: &Shared, st: &mut State, turn: &str, page: String, map: String, chat: String) {
    let Some(at) = st.guide.turns.iter().position(|t| t.id == turn) else { return };
    let (past, me) = (&st.guide.turns[..at], &st.guide.turns[at]);
    let last = past.iter().rposition(|t| t.session.is_some());
    let base = last.and_then(|i| past[i].session.clone());
    let loose: Vec<String> = past[last.map_or(0, |i| i + 1)..].iter().filter(|t| !t.reply.is_empty()).map(|t| format!("<user>\n{}\n</user>\n<assistant>\n{}\n</assistant>", t.prompt, t.reply)).collect();
    let m = st.maps.get(&map);
    let here = m.map(|m| format!("The open map is \"{}\" (map {}).", flat(&m.title, 80), short(&m.id))).unwrap_or_default();
    let node = m.and_then(|m| m.node(&chat)).map(|n| format!(" The person is at the chat \"{}\" (chat {}).", title_of(n), short(&n.id))).unwrap_or_default();
    let earlier = if loose.is_empty() { String::new() } else { format!("<earlier_conversation>\n{}\n</earlier_conversation>\n\n", loose.join("\n")) };
    let content = format!("<now>\nToday is {}. {here}{node}\n</now>\n\n{earlier}{}", chrono::Local::now().format("%a %b %d %Y"), me.prompt);
    if ["ollama:", "openai:", "codex:", "codex-api:"].iter().any(|prefix| me.model.starts_with(prefix)) {
        let model = me.model.clone();
        let mut messages = vec![json!({"role":"system","content":include_str!("guide.md")})];
        for t in past.iter().filter(|t| !t.reply.is_empty()) {
            messages.push(json!({"role":"user","content":t.prompt}));
            messages.push(json!({"role":"assistant","content":t.reply}));
        }
        let prompt = format!("<now>\nToday is {}. {here}{node}\n</now>\n\n{}", chrono::Local::now().format("%a %b %d %Y"), me.prompt);
        messages.push(json!({"role":"user","content":prompt}));
        let id = st.next();
        st.guide.job = Some(Working { id, proc: None, turn: turn.into(), page, map, chat, stopped: false, base: None, session: None, result: None, problem: String::new() });
        st.guide.save();
        tell(app, st, turn);
        let app = app.clone();
        tokio::spawn(async move {
            let result = if let Some((via, name)) = model.split_once(':').filter(|(via, _)| ["codex", "codex-api"].contains(via)) {
                let specs = serde_json::from_str(include_str!("guide-tools.json")).unwrap();
                crate::codex::guide_answer(&app, name, (via == "codex-api").then_some("openai"), messages, specs,
                    || guide_active(&app, id),
                    |text| {
                        let mut st = app.state.lock();
                        if let Some(turn) = st.guide.job.as_ref().filter(|j| j.id == id && !j.stopped).map(|j| j.turn.clone()) {
                            add(&app, &mut st, &turn, text);
                        }
                    },
                    |name, args| guide_tool(&app, id, name, args)).await
            } else {
                let app = app.clone();
                tokio::task::spawn_blocking(move || provider_answer(&app, id, &model, messages)).await
                    .unwrap_or_else(|_| Err("The Guide provider stopped unexpectedly.".into()))
            };
            let mut st = app.state.lock();
            if let Some(j) = st.guide.job.as_mut().filter(|j| j.id == id) {
                if result.is_ok() && !j.stopped { j.result = Some(json!({})); }
                finish(&app, &mut st, result.err());
            }
        });
        return;
    }
    let config = st.guide.dir.join("mcp.json");
    let address = json!({ "mcpServers": { "map": { "type": "http", "url": format!("http://{}/mcp/{}", app.hosts()[1], st.guide.key) } } });
    if let Err(e) = write_secret(&config, &address.to_string()) { eprintln!("Could not write for the guide: {e}"); }
    let config = show(&config);
    let mut argv: Vec<String> = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--model", &me.model, "--system-prompt", include_str!("guide.md").trim_end(),
        "--tools", "", "--strict-mcp-config", "--mcp-config", &config, "--allowedTools", "mcp__map", "--system-prompt-snapshot", "off"].map(str::to_string).into();
    if let Some(b) = &base { argv.extend(["--resume".into(), b.clone(), "--fork-session".into()]); }
    argv.extend(app.config.extra.iter().cloned());
    let id = st.next();
    st.guide.job = Some(Working { id, proc: None, turn: turn.into(), page, map, chat, stopped: false, base, session: None, result: None, problem: String::new() });
    st.guide.save();
    tell(app, st, turn);
    match proc::spawn(&app.config.claude, &argv, &st.guide.dir, &claude::env(None)) {
        Err(e) => finish(app, st, Some(claude::why(&app.config.claude, &e))),
        Ok((p, mut said)) => {
            p.send(&json!({ "type": "user", "message": { "role": "user", "content": content } }));
            st.guide.job.as_mut().unwrap().proc = Some(p);
            let app = app.clone();
            tokio::spawn(async move { while let Some(o) = said.recv().await { let st = &mut *app.state.lock(); if st.guide.job.as_ref().is_some_and(|j| j.id == id) { hear(&app, st, o); } } });
        }
    }
}
fn add(app: &App, st: &mut State, id: &str, text: &str) {
    let Some(t) = st.guide.turn(id) else { return };
    t.reply += text;
    app.tell_all(st, &json!({ "type": "guideDelta", "turn": id, "text": text }));
}
fn hear(app: &Shared, st: &mut State, o: Out) {
    let Some(j) = &mut st.guide.job else { return };
    let e = match o {
        Out::Err(x) => { j.problem = tail(&format!("{}{x}", j.problem), 4000); return }
        Out::End => return finish(app, st, None),
        Out::Line(l) => match serde_json::from_str::<Value>(&l) { Ok(e) => e, Err(_) => { j.problem += &format!("{l}\n"); return } },
    };
    let turn = j.turn.clone();
    match s(&e, "type") {
        "system" if s(&e, "subtype") == "init" => { j.session = some(&e, "session_id"); app.own(st, s(&e, "session_id")); }
        "stream_event" => {
            let ev = &e["event"];
            if s(ev, "type") == "content_block_start" && s(&ev["content_block"], "type") == "text" && st.guide.turn(&turn).is_some_and(|t| !t.reply.is_empty()) { add(app, st, &turn, "\n\n"); }
            if s(ev, "type") == "content_block_delta" && s(&ev["delta"], "type") == "text_delta" { add(app, st, &turn, s(&ev["delta"], "text")); }
        }
        "assistant" => for b in list(&e["message"], "content").iter().filter(|b| s(b, "type") == "tool_use") {
            let name = s(b, "name").trim_start_matches("mcp__map__").to_string();
            let about = flat(&saying(st, &name, &b["input"]), 200);
            if let Some(t) = st.guide.turn(&turn) { t.tools.push(Said { name, about }); }
            tell(app, st, &turn);
        },
        "result" => { j.result = Some(e); if let Some(p) = &mut j.proc { p.end(); } }
        _ => {}
    }
}
fn finish(app: &Shared, st: &mut State, failure: Option<String>) {
    let Some(j) = st.guide.job.take() else { return };
    let Some(at) = st.guide.turns.iter().position(|t| t.id == j.turn) else { return }; // cleared meanwhile
    let r = j.result.unwrap_or(Value::Null);
    let bad = yes(&r, "is_error");
    let why = [failure.unwrap_or_default(), j.problem.trim().to_string(), strings(&r["errors"]).join("\n"), if bad { s(&r, "result").into() } else { String::new() }].into_iter().find(|w| !w.is_empty()).unwrap_or_default();
    if !j.stopped && j.base.is_some() && st.guide.turns[at].reply.is_empty() && why.to_lowercase().contains("no conversation found") {
        for t in &mut st.guide.turns[..at] { t.session = None; }
        return run(app, st, &j.turn, j.page, j.map, j.chat);
    }
    let t = &mut st.guide.turns[at];
    if r.is_object() && !bad { t.status = "done".into(); t.session = j.session; if t.reply.is_empty() { t.reply = s(&r, "result").into(); } }
    else if j.stopped { t.status = "stopped".into(); }
    else { t.status = "failed".into(); t.error = Some(if why.is_empty() { "Claude Code stopped without an answer.".into() } else { why }); }
    st.guide.save();
    tell(app, st, &j.turn);
}

#[derive(Default)]
struct Usage { cost: f64, priced: usize, missing: usize, running: usize, input: u64, output: u64 }
impl Usage {
    fn count(&mut self, n: &Node) {
        for t in &n.turns {
            let spent = t.spent.as_ref().and_then(Option::as_ref);
            if let Some(s) = spent {
                self.input += s.fresh + s.read + s.write;
                self.output += s.out;
            }
            if let Some(cost) = spent.and_then(|s| s.cost) {
                self.cost += cost;
                self.priced += 1;
            } else if t.status != "running" && !(n.sub.is_some() && t.rewrite && spent.is_some()) {
                self.missing += 1;
            }
            self.running += usize::from(t.status == "running");
        }
    }
    fn describe(&self) -> String {
        let price = if self.priced == 0 { "no recorded price".into() } else { format!("${:.4} recorded", self.cost) };
        format!("{price}, {} turns missing a price, {} running, {} recorded input tokens, {} recorded output tokens",
            self.missing, self.running, self.input, self.output)
    }
}

fn usage(st: &State, args: &Value) -> Result<String, String> {
    let ids = strings(&args["chats"]);
    let mut pending = Vec::new();
    if ids.is_empty() {
        let maps = match s(args, "map") {
            "all" => all(st),
            "" => open_map(st).or_else(|| all(st).first().copied()).into_iter().collect(),
            id => vec![must(st, id)?.m],
        };
        for m in maps { pending.extend(m.nodes.iter().map(|n| (m, n))); }
    } else {
        for id in ids { let (m, n, _) = must_node(st, &id)?; pending.push((m, n)); }
    }
    let mut seen = HashSet::new();
    let mut rows = Vec::new();
    let mut total = Usage::default();
    while let Some((m, n)) = pending.pop() {
        if !seen.insert((&m.id, &n.id)) { continue }
        if yes(args, "descendants") {
            pending.extend(m.nodes.iter().filter(|child| child.parent.as_deref() == Some(&n.id)).map(|child| (m, child)));
        }
        let mut row = Usage::default();
        row.count(n);
        total.count(n);
        rows.push((m, n, row));
    }
    if rows.is_empty() { return Ok("No chats to measure.".into()) }
    rows.sort_by(|a, b| (b.2.priced > 0).cmp(&(a.2.priced > 0)).then(b.2.cost.total_cmp(&a.2.cost)));
    let mut out = format!("Total across {} chats: {}.\nUSD estimates at API prices. Agent calls already attributed to the starting chat are counted there once.", rows.len(), total.describe());
    for (m, n, row) in rows {
        out += &format!("\n- \"{}\" (chat {}) on \"{}\": {}.", title_of(n), short(&n.id), flat(&m.title, 60), row.describe());
    }
    Ok(part(&out, args["start"].as_i64().unwrap_or(0)))
}

fn var(name: &str, fallback: &str) -> String { std::env::var(name).ok().filter(|s| !s.is_empty()).unwrap_or_else(|| fallback.into()) }
pub(crate) fn ollama_url() -> String { var("GUIDE_OLLAMA_URL", "http://127.0.0.1:11434").trim_end_matches('/').into() }
fn openai_key(app: &App) -> Option<String> {
    std::env::var("GUIDE_OPENAI_API_KEY").ok().filter(|k| !k.is_empty()).or_else(|| app.keys.get("openai"))
}
fn gpt_models() -> Vec<String> {
    let mut seen = HashSet::new();
    var("GUIDE_OPENAI_MODELS", "gpt-5").split(',').map(str::trim).filter(|m| !m.is_empty() && seen.insert(m.to_string())).map(str::to_string).collect()
}
pub(crate) fn provider_http(seconds: u64) -> ureq::Agent {
    let tls = ureq::tls::TlsConfig::builder().provider(ureq::tls::TlsProvider::NativeTls).root_certs(ureq::tls::RootCerts::PlatformVerifier).build();
    ureq::Agent::config_builder().timeout_global(Some(std::time::Duration::from_secs(seconds)))
        .max_redirects(0).http_status_as_error(false).tls_config(tls).build().into()
}
pub fn models(app: &App) -> Value {
    let local = provider_http(2).get(format!("{}/api/tags", ollama_url())).call().ok()
        .filter(|r| r.status().is_success()).and_then(|mut r| r.body_mut().read_to_string().ok())
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok()).unwrap_or_default();
    json!({"ollama":list(&local, "models").iter().filter_map(|m| m["name"].as_str()).collect::<Vec<_>>(),
        "openai":if openai_key(app).is_some() { gpt_models() } else { Vec::new() }})
}

fn provider_answer(app: &Shared, id: u64, model: &str, mut messages: Vec<Value>) -> Result<(), String> {
    let (provider, name) = model.split_once(':').ok_or("Unknown Guide provider.")?;
    let (url, key, label) = if provider == "openai" {
        let key = openai_key(app).ok_or("Configure an OpenAI API key for the Guide.")?;
        if !gpt_models().iter().any(|m| m == name) { return Err("Configure this GPT model in GUIDE_OPENAI_MODELS.".into()) }
        ("https://api.openai.com/v1/chat/completions".into(), Some(key), "OpenAI")
    } else {
        (format!("{}/v1/chat/completions", ollama_url()), None, "Ollama")
    };
    let specs: Vec<Value> = serde_json::from_str(include_str!("guide-tools.json")).unwrap();
    let tools: Vec<Value> = specs.iter().map(|t| json!({"type":"function","function":{
        "name":t["name"],"description":t["description"],"parameters":t["inputSchema"]
    }})).collect();
    let active = |st: &State| st.guide.job.as_ref().filter(|j| j.id == id && !j.stopped).map(|j| j.turn.clone()).ok_or("Guide stopped.");
    let http = provider_http(180);
    for _ in 0..20 {
        active(&app.state.lock())?;
        let mut body = json!({"model":name,"messages":messages,"tools":tools,"stream":false});
        let mut req = http.post(&url).header("content-type", "application/json");
        if let Some(key) = &key {
            req = req.header("authorization", format!("Bearer {key}"));
            body["store"] = false.into();
        }
        let mut response = req.send(body.to_string().as_bytes()).map_err(|_| format!("Could not reach {label}."))?;
        if !response.status().is_success() {
            let hint = if key.is_some() { "Check the API key, model access and billing." } else { "Check that the model is installed and supports tools." };
            return Err(format!("{label} returned HTTP {}. {hint}", response.status().as_u16()));
        }
        let data: Value = response.body_mut().read_to_string().ok().and_then(|raw| serde_json::from_str(&raw).ok())
            .ok_or_else(|| format!("{label} returned an invalid answer."))?;
        let choice = &data["choices"][0];
        let message = &choice["message"];
        let text = s(message, "content");
        {
            let mut st = app.state.lock();
            let turn = active(&st)?;
            if !text.is_empty() {
                if st.guide.turn(&turn).is_some_and(|t| !t.reply.is_empty()) { add(app, &mut st, &turn, "\n\n"); }
                add(app, &mut st, &turn, text);
            }
        }
        if s(choice, "finish_reason") == "length" { return Err(format!("{label} reached its response limit.")) }
        let calls = list(message, "tool_calls");
        if calls.is_empty() { return if text.is_empty() { Err(format!("{label} returned no answer.")) } else { Ok(()) } }
        messages.push(json!({"role":"assistant","content":message["content"],"tool_calls":calls}));
        for call in calls {
            let name = s(&call["function"], "name");
            let args = serde_json::from_str::<Value>(s(&call["function"], "arguments")).ok().filter(Value::is_object);
            let result = if let Some(args) = args {
                {
                    let mut st = app.state.lock();
                    let turn = active(&st)?;
                    let about = flat(&saying(&st, name, &args), 200);
                    if let Some(t) = st.guide.turn(&turn) { t.tools.push(Said { name: name.into(), about }); }
                    tell(app, &mut st, &turn);
                }
                does(app, name, &args).unwrap_or_else(|| Err("Unknown Guide tool.".into())).unwrap_or_else(|e| e)
            } else { "Tool arguments must be a JSON object.".into() };
            messages.push(json!({"role":"tool","tool_call_id":call["id"],"content":result}));
        }
    }
    Err("The Guide reached its tool call limit.".into())
}


fn guide_active(app: &App, id: u64) -> bool {
    app.state.lock().guide.job.as_ref().is_some_and(|j| j.id == id && !j.stopped)
}

fn guide_tool(app: &Shared, id: u64, name: &str, args: &Value) -> Result<String, String> {
    {
        let mut st = app.state.lock();
        let turn = st.guide.job.as_ref().filter(|j| j.id == id && !j.stopped).ok_or("Guide stopped.")?.turn.clone();
        let about = flat(&saying(&st, name, args), 200);
        if let Some(t) = st.guide.turn(&turn) { t.tools.push(Said { name: name.into(), about }); }
        tell(app, &mut st, &turn);
    }
    does(app, name, args).unwrap_or_else(|| Err("Unknown Guide tool.".into()))
}
