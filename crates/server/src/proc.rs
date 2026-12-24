//! Runs other programs and talks to them in lines.
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

/// Changes to the environment a program gets.
#[derive(Clone, Default)]
pub struct Env { pub without: Vec<&'static str>, pub with: Vec<(String, String)> }

pub enum Out { Line(String), Err(String), End }

/// A running program. Dropping it closes its input, but does not stop it.
pub struct Proc { input: Option<UnboundedSender<String>>, kill: UnboundedSender<()> }
impl Proc {
    pub fn send(&self, v: &serde_json::Value) { if let Some(i) = &self.input { let _ = i.send(format!("{v}\n")); } }
    pub fn end(&mut self) { self.input = None; }
    pub fn kill(&self) { let _ = self.kill.send(()); }
    pub fn killer(&self) -> UnboundedSender<()> { self.kill.clone() }
}

static LIVE: parking_lot::Mutex<Vec<u32>> = parking_lot::Mutex::new(Vec::new());
/// Counts a program as running for as long as this is kept.
pub struct Live(Option<u32>);
pub fn live(child: &tokio::process::Child) -> Live { LIVE.lock().extend(child.id()); Live(child.id()) }
impl Drop for Live { fn drop(&mut self) { LIVE.lock().retain(|p| Some(*p) != self.0); } }
/// Asks everything that still runs to end. For when this program ends too, so it does not wait.
pub fn end_all() {
    for pid in LIVE.lock().drain(..) {
        #[cfg(unix)]
        unsafe { libc::kill(pid as i32, libc::SIGTERM); }
        #[cfg(not(unix))]
        { let mut c = std::process::Command::new("taskkill"); c.args(["/T", "/F", "/PID", &pid.to_string()]); hide_window(&mut c); let _ = c.status(); }
    }
}

/// On Windows a program started from a windowed app would open a console.
pub fn hide_window(_cmd: &mut std::process::Command) {
    #[cfg(windows)]
    { use std::os::windows::process::CommandExt; _cmd.creation_flags(0x0800_0000); }
}

/// Asks a program to end, as closing a terminal does.
pub fn terminate(child: &mut tokio::process::Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() { unsafe { libc::kill(pid as i32, libc::SIGTERM); } }
    #[cfg(not(unix))]
    { let _ = child.start_kill(); }
}

pub fn command(program: &str, args: &[String], cwd: &Path, env: &Env) -> tokio::process::Command {
    let mut cmd = std::process::Command::new(program);
    cmd.args(args).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for k in &env.without { cmd.env_remove(k); }
    cmd.envs(env.with.iter().map(|(k, v)| (k, v)));
    hide_window(&mut cmd);
    cmd.into()
}

/// Starts a program. What it says arrives in order per stream, then `End` once it has ended and said everything.
pub fn spawn(program: &str, args: &[String], cwd: &Path, env: &Env) -> std::io::Result<(Proc, UnboundedReceiver<Out>)> {
    let mut child = command(program, args, cwd, env).spawn()?;
    let alive = live(&child);
    let (mut stdin, stdout, mut stderr) = (child.stdin.take().unwrap(), child.stdout.take().unwrap(), child.stderr.take().unwrap());
    let (input, mut lines) = unbounded_channel::<String>();
    let (kill, mut killed) = unbounded_channel::<()>();
    let (tx, rx) = unbounded_channel();
    tokio::spawn(async move {
        while let Some(l) = lines.recv().await { if stdin.write_all(l.as_bytes()).await.is_err() { break } }
    });
    let said = tx.clone();
    let out = tokio::spawn(async move {
        let (mut r, mut buf) = (BufReader::new(stdout), Vec::new());
        while matches!(r.read_until(b'\n', &mut buf).await, Ok(n) if n > 0) {
            let l = String::from_utf8_lossy(&buf);
            if !l.trim().is_empty() { let _ = said.send(Out::Line(l.trim_end_matches(['\n', '\r']).to_string())); }
            buf.clear();
        }
    });
    let said = tx.clone();
    let err = tokio::spawn(async move {
        let mut buf = [0u8; 8192];
        while let Ok(n) = stderr.read(&mut buf).await {
            if n == 0 { break }
            let _ = said.send(Out::Err(String::from_utf8_lossy(&buf[..n]).into_owned()));
        }
    });
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = child.wait() => break,
                k = killed.recv() => match k { Some(()) => terminate(&mut child), None => { let _ = child.wait().await; break } },
            }
        }
        drop(alive);
        let _ = tokio::join!(out, err);
        let _ = tx.send(Out::End);
    });
    Ok((Proc { input: Some(input), kill }, rx))
}
