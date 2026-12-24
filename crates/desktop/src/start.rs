//! What has to be in place before the window opens: the programs the server runs, and the maps.
use crate::{DEV, NAME};
use bluetree_server::{Config, Shared, claude_program, data_folder};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

/// An app opened from the Finder or the Dock does not get the PATH (the list of folders with programs) that a terminal has. So the
/// person's own shell is asked for it. Claude Code, Codex and MCP servers are found with it.
pub fn find_programs() {
    #[cfg(unix)]
    {
        let now = std::env::var("PATH").unwrap_or_default();
        // A terminal sets TERM, and then PATH is right already.
        let asked = if std::env::var_os("TERM").is_none() { ask_shell() } else { None };
        let home = std::env::home_dir().unwrap_or_default();
        let known = [home.join(".cargo/bin"), home.join(".local/bin"), home.join(".claude/local"), "/opt/homebrew/bin".into(), "/usr/local/bin".into()];
        let mut all: Vec<PathBuf> = vec![];
        for p in asked.iter().flat_map(std::env::split_paths).chain(std::env::split_paths(&now)).chain(known) { if !p.as_os_str().is_empty() && !all.contains(&p) { all.push(p); } }
        // Nothing else runs yet that could read it at the same time.
        if let Ok(p) = std::env::join_paths(all) { unsafe { std::env::set_var("PATH", p); } }
    }
}
#[cfg(unix)]
fn ask_shell() -> Option<String> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;
    let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/zsh".into());
    // Marks around it, since start-up files may print things too. In a group of its own, so all of it can be ended.
    let mut child = Command::new(shell).args(["-ilc", "printf '<<<%s>>>' \"$(printenv PATH)\""]).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).process_group(0).spawn().ok()?;
    let (pid, mut out) = (child.id() as i32, child.stdout.take()?);
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let (mut said, mut buf) = (vec![], [0u8; 4096]);
        while let Ok(n) = out.read(&mut buf) {
            said.extend_from_slice(&buf[..n]);
            let text = String::from_utf8_lossy(&said);
            let found = text.rsplit_once("<<<").and_then(|(_, t)| t.split_once(">>>")).map(|(p, _)| p.to_string());
            if found.is_some() || n == 0 { let _ = tx.send(found); return }
        }
    });
    let found = rx.recv_timeout(Duration::from_secs(5)).ok().flatten();
    unsafe { libc::killpg(pid, libc::SIGKILL); }
    let _ = child.wait();
    found.filter(|p| !p.is_empty())
}

pub fn claude_missing() -> Option<String> {
    let c = claude_program();
    let there = if c.contains(['/', '\\']) { Path::new(&c).exists() } else {
        std::env::var_os("PATH").is_some_and(|p| std::env::split_paths(&p).any(|d| ["", ".exe", ".cmd"].iter().any(|x| d.join(format!("{c}{x}")).is_file())))
    };
    (!there).then(|| "Bluetree runs your chats through Claude Code, and could not find it. Install it from code.claude.com, run \"claude\" once in a terminal to sign in, then open Bluetree again. Your maps can be read without it.".into())
}

pub async fn server(app: &AppHandle) -> Result<Shared, String> {
    let data = data_folder();
    if empty(&data) {
        let (handle, to) = (app.clone(), data.clone());
        tauri::async_runtime::spawn_blocking(move || bring(&handle, &to)).await.map_err(|e| e.to_string())??;
    }
    let skip = std::env::args().any(|a| a == "--allow-skip-permissions");
    // Any free port. The page finds its settings in the data folder, so it does not need the same one each time.
    bluetree_server::start(Config { folder: std::env::home_dir().unwrap_or_default(), data, skip, extra: vec![], claude: claude_program() }, 0).await
}

fn maps_in(dir: &Path) -> usize {
    std::fs::read_dir(dir).map(|d| d.flatten().filter(|e| e.path().extension().is_some_and(|x| x == "json") && std::fs::read_to_string(e.path()).is_ok_and(|s| s.contains("\"nodes\""))).count()).unwrap_or(0)
}
/// Nothing was ever saved there.
fn empty(data: &Path) -> bool { !data.join("sessions.txt").exists() && !data.join(".lock").exists() && maps_in(data) == 0 }

/// The first time, maps from the version that ran in a browser can come along. They are copied, and the old ones stay.
fn bring(app: &AppHandle, to: &Path) -> Result<(), String> {
    let from_browser = if DEV { "Copy maps from another data folder, such as the one of the installed app?" } else { "Did you use Bluetree in a browser before? Quit that server, then choose its \"data\" folder. Your maps are copied, and the old ones stay where they are." };
    loop {
        if !app.dialog().message(from_browser).title(format!("Welcome to {NAME}")).buttons(MessageDialogButtons::OkCancelCustom("Choose folder…".into(), "Start empty".into())).blocking_show() { return Ok(()) }
        let Some(from) = app.dialog().file().set_title("Choose the data folder").blocking_pick_folder().and_then(|f| f.into_path().ok()) else { continue };
        let from = if maps_in(&from) == 0 && maps_in(&from.join("data")) > 0 { from.join("data") } else { from };
        if maps_in(&from) == 0 { app.dialog().message(format!("There are no maps in {}.", from.display())).title(NAME).blocking_show(); continue }
        // Under another name until all of it is there, so a copy that is cut off is not taken for the maps.
        let part = to.with_extension("copying");
        let _ = std::fs::remove_dir_all(&part);
        copy(&from, &part).and_then(|_| { let _ = std::fs::remove_dir(to); std::fs::rename(&part, to) }).map_err(|e| format!("Could not copy the maps: {e}"))?;
        return Ok(());
    }
}
fn copy(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let (name, kind) = (e.file_name(), e.file_type()?);
        if name == ".lock" || name == ".phone-access" || name.to_string_lossy().ends_with(".tmp") { continue }
        if kind.is_dir() { copy(&e.path(), &to.join(name))?; } else if kind.is_file() { std::fs::copy(e.path(), to.join(name))?; }
    }
    Ok(())
}

/// Keeps the computer from going to sleep by itself while chats work. The screen may still turn off.
#[derive(Default)]
pub struct Awake(Option<Child>);
impl Awake {
    pub fn set(&mut self, on: bool) {
        if on == self.0.is_some() { return }
        if let Some(mut c) = self.0.take() { let _ = c.kill(); let _ = c.wait(); return }
        // Ends by itself when this app does.
        if cfg!(target_os = "macos") { self.0 = Command::new("/usr/bin/caffeinate").args(["-i", "-w", &std::process::id().to_string()]).stdin(Stdio::null()).spawn().ok(); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn old_maps_are_copied_whole() {
        let dir = std::env::temp_dir().join(format!("bluetree-copy-{}", std::process::id()));
        let (from, to) = (dir.join("from"), dir.join("to"));
        std::fs::create_dir_all(from.join("files/m/f")).unwrap();
        for (f, s) in [("m.json", r#"{"id":"m","nodes":[]}"#), ("other.json", "{}"), ("files/m/f/a.png", "png"), (".lock", ""), ("m.json.tmp", "half")] { std::fs::write(from.join(f), s).unwrap(); }
        assert!(!empty(&from) && empty(&to));
        copy(&from, &to).unwrap();
        assert_eq!(maps_in(&to), 1);
        assert_eq!(std::fs::read_to_string(to.join("files/m/f/a.png")).unwrap(), "png");
        assert!(!to.join(".lock").exists() && !to.join("m.json.tmp").exists() && from.join("m.json").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
