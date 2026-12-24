//! Runs the server on its own, for a browser:
//!
//!   bluetree-server [folder] [--port 4141] [--data folder] [--allow-skip-permissions] [-- extra claude flags]
use bluetree_server::{Config, claude_program, data_folder, start};
use std::path::PathBuf;

fn fail(why: &str) -> ! { eprintln!("{why}"); std::process::exit(1) }

#[tokio::main]
async fn main() {
    let (mut port, mut data, mut skip, mut folder, mut extra) = (4141, data_folder(), false, None, vec![]);
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--" => { extra = args.by_ref().collect(); }
            "--port" => port = args.next().and_then(|p| p.parse().ok()).unwrap_or_else(|| fail("--port needs a number.")),
            "--data" => data = args.next().map(PathBuf::from).unwrap_or_else(|| fail("--data needs a folder.")),
            "--allow-skip-permissions" => skip = true,
            a if a.starts_with("--") => fail(&format!("Unknown option {a}")),
            _ => folder = Some(PathBuf::from(a)),
        }
    }
    let here = std::env::current_dir().unwrap_or_default();
    let folder = std::path::absolute(folder.unwrap_or(here)).unwrap_or_default();
    if !folder.exists() { fail(&format!("No such folder: {}", folder.display())) }
    let data = std::path::absolute(&data).unwrap_or(data);
    let config = Config { folder: folder.clone(), data: data.clone(), skip, extra, claude: claude_program() };
    let app = start(config, port).await.unwrap_or_else(|e| fail(&e));
    println!("Bluetree is at http://localhost:{}", app.port.get().unwrap());
    println!("Folder: {}\nData: {}", folder.display(), data.display());
    stopped().await;
    app.shutdown();
    std::process::exit(0);
}

async fn stopped() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let (mut int, mut term) = (signal(SignalKind::interrupt()).unwrap(), signal(SignalKind::terminate()).unwrap());
        tokio::select! { _ = int.recv() => {}, _ = term.recv() => {} }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}
