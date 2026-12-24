//! What the guide may know about the projects that chats work in: which worktrees are not merged yet, and their files.
//! Only reads. Files that git ignores and files that usually hold secrets are left out everywhere.
use crate::trees::{self, Failed, git, split0};
use crate::util::*;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

/// Does not get in the way of git at work elsewhere.
fn run(dir: &Path, args: &[&str]) -> Result<Vec<u8>, Failed> { git(dir, &[&["--no-optional-locks"], args].concat()) }
fn say(dir: &Path, args: &[&str]) -> Result<String, Failed> { run(dir, args).map(|b| String::from_utf8_lossy(&b).trim().to_string()) }
fn ask(dir: &Path, args: &[&str]) -> String { say(dir, args).unwrap_or_default() }
fn secret(f: &str) -> bool {
    f.split(['/', '\\']).any(|s| re!(r"(?i)^(\.env(\..+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)|credentials|(credentials|secrets?)\.(json|ya?ml|toml|ini)|\.ssh|\.aws|\.gnupg)$|\.(pem|key|p12|pfx|keystore|jks|kdbx)$").is_match(s)
        && !re!(r"(?i)\.(example|sample|template)$").is_match(s))
}
const OURS: [&str; 2] = [".", ":(exclude).claude/worktrees"];

/* worktrees */

#[derive(Clone)]
struct Base { name: String, reference: String }
/// What branches are merged into: the project's main branch here, and the one on its server as of the last fetch.
fn bases_of(main: &trees::Copy) -> Vec<Base> {
    let remote = ask(&main.root, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    let has = |r: &str| !ask(&main.root, &["rev-parse", "--verify", "-q", &format!("{r}^{{commit}}")]).is_empty();
    let mut out = vec![];
    for name in [remote.trim_start_matches("origin/"), "main", "master", "trunk", main.branch.as_deref().unwrap_or("")] {
        if name.is_empty() { continue }
        for (name, reference) in [(name.to_string(), format!("refs/heads/{name}")), (format!("origin/{name}"), format!("refs/remotes/origin/{name}"))] { if has(&reference) { out.push(Base { name, reference }); } }
        if !out.is_empty() { break }
    }
    out
}

#[derive(Clone, Default)]
pub struct Tree {
    pub root: PathBuf, pub branch: Option<String>, pub main: bool, pub base: Option<String>, pub changes: usize, pub last: String,
    pub ahead: u64, pub behind: u64, pub merged: Option<bool>, /// Files that would conflict. An empty list = it would not.
    pub conflicts: Option<Vec<String>>, pub clash: bool, pub error: Option<String>,
}
/// Tries the merge without touching any folder. If it would change nothing the work is in there already, also when it was
/// squashed into one commit or picked over, which the history alone does not tell.
fn compare(t: &Tree, base: &Base) -> Result<Tree, Failed> {
    let (root, r) = (&t.root, base.reference.as_str());
    let count = |range: String| say(root, &["rev-list", "--count", &range]).map(|s| s.parse().unwrap_or(0));
    let mut out = Tree { base: Some(base.name.clone()), ahead: count(format!("{r}..HEAD"))?, ..t.clone() };
    if out.ahead == 0 { out.merged = Some(true); return Ok(out) }
    out.behind = count(format!("HEAD..{r}"))?;
    let tree = ask(root, &["rev-parse", &format!("{r}^{{tree}}")]);
    match say(root, &["merge-tree", "--write-tree", r, "HEAD"]) {
        Ok(s) => out.merged = Some(s.lines().next() == Some(tree.as_str())),
        Err(e) => {
            (out.merged, out.clash) = (Some(false), true);
            if e.code == Some(1) && let Err(e) = run(root, &["merge-tree", "--write-tree", "--name-only", "--no-messages", r, "HEAD"]) {
                let mut seen = HashSet::new();
                out.conflicts = Some(String::from_utf8_lossy(&e.out).trim().lines().skip(1).filter(|f| seen.insert(f.to_string())).map(str::to_string).collect());
            }
        }
    }
    Ok(out)
}

/// Every copy of the project a folder is in.
pub fn worktrees(folder: &Path) -> Result<Vec<Tree>, Failed> {
    let list = trees::list(folder)?;
    let Some(first) = list.first() else { return Ok(vec![]) };
    let bases = bases_of(first);
    let look = |i: usize, c: &trees::Copy| {
        let t = Tree { root: c.root.clone(), branch: c.branch.clone(), main: i == 0, base: bases.first().map(|b| b.name.clone()), changes: trees::changes(&c.root).unwrap_or(0), last: ask(&c.root, &["log", "-1", "--format=%cs %s"]), ..Default::default() };
        if bases.is_empty() || c.branch.as_deref() == Some(&bases[0].name) { return t }
        match bases.iter().map(|b| compare(&t, b)).collect::<Result<Vec<_>, _>>() {
            Ok(all) => all.iter().find(|x| x.merged == Some(true)).unwrap_or(&all[0]).clone(),
            Err(e) => Tree { error: Some(e.text), ..t },
        }
    };
    Ok(std::thread::scope(|s| list.iter().enumerate().map(|(i, c)| { let look = &look; s.spawn(move || look(i, c)) }).collect::<Vec<_>>().into_iter().map(|h| h.join().unwrap()).collect()))
}

/// The work in one worktree since it left the main branch: its commits, changed files, and the change to one file.
pub fn changes(root: &Path, file: Option<&str>) -> Result<String, String> {
    let bad = |e: Failed| e.text;
    let base = trees::list(root).map_err(bad)?.first().and_then(|m| bases_of(m).into_iter().next());
    let from = base.as_ref().map(|b| ask(root, &["merge-base", &b.reference, "HEAD"])).filter(|s| !s.is_empty()).unwrap_or_else(|| "HEAD".into());
    let fresh: Vec<String> = split0(&run(root, &[&["ls-files", "--others", "--exclude-standard", "-z", "--"], &OURS[..]].concat()).map_err(bad)?).into_iter().filter(|f| !secret(f)).collect();
    let diff = |args: &[&str]| run(root, &[&["diff", "--no-ext-diff", "--no-textconv", "--no-renames"], args].concat());
    let changed: Vec<String> = split0(&diff(&[&["--name-only", "-z", &from, "--"], &OURS[..]].concat()).map_err(bad)?).into_iter().filter(|f| !secret(f)).collect();
    if let Some(file) = file.filter(|f| !f.is_empty()) {
        let file = show(&normal(Path::new(file)));
        if fresh.contains(&file) { return Ok("New file, not committed. Read it with read_file.".into()) }
        if !changed.contains(&file) { return Err(format!("{file} is not among the changed files.")) }
        return diff(&[&from, "--", &format!(":(literal){file}")]).map(|b| String::from_utf8_lossy(&b).into_owned()).map_err(bad);
    }
    let commits = ask(root, &["log", "-40", "--format=%h %cs %s", &format!("{from}..HEAD")]);
    let pending: HashSet<String> = split0(&diff(&[&["--name-only", "-z", "HEAD", "--"], &OURS[..]].concat()).map_err(bad)?).into_iter().collect();
    let size: HashMap<String, String> = split0(&diff(&[&["--numstat", "-z", &from, "--"], &OURS[..]].concat()).map_err(bad)?).iter().filter_map(|l| {
        let mut p = l.splitn(3, '\t');
        let (add, del, f) = (p.next()?, p.next()?, p.next()?);
        Some((f.to_string(), if add == "-" { "binary".into() } else { format!("+{add} -{del}") }))
    }).collect();
    let files: Vec<String> = changed.iter().map(|f| format!("{f} ({}{})", size.get(f).map(String::as_str).unwrap_or("changed"), if pending.contains(f) { ", some of it not committed" } else { "" }))
        .chain(fresh.iter().map(|f| format!("{f} (new, not committed)"))).collect();
    let or = |s: String| if s.is_empty() { "none".into() } else { s };
    Ok(format!("Compared with where it left {}.\nCommits:\n{}\n\nChanged files:\n{}", base.map(|b| b.name).unwrap_or("its last commit".into()), or(commits), or(files.join("\n"))))
}

/* files */

const MOST: usize = 20000;
const BIG: u64 = 1_000_000;
fn files_in(root: &Path) -> Result<Vec<String>, String> {
    if trees::at(root).repo.is_some() {
        let mut seen = HashSet::new();
        return Ok(split0(&run(root, &[&["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--"], &OURS[..]].concat()).map_err(|e| e.text)?).into_iter().filter(|f| !secret(f) && seen.insert(f.clone())).collect());
    }
    // Not a git project: look around, but not in hidden folders or packages.
    let (mut out, mut left) = (vec![], std::collections::VecDeque::from([PathBuf::new()]));
    while let Some(dir) = left.pop_front() {
        if out.len() >= MOST { break }
        for e in std::fs::read_dir(root.join(&dir)).into_iter().flatten().flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let f = dir.join(&name);
            if name.starts_with('.') || name == "node_modules" || secret(&show(&f)) { continue }
            match e.file_type() { Ok(t) if t.is_dir() => left.push_back(f), Ok(t) if t.is_file() => out.push(show(&f)), _ => {} }
        }
    }
    Ok(out)
}
/// The text of a file, or nothing if it is not one to read: too large, not text, or a link that leads out of the folder.
fn text_of(root: &Path, file: &str) -> Option<String> {
    let (at, top) = (trees::real(&root.join(file))?, trees::real(root)?);
    if secret(&show(at.strip_prefix(&top).ok()?)) { return None }
    let m = at.metadata().ok().filter(|m| m.is_file() && m.len() <= BIG)?;
    let _ = m;
    let t = String::from_utf8_lossy(&std::fs::read(at).ok()?).into_owned();
    (!t.contains('\0')).then_some(t)
}
pub struct Hit { pub file: String, pub lines: Vec<String> }
pub struct Finds { pub list: Vec<String>, pub hits: Option<Vec<Hit>>, pub total: usize }
pub fn find_files(root: &Path, name: Option<&str>, words: &[String]) -> Result<Finds, String> {
    let mut list = files_in(root)?;
    let total = list.len();
    if let Some(want) = name.filter(|n| !n.is_empty()).map(str::to_lowercase) { list.retain(|f| f.to_lowercase().contains(&want)); }
    let want: Vec<String> = words.iter().map(|w| w.to_lowercase()).filter(|w| !w.is_empty()).collect();
    if words.is_empty() { return Ok(Finds { list, hits: None, total }) }
    let mut hits = vec![];
    for file in list.iter().take(MOST) {
        if hits.len() >= 100 { break }
        let Some(text) = text_of(root, file) else { continue };
        let lines: Vec<String> = text.split('\n').enumerate().filter(|(_, l)| { let l = l.to_lowercase(); want.iter().any(|w| l.contains(w)) }).map(|(n, l)| format!("{}: {}", n + 1, clip(l.trim(), 200))).collect();
        if !lines.is_empty() { hits.push(Hit { file: file.clone(), lines }); }
    }
    Ok(Finds { list, hits: Some(hits), total })
}
pub fn read_file(root: &Path, file: &str) -> Result<String, String> {
    let p = Path::new(file);
    let file = show(&normal(if p.is_absolute() { p.strip_prefix(root).unwrap_or(p) } else { p }));
    if !files_in(root)?.contains(&file) { return Err(format!("There is no {file} here that you may read. Files that git ignores or that may hold secrets are left out.")) }
    text_of(root, &file).ok_or_else(|| format!("{file} is not a text file, or is too large."))
}
