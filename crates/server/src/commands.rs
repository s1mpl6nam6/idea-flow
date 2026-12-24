//! The person's own Claude Code skills and commands, for engines that do not know them. Each is a Markdown file:
//! skills/<name>/SKILL.md or commands/<name>.md, in ~/.claude, in the project's .claude, or in a plugin.
use crate::util::*;
use indexmap::IndexMap;
use parking_lot::Mutex;
use serde_json::{Map as Object, Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Instant;

fn read_json(file: PathBuf) -> Value { std::fs::read_to_string(file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null) }
fn dirs(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|f| !f.starts_with('.')).collect();
    out.sort();
    out
}
fn projects(folder: &Path) -> Vec<PathBuf> {
    let mut out = vec![folder.join(".claude")];
    let root = crate::trees::at(folder).root.join(".claude");
    if root != out[0] { out.push(root); }
    out
}

/// Where plugins are: those installed and turned on, and those that came with the Claude account.
fn plugins(folder: &Path) -> Vec<(String, PathBuf)> {
    let mut on = Object::new();
    for d in std::iter::once(claude_home()).chain(projects(folder)) {
        for f in ["settings.json", "settings.local.json"] { if let Some(o) = read_json(d.join(f))["enabledPlugins"].as_object() { on.extend(o.clone()); } }
    }
    let mut out = vec![];
    if let Some(all) = read_json(claude_home().join("plugins/installed_plugins.json"))["plugins"].as_object() {
        for (id, list) in all {
            let path = list.as_array().and_then(|l| l.last()).map(|p| s(p, "installPath")).unwrap_or("");
            if !path.is_empty() && on.get(id).is_some_and(|v| v != &Value::Bool(false) && !v.is_null()) { out.push((id.split('@').next().unwrap_or(id).into(), path.into())); }
        }
    }
    let synced = claude_home().join("plugins/synced");
    for account in dirs(&synced) {
        // A plugin that was updated has another folder, such as figma~g2. The newest comes first, and an older one only adds what that lacks.
        let age = |s: &str| re!(r"~g([0-9]+)$").captures(s).and_then(|c| c[1].parse::<u64>().ok()).unwrap_or(1);
        let mut all: Vec<String> = dirs(&synced.join(&account)).into_iter().filter(|d| !d.ends_with(".json")).collect();
        all.sort_by_key(|d| std::cmp::Reverse(age(d)));
        for dir in all { out.push((re!(r"~g[0-9]+$").replace(&dir, "").into_owned(), synced.join(&account).join(&dir))); }
    }
    out
}

fn unquote(s: &str) -> &str {
    ['"', '\''].iter().find_map(|q| s.strip_prefix(*q)?.strip_suffix(*q)).unwrap_or(s)
}
/// Reads the top of a file: name: value lines between two ---. A value can go on over the next, indented lines.
fn parse(file: &Path) -> std::io::Result<(HashMap<String, String>, String)> {
    let text = String::from_utf8_lossy(&std::fs::read(file)?).into_owned();
    let Some(top) = re!(r"^---\r?\n((?s).*?)\r?\n---\r?\n?").captures(&text) else { return Ok((HashMap::new(), text)) };
    let about = re!(r"(?m)^([A-Za-z0-9_-]+):[ \t]*(.*(?:\r?\n[ \t]+.*)*)").captures_iter(&top[1])
        .map(|c| (c[1].to_string(), unquote(&squash(&re!(r"^[|>][+-]?").replace(&c[2], ""))).to_string())).collect();
    Ok((about, text[top[0].len()..].to_string()))
}

#[derive(Clone)]
struct Found { name: String, file: PathBuf, root: PathBuf, about: String, hint: String, claude_only: bool }
type Finds = Arc<IndexMap<String, Found>>;
/// Folder to what was found, for a minute.
static KEPT: LazyLock<Mutex<HashMap<PathBuf, (Instant, Finds)>>> = LazyLock::new(Default::default);

fn find(folder: &Path) -> Finds {
    if let Some((at, map)) = KEPT.lock().get(folder) && at.elapsed().as_secs() < 60 { return map.clone() }
    let mut map: IndexMap<String, Found> = IndexMap::new();
    let mut take = |name: String, file: PathBuf, root: &Path| {
        if map.contains_key(&name) { return }
        let Ok((mut about, text)) = parse(&file) else { return };
        if about.get("user-invocable").is_some_and(|v| v == "false") { return }
        // Tools that only Claude Code has. A skill that names one may not work as written somewhere else.
        let claude_only = re!(r"\b(AskUserQuestion|EnterPlanMode|ExitPlanMode|TodoWrite|subagent_type|(Task|Agent|Skill) tool)\b").is_match(&text);
        map.insert(name.clone(), Found { name, file, root: root.into(), about: about.remove("description").unwrap_or_default(), hint: about.remove("argument-hint").unwrap_or_default(), claude_only });
    };
    fn walk(d: &Path, prefix: &str, root: &Path, take: &mut dyn FnMut(String, PathBuf, &Path)) {
        for f in dirs(d) {
            let file = d.join(&f);
            if let Some(name) = f.strip_suffix(".md") { take(format!("{prefix}{name}"), file, root) } else if file.is_dir() { walk(&file, prefix, root, take) }
        }
    }
    let mut scan = |dir: &Path, prefix: &str| {
        for name in dirs(&dir.join("skills")) { let file = dir.join("skills").join(&name).join("SKILL.md"); take(format!("{prefix}{name}"), file, dir); }
        walk(&dir.join("commands"), prefix, dir, &mut take);
    };
    for d in projects(folder) { scan(&d, ""); }
    scan(&claude_home(), "");
    let synced = claude_home().join("skills/synced"); // skills that come with the Claude account
    for account in dirs(&synced) {
        for name in dirs(&synced.join(&account)) { let dir = synced.join(&account).join(&name); take(name, dir.join("SKILL.md"), &dir); }
    }
    for (name, dir) in plugins(folder) {
        let prefix = format!("{name}:");
        for skill in dirs(&dir.join("skills")) { take(format!("{prefix}{skill}"), dir.join("skills").join(&skill).join("SKILL.md"), &dir); }
        walk(&dir.join("commands"), &prefix, &dir, &mut take);
    }
    let map = Arc::new(map);
    KEPT.lock().insert(folder.into(), (Instant::now(), map.clone()));
    map
}

const BUILT_IN: [(&str, &str); 2] = [("compact", "Summarize the chat so far to free up context"), ("review", "Codex reviews the changes that are not committed, or what you write after it")];
pub fn list(folder: &Path) -> Vec<Value> {
    let own = find(folder);
    own.values().map(|c| json!({ "name": c.name, "argumentHint": c.hint, "description": format!("{}{}", if c.claude_only { "(uses Claude Code's own tools, may not work fully) " } else { "" }, c.about) }))
        .chain(BUILT_IN.iter().filter(|b| !own.contains_key(b.0)).map(|b| json!({ "name": b.0, "description": b.1 }))).collect()
}

/// "/name words" as what it stands for: one that Codex has itself, or the text of a file filled in.
#[derive(Clone)]
pub enum Command { BuiltIn { name: String, args: String }, Text(String) }
pub fn expand(folder: &Path, prompt: &str) -> Option<Command> {
    let m = re!(r"^/([A-Za-z0-9_:.-]+)(?:\s+((?s).*))?$").captures(prompt)?;
    let name = m[1].strip_prefix("anthropic-skills:").unwrap_or(&m[1]).to_string();
    let args = m.get(2).map(|a| a.as_str().trim()).unwrap_or("").to_string();
    let Some(c) = find(folder).get(&name).cloned() else {
        return BUILT_IN.iter().any(|b| b.0 == name).then_some(Command::BuiltIn { name, args });
    };
    let dir = show(c.file.parent().unwrap_or(Path::new("")));
    let words: Vec<&str> = re!(r#""[^"]*"|'[^']*'|\S+"#).find_iter(&args).map(|w| unquote(w.as_str())).collect();
    let (raw, mut used) = (parse(&c.file).ok()?.1, false);
    let filled = re!(r"\$ARGUMENTS(?:\[([0-9]+)\])?|\$([1-9])").replace_all(&raw, |x: &regex::Captures| {
        let word = |i: usize| words.get(i).copied().unwrap_or("").to_string();
        if let Some(n) = x.get(2) {
            if raw[n.end()..].starts_with(|c: char| c.is_ascii_digit() || c == '.' || c == ',') { return x[0].to_string() } // a price, not a word
            used = true;
            return word(n.as_str().parse::<usize>().unwrap_or(1) - 1);
        }
        used = true;
        x.get(1).map(|i| word(i.as_str().parse().unwrap_or(usize::MAX))).unwrap_or_else(|| args.clone())
    }).replace("${CLAUDE_SKILL_DIR}", &dir).replace("${CLAUDE_PLUGIN_ROOT}", &show(&c.root));
    let text = filled.trim();
    let runs = if re!(r"(?m)!`|^@|\s@[A-Za-z0-9_./]").is_match(text) { " Where they contain !`command`, run that command and use what it prints. Where they contain @path, read that file." } else { "" };
    let only = if c.claude_only { " They were written for Claude Code. If they name a tool you do not have, do the same with the tools you have, and ask the person directly in place of a question tool." } else { "" };
    let after = if !args.is_empty() && !used { format!("\n\nWhat the person wrote after the command: {args}") } else { String::new() };
    Some(Command::Text(format!("The person used their command /{name}. Follow these instructions, which are saved in {}. Files they mention without a full path are in {dir} or in the project.{runs}{only}\n\n<command name=\"/{name}\">\n{text}\n</command>{after}", c.file.display())))
}

/// Folders of skills that Codex may also pick by itself, as Claude Code does. Those of plugins are left to the / menu, since there can be hundreds.
pub fn skill_roots(folder: &Path) -> Vec<String> {
    projects(folder).into_iter().chain([claude_home()]).map(|d| d.join("skills")).filter(|d| d.exists()).map(|d| show(&d)).collect()
}
