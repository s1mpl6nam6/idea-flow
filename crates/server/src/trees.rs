//! Git worktrees: extra copies of a project's folder, each with its own branch checked out, so chats can work on
//! different branches at the same time.
use crate::util::*;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

fn read(file: &Path) -> String { std::fs::read_to_string(file).unwrap_or_default().trim().to_string() }
pub fn real(p: &Path) -> Option<PathBuf> { std::fs::canonicalize(p).ok() }

#[derive(Clone, Default, PartialEq)]
pub struct Where { pub root: PathBuf, pub repo: Option<PathBuf>, pub branch: Option<String> }

/// What is checked out in a folder. root = the top of that copy of the project, repo = what all copies of the same project
/// share. Reads git's files directly, since this runs after every step Claude takes.
pub fn at(folder: impl AsRef<Path>) -> Where {
    let Some(start) = real(folder.as_ref()) else { return Where { root: folder.as_ref().into(), ..Default::default() } };
    for dir in start.ancestors() {
        let dot = dir.join(".git");
        if !dot.exists() { continue }
        let link = dot.is_file().then(|| read(&dot)).and_then(|s| s.strip_prefix("gitdir: ").map(|l| l.lines().next().unwrap_or("").to_string()));
        let own = link.map(|l| resolve(dir, l)).unwrap_or(dot);
        let shared = read(&own.join("commondir"));
        let repo = real(&if shared.is_empty() { own.clone() } else { resolve(&own, shared) });
        let branch = read(&own.join("HEAD")).strip_prefix("ref: refs/heads/").map(str::to_string);
        return Where { root: dir.into(), repo, branch };
    }
    Where { root: start, ..Default::default() }
}

/// code = how git ended, out = what it had written by then.
pub struct Failed { pub text: String, pub code: Option<i32>, pub out: Vec<u8> }
impl std::fmt::Display for Failed { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str(&self.text) } }

pub fn git_with(dir: &Path, args: &[&str], input: Option<Vec<u8>>) -> Result<Vec<u8>, Failed> {
    let fail = |e: std::io::Error| Failed { text: e.to_string(), code: None, out: vec![] };
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(dir).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    crate::proc::hide_window(&mut cmd);
    let mut child = cmd.spawn().map_err(fail)?;
    let mut stdin = child.stdin.take();
    let writer = std::thread::spawn(move || if let (Some(pipe), Some(data)) = (&mut stdin, input) { let _ = pipe.write_all(&data); });
    let done = child.wait_with_output().map_err(fail)?;
    let _ = writer.join();
    if done.status.success() { return Ok(done.stdout) }
    let err = String::from_utf8_lossy(&done.stderr);
    let last = err.trim().lines().last().unwrap_or("");
    let last = last.strip_prefix("fatal: ").or_else(|| last.strip_prefix("error: ")).unwrap_or(last);
    Err(Failed { text: if last.is_empty() { "Git did not work.".into() } else { last.into() }, code: done.status.code(), out: done.stdout })
}
pub fn git(dir: &Path, args: &[&str]) -> Result<Vec<u8>, Failed> { git_with(dir, args, None) }

const INSIDE: &str = ".claude/worktrees";
const SKIP: [&str; 3] = ["--", ".", ":(exclude).claude/worktrees"];
pub fn split0(b: &[u8]) -> Vec<String> { b.split(|c| *c == 0).filter(|s| !s.is_empty()).map(|s| String::from_utf8_lossy(s).into_owned()).collect() }

#[derive(Clone)]
pub struct Copy { pub folder: PathBuf, pub root: PathBuf, pub branch: Option<String> }

/// Every copy of the project that `folder` is in, the main one first.
pub fn list(folder: &Path) -> Result<Vec<Copy>, Failed> {
    let here = at(folder);
    if here.repo.is_none() { return Ok(vec![]) }
    // A chat may work in a folder within the project.
    let inside = real(folder).and_then(|f| f.strip_prefix(&here.root).map(Path::to_path_buf).ok()).unwrap_or_default();
    let out = git(folder, &["worktree", "list", "--porcelain"])?;
    Ok(String::from_utf8_lossy(&out).trim().split("\n\n").filter_map(|entry| {
        let root = PathBuf::from(entry.lines().next()?.strip_prefix("worktree ")?);
        if entry.lines().any(|l| l == "bare") || !root.exists() { return None }
        let (same, w) = (if inside.as_os_str().is_empty() { root.clone() } else { root.join(&inside) }, at(&root));
        Some(Copy { folder: if same.exists() { same } else { root }, root: w.root, branch: w.branch })
    }).collect())
}

/// How many files have changes that are not committed.
pub fn changes(folder: &Path) -> Result<usize, Failed> {
    let w = at(folder);
    if w.repo.is_none() { return Ok(0) }
    let mut args = vec!["status", "--porcelain", "-uall", "--no-renames", "-z"];
    args.extend(SKIP);
    Ok(split0(&git(&w.root, &args)?).len())
}

fn main_root(folder: &Path) -> Result<PathBuf, Failed> {
    list(folder)?.into_iter().next().map(|c| c.root).ok_or(Failed { text: "This folder is not in a git project.".into(), code: None, out: vec![] })
}

/// Has git ignore the folder that worktrees are kept in, on this computer only. Without this, "git add" in the main
/// folder would pick them up.
pub fn hide(folder: &Path) -> Result<(), Failed> {
    let (root, Some(repo)) = (main_root(folder)?, at(folder).repo) else { return Ok(()) };
    if git(&root, &["check-ignore", "-q", ".claude/worktrees/x"]).is_ok() { return Ok(()) }
    let file = repo.join("info/exclude");
    let (had, line) = (read(&file), format!("{INSIDE}/"));
    if had.lines().any(|l| l == line) { return Ok(()) }
    std::fs::create_dir_all(repo.join("info")).and_then(|_| std::fs::write(&file, format!("{had}{}{line}\n", if had.is_empty() { "" } else { "\n" })))
        .map_err(|e| Failed { text: e.to_string(), code: None, out: vec![] })
}

fn copy_over(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(up) = to.parent() { std::fs::create_dir_all(up)?; }
    let meta = std::fs::symlink_metadata(from)?;
    #[cfg(unix)]
    if meta.is_symlink() { return std::os::unix::fs::symlink(std::fs::read_link(from)?, to) }
    if meta.is_dir() {
        std::fs::create_dir_all(to)?;
        for e in std::fs::read_dir(from)? { let e = e?; copy_over(&e.path(), &to.join(e.file_name()))?; }
        return Ok(());
    }
    std::fs::copy(from, to).map(|_| ())
}

/// Makes a worktree next to the ones Claude Code makes itself. It gets a new branch that starts at what `from` has
/// checked out, or with `existing` a branch there already is. `copy` brings along changes that are not committed.
pub fn add(from: &Path, branch: &str, existing: bool, copy: bool) -> Result<PathBuf, Failed> {
    let fail = |text: String| Failed { text, code: None, out: vec![] };
    let (here, root) = (at(from), main_root(from)?);
    let made = root.join(INSIDE).join(branch.replace('/', "-"));
    git(&root, &["check-ref-format", "--branch", branch]).map_err(|_| fail("Git does not allow that as a branch name.".into()))?;
    if made.exists() { return Err(fail(format!("There is already a folder {}.", made.display()))) }
    hide(from)?;
    let to = show(&made);
    git(&here.root, &if existing { vec!["worktree", "add", &to, branch] } else { vec!["worktree", "add", "-b", branch, &to, "HEAD"] })?;
    if copy {
        let mut args = vec!["diff", "--binary", "HEAD"];
        args.extend(SKIP);
        let diff = git(&here.root, &args)?;
        if !diff.is_empty() { git_with(&made, &["apply", "--whitespace=nowarn"], Some(diff))?; }
        let mut args = vec!["ls-files", "--others", "--exclude-standard", "-z"];
        args.extend(SKIP);
        for f in split0(&git(&here.root, &args)?) { copy_over(&here.root.join(&f), &made.join(&f)).map_err(|e| fail(e.to_string()))?; }
    }
    let same = real(from).and_then(|f| f.strip_prefix(&here.root).map(|p| if p.as_os_str().is_empty() { made.clone() } else { made.join(p) }).ok());
    Ok(same.filter(|p| p.exists()).unwrap_or(made))
}

/// Undoes `add`. Git refuses when that would lose anything: changed files, or commits that are nowhere else.
pub fn remove(from: &Path, folder: &Path) -> Result<(), Failed> { git(from, &["worktree", "remove", &show(&at(folder).root)]).map(|_| ()) }
pub fn drop_branch(from: &Path, branch: &str) -> Result<(), Failed> { git(from, &["branch", "-d", branch]).map(|_| ()) }
