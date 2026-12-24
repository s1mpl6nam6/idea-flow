//! Small helpers. Lengths and cuts count characters, except where the page counts UTF-16 units as JavaScript does.
use serde_json::Value;
use std::path::{Component, Path, PathBuf};

/// A regular expression that is compiled once.
macro_rules! re {
    ($s:expr) => {{
        static R: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new($s).unwrap());
        &*R
    }};
}
pub(crate) use re;

pub fn clip(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}
/// Every run of white space becomes one space.
pub fn squash(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}
/// On one line, at most `n` characters.
pub fn flat(s: &str, n: usize) -> String {
    let s = squash(s);
    if s.chars().count() > n { clip(&s, n - 1) + "…" } else { s }
}
/// At most `n` characters, with a mark where the rest was.
pub fn cut(s: &str, n: usize) -> String {
    if s.chars().count() > n { clip(s, n) + "\n…" } else { s.to_string() }
}
pub fn text(v: &Value, max: usize) -> String {
    v.as_str().map(|s| clip(s.trim(), max)).unwrap_or_default()
}
pub fn units(s: &str) -> usize {
    s.encode_utf16().count()
}
/// The last `n` characters.
pub fn tail(s: &str, n: usize) -> String {
    let all = s.chars().count();
    s.chars().skip(all.saturating_sub(n)).collect()
}

pub fn good_id(s: &str) -> bool {
    re!(r"^[A-Za-z0-9_-]{1,60}$").is_match(s)
}
/// A name that cannot be mistaken for a flag.
pub fn good_name(s: &str) -> bool {
    re!(r"^[A-Za-z0-9_][A-Za-z0-9_.:@/ \[\]-]{0,120}$").is_match(s)
}
/// The names are from older maps.
pub fn good_color(s: &str) -> bool {
    re!(r"^(#[0-9a-f]{6}|yellow|orange|green|blue|pink)$").is_match(s)
}

pub fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
pub fn day(at: i64) -> String {
    if at == 0 { return String::new() }
    chrono::DateTime::from_timestamp_millis(at).map(|d| d.format("%Y-%m-%d").to_string()).unwrap_or_default()
}
pub fn uuid() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub fn home() -> PathBuf {
    std::env::home_dir().unwrap_or_default()
}
/// Where Claude Code keeps its settings and chats.
pub fn claude_home() -> PathBuf {
    std::env::var_os("CLAUDE_CONFIG_DIR").filter(|s| !s.is_empty()).map(PathBuf::from).unwrap_or_else(|| home().join(".claude"))
}
/// "~" and "~/x" as a full path.
pub fn untilde(s: &str) -> PathBuf {
    match s.strip_prefix('~') {
        Some("") => home(),
        Some(rest) if rest.starts_with(['/', '\\']) => home().join(rest.trim_start_matches(['/', '\\'])),
        _ => PathBuf::from(s),
    }
}
/// Joins paths and takes out "." and "..", without looking at the disk.
pub fn resolve(base: &Path, file: impl AsRef<Path>) -> PathBuf {
    normal(&base.join(file))
}
pub fn normal(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => match out.components().next_back() {
                Some(Component::Normal(_)) => { out.pop(); }
                Some(Component::RootDir | Component::Prefix(_)) => {}
                _ => out.push(".."),
            },
            c => out.push(c),
        }
    }
    out
}
pub fn show(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// Writes next to the file and then moves it there, so a crash never leaves half a file.
pub fn write_whole(file: &Path, data: &[u8]) -> std::io::Result<()> {
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".tmp");
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, file)
}

/* JSON from other programs, where anything may be missing */

pub fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
pub fn some(v: &Value, k: &str) -> Option<String> {
    v[k].as_str().map(str::to_string)
}
pub fn n(v: &Value, k: &str) -> u64 {
    v[k].as_u64().or_else(|| v[k].as_f64().map(|x| x.max(0.0) as u64)).unwrap_or(0)
}
pub fn list<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v[k].as_array().map(Vec::as_slice).unwrap_or(&[])
}
pub fn yes(v: &Value, k: &str) -> bool {
    match &v[k] {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        _ => true,
    }
}
pub fn strings(v: &Value) -> Vec<String> {
    match v {
        Value::Array(a) => a.iter().map(|x| x.as_str().map(str::to_string).unwrap_or_else(|| x.to_string())).collect(),
        Value::Null => vec![],
        Value::String(s) => vec![s.clone()],
        x => vec![x.to_string()],
    }
}
pub fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default()
}

/* addresses */

pub fn unescape(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let (mut out, mut i) = (Vec::with_capacity(b.len()), 0);
    while i < b.len() {
        if b[i] == b'%' {
            out.push(u8::from_str_radix(s.get(i + 1..i + 3)?, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}
pub fn escape(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.!~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}
pub fn query(q: &str, k: &str) -> Option<String> {
    q.split('&').filter(|p| !p.is_empty()).find_map(|p| {
        let (name, value) = p.split_once('=').unwrap_or((p, ""));
        (name == k).then(|| { let v = value.replace('+', " "); unescape(&v).unwrap_or(v) })
    })
}
