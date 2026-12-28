//! Bluetree's server: serves the page, keeps the maps, and runs every prompt through the Claude Code CLI or OpenAI's
//! Codex, as they are signed in on this computer. `main.rs` runs it on its own, the desktop app has it inside.
//!
//! How separate contexts work: every reply is saved by Claude Code as its own session. The next prompt resumes the
//! session of the turn it follows with --fork-session, which copies that history into a new session. So each turn is a
//! snapshot that any number of branches can start from, and branches never see each other. Codex works the same way with
//! its threads, see codex.rs.
mod actions;
mod bring;
mod claude;
mod codex;
mod combine;
mod commands;
mod context;
mod files;
mod guide;
mod http;
mod keys;
mod model;
mod notes;
mod ollama;
mod phone;
mod proc;
mod project;
mod run;
mod sessions;
mod shelf;
mod shells;
mod state;
mod teleport;
mod trees;
mod util;

pub use state::{App, Config, Shared};
use std::path::PathBuf;
use std::time::Duration;

/// Where the maps are kept. A build for development has its own folder, so trying things out never touches the maps in use.
pub fn data_folder() -> PathBuf {
    if let Some(d) = std::env::var_os("IDEA_FLOW_DATA").filter(|d| !d.is_empty()) { return d.into() }
    let name = if cfg!(debug_assertions) { "Bluetree Dev" } else { "Bluetree" };
    let base = if cfg!(target_os = "macos") { util::home().join("Library/Application Support") }
        else if cfg!(windows) { std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| util::home().join("AppData/Roaming")) }
        else { std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|| util::home().join(".local/share")) };
    base.join(name)
}
/// The program that runs Claude Code.
pub fn claude_program() -> String { std::env::var("CLAUDE_BIN").ok().filter(|c| !c.is_empty()).unwrap_or_else(|| "claude".into()) }

/// Starts serving on a port of this computer, or on any free one with 0. Runs on the current tokio runtime until the program ends.
pub async fn start(config: Config, port: u16) -> Result<Shared, String> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.map_err(|e| if e.kind() == std::io::ErrorKind::AddrInUse { format!("Port {port} is busy. Try --port {}", port.saturating_add(1)) } else { e.to_string() })?;
    let app = App::open(config)?;
    let _ = app.port.set(listener.local_addr().map_err(|e| e.to_string())?.port());
    phone::resume(&app).await;
    let (web, clock) = (app.clone(), app.clone());
    let routes = axum::Router::new().fallback(move |req| http::serve(web.clone(), req));
    tokio::spawn(async move { if let Err(e) = axum::serve(listener, routes).await { eprintln!("The server stopped: {e}"); } });
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(240)).await;
            http::look_up_usage(&clock, &mut clock.state.lock());
        }
    });
    Ok(app)
}
