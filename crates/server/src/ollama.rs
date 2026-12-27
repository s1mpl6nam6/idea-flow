//! Models that run through Ollama, a program that runs language models on this computer. Codex does the work, see codex.rs,
//! and sends its requests to Ollama in place of OpenAI. This file has what differs from OpenAI's models.
use crate::guide::{ollama_url, provider_http};
use crate::util::*;
use serde_json::{Value, json};

/// What Codex calls the place it sends requests to.
pub const PROVIDER: &str = "bluetree_ollama";
/// Codex's instructions and tools take 4,000 to 9,000 tokens. With less room than this Ollama drops the start of the chat without saying so.
const LEAST: u64 = 16_384;
const NOT_RUNNING: &str = "Ollama is not running. Open the Ollama app, then try again.";

fn ask(path: &str, body: Option<Value>, seconds: u64) -> Result<(u16, Value), String> {
    let (http, url) = (provider_http(seconds), format!("{}{path}", ollama_url()));
    let got = match body { Some(b) => http.post(&url).header("content-type", "application/json").send(b.to_string().as_bytes()), None => http.get(&url).call() };
    let mut r = got.map_err(|e| if matches!(e, ureq::Error::Timeout(_)) { "Ollama took too long to answer.".to_string() } else { NOT_RUNNING.into() })?;
    let text = r.body_mut().read_to_string().map_err(|e| e.to_string())?;
    Ok((r.status().as_u16(), serde_json::from_str(&text).unwrap_or_default()))
}
/// Older versions of Ollama do not say what a model can do. Then it is tried.
fn can(m: &Value, what: &str) -> bool { !m["capabilities"].is_array() || strings(&m["capabilities"]).iter().any(|c| c == what) }
/// Ollama also lists models that run on its own servers.
fn cloud(m: &Value) -> bool { yes(m, "remote_host") || yes(m, "remote_model") }
fn short(name: &str) -> String {
    let name = name.strip_suffix(":latest").unwrap_or(name);
    name.rsplit('/').next().unwrap_or(name).replace("-GGUF", "")
}

/// The models that can hold a chat. Codex works through tools, so those without are named apart.
pub fn models() -> Value {
    let Ok((200, all)) = ask("/api/tags", None, 2) else { return json!({ "running": false, "models": [], "without": [] }) };
    let (with, without): (Vec<&Value>, Vec<&Value>) = list(&all, "models").iter().filter(|m| can(m, "completion") && good_name(&format!("ollama:{}", s(m, "name")))).partition(|m| can(m, "tools"));
    json!({ "running": true, "without": without.iter().map(|m| short(s(m, "name"))).collect::<Vec<_>>(), "models": with.iter().map(|m| json!({
        "id": m["name"], "name": format!("{}{}", short(s(m, "name")), if cloud(m) { ", Ollama's cloud" } else { "" }), "cloud": cloud(m),
        "efforts": if m["capabilities"].is_array() && can(m, "thinking") { vec!["none", "low", "medium", "high"] } else { vec![] } })).collect::<Vec<_>>() })
}

pub struct Loaded { pub cloud: bool, pub sees: bool, pub window: Option<u64> }
/// Loads a model into memory, which can take a while, and finds out how much it can take in.
pub fn load(model: &str) -> Result<Loaded, String> {
    let (_, all) = ask("/api/tags", None, 10)?;
    let m = list(&all, "models").iter().find(|m| s(m, "name") == model).ok_or_else(|| format!("Ollama does not have {model} any more. Choose another model, or run \"ollama pull {model}\" in a terminal."))?;
    if !can(m, "tools") { return Err(format!("{} cannot use tools, which chats need. Choose another model.", short(model))) }
    let (cloud, sees) = (cloud(m), can(m, "vision"));
    if cloud { return Ok(Loaded { cloud, sees, window: m["details"]["context_length"].as_u64() }) }
    let (code, said) = ask("/api/generate", Some(json!({ "model": model })), 600)?;
    if code != 200 { return Err(format!("Ollama could not load {}: {}", short(model), some(&said, "error").unwrap_or(format!("error {code}")))) }
    let (_, now) = ask("/api/ps", None, 10)?;
    let window = list(&now, "models").iter().find(|m| s(m, "name") == model).and_then(|m| m["context_length"].as_u64()).filter(|w| *w > 0);
    if let Some(w) = window.filter(|w| *w < LEAST) {
        return Err(format!("{} has room for only {w} tokens, and a chat needs at least {LEAST}. Raise \"Context length\" in the settings of the Ollama app, or choose another model.", short(model)))
    }
    Ok(Loaded { cloud, sees, window })
}

/// What Codex is told about Ollama. Web search, ChatGPT apps and helper agents are OpenAI's and do not work with these models.
pub fn settings(window: Option<u64>) -> Value {
    // Reading a long chat for the first time can take minutes, in which nothing comes back.
    let mut c = json!({ "model_providers": { PROVIDER: { "name": "Ollama", "base_url": format!("{}/v1", ollama_url()), "wire_api": "responses", "stream_idle_timeout_ms": 1_800_000, "stream_max_retries": 1 } },
        "web_search": "disabled", "features.apps": false, "features.multi_agent": false });
    if let Some(w) = window { c["model_context_window"] = w.into(); }
    c
}

/// Small models seldom know how to ask for more rights, so they are told, and with "Ask first" Codex asks for them.
pub fn rights(mode: &str, usual: (&'static str, Value, &'static str)) -> (&'static str, Value, &'static str) {
    let (when, reach, _) = usual;
    // Asks before each command. It may then write in the folder, or a second question would follow about the same command.
    if mode == "default" { return ("untrusted", crate::codex::rights("acceptEdits").1, "user") }
    (when, reach, "user") // and not a second model of OpenAI's, as in "Auto"
}
pub fn hint(mode: &str) -> &'static str {
    match mode {
        "default" => "\n\nCommands that change something are shown to the person first, who approves or declines them. So run them right away and do not ask for permission in your reply.",
        "plan" => "\n\nFiles cannot be changed now. Only look around, and write the plan as your reply.",
        "acceptEdits" | "auto" => "\n\nCommands can write in the project folder. One that writes elsewhere or uses the network must be called with sandbox_permissions set to \"require_escalated\" and a short justification. The person is then asked to approve it. Do not use sudo or other ways around it.",
        _ => "",
    }
}

/// Whether a command line only reads, so the person need not be asked. Anything unusual counts as no.
pub fn only_reads(line: &str) -> bool {
    let (mut all, mut word, mut some, mut quote) = (vec![vec![]], String::new(), false, None);
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some('"'), '$' | '`' | '\\') => return false,
            (Some(_), c) => word.push(c),
            (None, '\'' | '"') => { quote = Some(c); some = true; }
            (None, ' ' | '|' | '&') => {
                if some || !word.is_empty() { all.last_mut().unwrap().push(std::mem::take(&mut word)); some = false; }
                if c == '&' && chars.next() != Some('&') { return false }
                if c == '|' { chars.next_if_eq(&'|'); }
                if c != ' ' { all.push(vec![]); }
            }
            (None, c) if c.is_alphanumeric() || "-_./,:=@+~%*?".contains(c) => word.push(c),
            _ => return false,
        }
    }
    if quote.is_some() { return false }
    if some || !word.is_empty() { all.last_mut().unwrap().push(word); }
    all.iter().all(|c| {
        let Some((name, rest)) = c.split_first() else { return false };
        match name.as_str() {
            "cat" | "ls" | "head" | "tail" | "grep" | "wc" | "pwd" | "stat" | "which" | "nl" | "cut" | "echo" => true,
            "rg" => !rest.iter().any(|a| a.starts_with("--pre") || a.starts_with("--hostname-bin") || a.starts_with("--search-zip") || re!(r"^-[A-Za-z]*z").is_match(a)),
            "find" => !rest.iter().any(|a| re!(r"^-(delete|exec|ok|fprint|fls)").is_match(a)),
            "sed" => matches!(rest, [n, range, files @ ..] if n == "-n" && re!(r"^[0-9]+(,[0-9]+)?p$").is_match(range) && !files.iter().any(|f| f.starts_with('-'))),
            _ => false,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::only_reads;
    #[test]
    fn only_plain_reads_go_unasked() {
        for yes in ["cat note.txt", "ls -la /tmp", "grep -rn 'a|b; c' src | head -20", "sed -n '1,20p' a.rs", "find . -name \"*.js\"", "pwd && ls", "rg -n 'x' src", "cat a || cat b"] { assert!(only_reads(yes), "{yes}"); }
        for no in ["", "echo x > a", "cat a; rm b", "ls & rm b", "cat $(rm b)", "cat \"$(rm b)\"", "cat `rm b`", "ls\nrm b", "find . -delete", "find . -exec rm {} +", "sed -i s/a/b/ c", "sed -n '1w x' a", "sed -n 1p -i a",
            "rg --pre sh x", "git status", "cat a |", "cat a | tee b", "cat 'a", "sudo ls", "FOO=1 ls", "cat <(rm b)", "cat a\\ b", "find . -fprint x"] { assert!(!only_reads(no), "{no}"); }
    }
}
