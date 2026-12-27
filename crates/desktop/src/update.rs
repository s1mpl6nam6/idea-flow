//! Local macOS updates. Build a committed snapshot, then hand off the bundle swap
//! to a second process once the running app has saved its work and exited.
use crate::{DEV, Shared};
use std::ffi::CString;
use std::fs::{self, File};
use std::io;
use std::os::unix::{ffi::OsStrExt, fs::DirBuilderExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, menu::MenuItem};
use tauri_plugin_dialog::{
    DialogExt, MessageDialogBuilder, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};

const APP: &str = "/Applications/Bluetree.app";
const PREVIOUS: &str = "/Applications/.Bluetree Previous.app";
const APPLY: &str = "--bluetree-apply-update";

#[derive(Clone, Default)]
enum Build {
    #[default]
    Idle,
    Building,
    Ready(String),
}

#[derive(Default)]
pub struct Updater {
    build: Mutex<Build>,
    restarting: Mutex<bool>,
}

pub struct UpdateMenu(pub MenuItem<tauri::Wry>, pub MenuItem<tauri::Wry>);

pub fn installed() -> Option<PathBuf> {
    let executable = std::env::current_exe().ok()?;
    (!DEV && executable == Path::new(APP).join("Contents/MacOS/bluetree")).then_some(executable)
}

pub fn previous_exists() -> bool {
    bundle(Path::new(PREVIOUS))
}

fn pending(pid: u32) -> PathBuf {
    PathBuf::from(format!("/Applications/.Bluetree Update {pid}/Bluetree.app"))
}

fn bundle(path: &Path) -> bool {
    path.join("Contents/Info.plist").is_file() && path.join("Contents/MacOS/bluetree").is_file()
}

fn dialog(app: &AppHandle, message: impl Into<String>) -> MessageDialogBuilder<tauri::Wry> {
    let mut dialog = app.dialog().message(message).title("Bluetree Update");
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.parent(&window);
    }
    dialog
}

pub fn choose(app: &AppHandle) {
    let updater = app.state::<Updater>();
    if *updater.restarting.lock().unwrap() {
        dialog(app, "A restart is already scheduled.").show(|_| {});
        return;
    }
    let build = updater.build.lock().unwrap().clone();
    match build {
        Build::Building => dialog(
            app,
            "Bluetree is building the new version. You can keep working.",
        )
        .show(|_| {}),
        Build::Ready(commit) => offer(app, Some(commit)),
        Build::Idle => {
            *updater.build.lock().unwrap() = Build::Building;
            let mut picker = app
                .dialog()
                .file()
                .set_title("Choose the Bluetree source repository");
            if let Some(window) = app.get_webview_window("main") {
                picker = picker.set_parent(&window);
            }
            let default = std::env::home_dir()
                .unwrap_or_default()
                .join("code/idea-flow");
            if default.is_dir() {
                picker = picker.set_directory(default);
            }
            let app = app.clone();
            picker.pick_folder(move |folder| {
                let Some(folder) = folder.and_then(|f| f.into_path().ok()) else {
                    *app.state::<Updater>().build.lock().unwrap() = Build::Idle;
                    return;
                };
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || confirm_build(&handle, folder));
            });
        }
    }
}

fn confirm_build(app: &AppHandle, folder: PathBuf) {
    let handle = app.clone();
    dialog(
        app,
        format!(
            "Build the committed main branch in {}? You can keep working during the build.",
            folder.display()
        ),
    )
    .buttons(MessageDialogButtons::OkCancelCustom(
        "Build".into(),
        "Cancel".into(),
    ))
    .show(move |yes| {
        if yes {
            build(handle, folder);
        } else {
            *handle.state::<Updater>().build.lock().unwrap() = Build::Idle;
        }
    });
}

fn build(app: AppHandle, source: PathBuf) {
    tauri::async_runtime::spawn(async move {
        let result = match app.path().app_cache_dir() {
            Ok(dir) => tauri::async_runtime::spawn_blocking(move || stage(&source, &dir))
                .await
                .map_err(|e| e.to_string())
                .and_then(|r| r),
            Err(e) => Err(e.to_string()),
        };
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let updater = handle.state::<Updater>();
            match result {
                Ok(commit) => {
                    *updater.build.lock().unwrap() = Build::Ready(commit.clone());
                    let _ = handle
                        .state::<UpdateMenu>()
                        .0
                        .set_text("New Version Ready. Restart…");
                    if !*updater.restarting.lock().unwrap() {
                        offer(&handle, Some(commit));
                    }
                }
                Err(error) => {
                    *updater.build.lock().unwrap() = Build::Idle;
                    dialog(&handle, error)
                        .kind(MessageDialogKind::Error)
                        .show(|_| {});
                }
            }
        });
    });
}

fn stage(source: &Path, cache: &Path) -> Result<String, String> {
    fs::create_dir_all(cache).map_err(|e| format!("Could not create the build cache: {e}"))?;
    let log_path = cache.join("update-build.log");
    let log = File::create(&log_path).map_err(|e| format!("Could not open the build log: {e}"))?;
    let scratch = cache.join(format!("source-{}", std::process::id()));
    let target = cache.join("target");
    fs::create_dir(&scratch).map_err(|e| format!("Could not create the build directory: {e}"))?;

    let result: Result<String, String> = (|| {
        let rev = Command::new("/usr/bin/git")
            .current_dir(source)
            .args(["rev-parse", "--verify", "refs/heads/main^{commit}"])
            .output()
            .map_err(|e| e.to_string())?;
        if !rev.status.success() {
            return Err("Choose the Bluetree git repository with a local main branch.".into());
        }
        let commit = String::from_utf8_lossy(&rev.stdout).trim().to_owned();
        let archive = scratch.join("main.tar");
        run(
            Command::new("/usr/bin/git")
                .current_dir(source)
                .args(["archive", "--format=tar", "--output"])
                .arg(&archive)
                .arg(&commit),
            &log,
        )?;
        run(
            Command::new("/usr/bin/tar")
                .current_dir(&scratch)
                .arg("-xf")
                .arg(&archive),
            &log,
        )?;
        let desktop = scratch.join("crates/desktop");
        if !desktop.join("tauri.conf.json").is_file() {
            return Err("The main branch does not contain the Bluetree desktop app. Merge the desktop changes into main before updating.".into());
        }

        let built = target.join("release/bundle/macos/Bluetree.app");
        if built.exists() {
            fs::remove_dir_all(&built).map_err(|e| e.to_string())?;
        }
        run(
            Command::new("cargo")
                .current_dir(desktop)
                .env("CARGO_TARGET_DIR", &target)
                .args([
                    "tauri",
                    "build",
                    "--ci",
                    "--bundles",
                    "app",
                    "--",
                    "--locked",
                ]),
            &log,
        )?;
        let next = pending(std::process::id());
        let folder = next.parent().unwrap();
        fs::DirBuilder::new()
            .mode(0o700)
            .create(folder)
            .map_err(|e| format!("Could not stage the update in Applications: {e}"))?;
        let copied = run(Command::new("/usr/bin/ditto").arg(&built).arg(&next), &log)
            .and_then(|_| verify(&next, &log));
        if copied.is_err() {
            let _ = fs::remove_dir_all(folder);
        }
        copied?;
        Ok(commit.chars().take(12).collect())
    })();
    let _ = fs::remove_dir_all(&scratch);
    result.map_err(|e| format!("{e}\n\nBuild log: {}", log_path.display()))
}

fn run(command: &mut Command, log: &File) -> Result<(), String> {
    let redirect = || log.try_clone().map(Stdio::from).map_err(|e| e.to_string());
    let status = command
        .stdin(Stdio::null())
        .stdout(redirect()?)
        .stderr(redirect()?)
        .status()
        .map_err(|e| format!("Could not start {:?}: {e}", command.get_program()))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("{:?} failed ({status}).", command.get_program()))
    }
}

fn verify(path: &Path, log: &File) -> Result<(), String> {
    if !bundle(path) {
        return Err("The build did not produce a complete Bluetree app.".into());
    }
    run(
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(path),
        log,
    )
}

pub fn restore(app: &AppHandle) {
    if previous_exists() {
        offer(app, None);
    }
}

fn offer(app: &AppHandle, commit: Option<String>) {
    let updater = app.state::<Updater>();
    if *updater.restarting.lock().unwrap()
        || matches!(*updater.build.lock().unwrap(), Build::Building)
    {
        return;
    }
    let message = match &commit {
        Some(commit) => format!("New version ready (main {commit}). Restart to install it?"),
        None => "Restart Bluetree with the previous version?".into(),
    };
    let previous = commit.is_none();
    let handle = app.clone();
    dialog(app, message)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Restart".into(),
            "Later".into(),
        ))
        .show(move |yes| {
            if yes {
                let app = handle.clone();
                let _ = handle.run_on_main_thread(move || restart_choice(&app, previous));
            }
        });
}

fn busy(server: &Shared) -> bool {
    let state = server.state.lock();
    !state.jobs.is_empty()
        || !state.running.is_empty()
        || state.guide.busy()
        || server.teleports.busy()
        || server.shells.busy() > 0
}

fn restart_choice(app: &AppHandle, previous: bool) {
    let Some(server) = app.try_state::<Shared>() else {
        return;
    };
    let updater = app.state::<Updater>();
    {
        let mut restarting = updater.restarting.lock().unwrap();
        if *restarting || matches!(*updater.build.lock().unwrap(), Build::Building) {
            return;
        }
        *restarting = true;
    }
    if !busy(&server) {
        restart(app.clone(), server.inner().clone(), previous, false);
        return;
    }
    let (handle, server) = (app.clone(), server.inner().clone());
    dialog(app, "Work is still running. Restart when it finishes, or stop it now and keep what has been saved.")
        .buttons(MessageDialogButtons::YesNoCancelCustom("Wait and Restart".into(), "Stop and Restart".into(), "Cancel".into()))
        .show_with_result(move |answer| match answer {
            MessageDialogResult::Custom(label) if label == "Wait and Restart" => restart(handle, server, previous, false),
            MessageDialogResult::Custom(label) if label == "Stop and Restart" => restart(handle, server, previous, true),
            _ => *handle.state::<Updater>().restarting.lock().unwrap() = false,
        });
}

fn restart(app: AppHandle, server: Shared, previous: bool, stop: bool) {
    tauri::async_runtime::spawn(async move {
        let menu = app.state::<UpdateMenu>();
        let _ = menu.0.set_text("Restart Scheduled…");
        let _ = menu.1.set_enabled(false);
        let requests = loop {
            if (stop || !busy(&server))
                && let Ok(requests) = server.requests.clone().try_write_owned()
                && (stop || !busy(&server))
            {
                break requests;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        };
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || match launch_helper(previous) {
            Ok(()) => {
                handle.manage(requests);
                handle.exit(0);
            }
            Err(error) => {
                drop(requests);
                let state = handle.state::<Updater>();
                *state.restarting.lock().unwrap() = false;
                let menu = handle.state::<UpdateMenu>();
                let text = if matches!(*state.build.lock().unwrap(), Build::Ready(_)) {
                    "New Version Ready. Restart…"
                } else {
                    "Install New Version…"
                };
                let _ = menu.0.set_text(text);
                let _ = menu.1.set_enabled(previous_exists());
                dialog(&handle, error)
                    .kind(MessageDialogKind::Error)
                    .show(|_| {});
            }
        });
    });
}

fn launch_helper(previous: bool) -> Result<(), String> {
    let executable = installed().ok_or("Bluetree must be installed in Applications.")?;
    Command::new(executable)
        .arg(APPLY)
        .arg(std::process::id().to_string())
        .arg(if previous { "previous" } else { "new" })
        .args(std::env::args_os().skip(1))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Could not start the update helper: {e}"))?;
    Ok(())
}

pub fn apply_if_requested() {
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(APPLY.as_ref()) {
        return;
    }
    let result = (|| {
        installed().ok_or("Bluetree must be installed in Applications.")?;
        let pid = args
            .next()
            .and_then(|p| p.to_str()?.parse::<u32>().ok())
            .filter(|&p| p > 1 && p <= i32::MAX as u32)
            .ok_or("Missing app process.")?;
        let action = args.next().ok_or("Missing update action.")?;
        let deadline = Instant::now() + Duration::from_secs(60);
        while unsafe { libc::kill(pid as i32, 0) } == 0 {
            if Instant::now() >= deadline {
                return Err("Bluetree did not quit. The update was left staged.".into());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let app = Path::new(APP);
        let previous = Path::new(PREVIOUS);
        let result = match action.to_str() {
            Some("previous") => replace(app, previous, None),
            Some("new") => replace(app, &pending(pid), Some(previous)),
            _ => return Err("Unknown update action.".into()),
        };
        let mut open = Command::new("/usr/bin/open");
        open.arg(app);
        let args: Vec<_> = args.collect();
        if !args.is_empty() {
            open.arg("--args").args(args);
        }
        let opened = open.status().is_ok_and(|status| status.success());
        result?;
        if !opened {
            return Err(
                "Bluetree was replaced but could not reopen. Open Bluetree from Applications."
                    .into(),
            );
        }
        Ok::<_, String>(())
    })();
    if let Err(error) = result {
        let _ = Command::new("/usr/bin/osascript")
            .args(["-e", "on run argv\ndisplay alert \"Bluetree Update\" message (item 1 of argv) as critical\nend run", "--", &error])
            .status();
        std::process::exit(1);
    }
    std::process::exit(0);
}

fn replace(app: &Path, candidate: &Path, backup: Option<&Path>) -> Result<(), String> {
    if !bundle(app) || !bundle(candidate) {
        return Err("A Bluetree app bundle is missing or incomplete.".into());
    }
    swap(app, candidate).map_err(|e| format!("Could not replace Bluetree: {e}"))?;
    if let Some(backup) = backup {
        let saved = if backup.exists() {
            swap(candidate, backup)
        } else {
            fs::rename(candidate, backup)
        };
        if let Err(error) = saved {
            return match swap(app, candidate) {
                Ok(()) => Err(format!(
                    "Could not save the previous version: {error}. The original app was restored."
                )),
                Err(restore) => Err(format!(
                    "Could not save the previous version: {error}. The old app is at {}. Could not swap it back: {restore}.",
                    candidate.display()
                )),
            };
        }
        let _ = fs::remove_dir_all(candidate.parent().unwrap());
    }
    Ok(())
}

// Both bundles are fully copied before this atomic filesystem operation.
fn swap(a: &Path, b: &Path) -> io::Result<()> {
    let a = CString::new(a.as_os_str().as_bytes())?;
    let b = CString::new(b.as_os_str().as_bytes())?;
    let code = unsafe {
        libc::renameatx_np(
            libc::AT_FDCWD,
            a.as_ptr(),
            libc::AT_FDCWD,
            b.as_ptr(),
            libc::RENAME_SWAP,
        )
    };
    if code == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replacement_retains_previous_bundle_and_can_restore_it() {
        let root = tempfile::tempdir().unwrap();
        let app = root.path().join("Bluetree.app");
        let previous = root.path().join("Previous.app");
        let staged = root.path().join("stage/Bluetree.app");
        let write_bundle = |path: &Path, version: &str| {
            fs::create_dir_all(path.join("Contents/MacOS")).unwrap();
            fs::write(path.join("Contents/Info.plist"), "").unwrap();
            fs::write(path.join("Contents/MacOS/bluetree"), version).unwrap();
        };
        let version =
            |path: &Path| fs::read_to_string(path.join("Contents/MacOS/bluetree")).unwrap();

        write_bundle(&app, "current");
        write_bundle(&previous, "older");
        assert!(replace(&app, &staged, Some(&previous)).is_err());
        assert_eq!(version(&app), "current");
        assert_eq!(version(&previous), "older");

        write_bundle(&staged, "new");
        replace(&app, &staged, Some(&previous)).unwrap();
        assert_eq!(version(&app), "new");
        assert_eq!(version(&previous), "current");
        assert!(!staged.exists());

        replace(&app, &previous, None).unwrap();
        assert_eq!(version(&app), "current");
        assert_eq!(version(&previous), "new");
    }
}
