//! Bluetree as a desktop app. The server from crates/server runs inside it, and the window shows its page. The page is
//! the same as in a browser and gets no access to the system: everything here is done from this side.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#[cfg(target_os = "macos")]
mod browser;
#[cfg(target_os = "macos")]
mod chrome;
#[cfg(target_os = "macos")]
mod extensions;
mod start;
#[cfg(target_os = "macos")]
mod update;

use bluetree_server::{App as Server, Shared};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

/// A development build is an app of its own, with its own maps, so both can be open.
const DEV: bool = cfg!(debug_assertions);
const NAME: &str = if DEV { "Bluetree Dev" } else { "Bluetree" };

fn main() {
    #[cfg(target_os = "macos")]
    update::apply_if_requested();
    start::find_programs();
    let mut context = tauri::generate_context!();
    if DEV { context.config_mut().identifier = "app.bluetree.dev".into(); }
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.manage(update::Updater::default());
    let app = builder
        .plugin(tauri_plugin_single_instance::init(|app, _, _| front(app)))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build()) // it would take clicks on links away from the page
        .plugin(tauri_plugin_window_state::Builder::default().with_state_flags(tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::VISIBLE).with_filter(|label| label == "main").build())
        .menu(menu)
        .on_menu_event(|app, e| chosen(app, e.id().as_ref()))
        .on_window_event(|w, e| {
            // Chats go on without the window, so on a Mac closing it only hides it. The Dock brings it back.
            if let WindowEvent::CloseRequested { api, .. } = e && w.label() == "main" {
                api.prevent_close();
                if cfg!(target_os = "macos") { let _ = w.hide(); } else { quit(w.app_handle()); }
            }
        })
        .setup(|app| {
            let app = app.handle().clone(); #[cfg(unix)]
            {
                let app = app.clone();
                tauri::async_runtime::spawn(async move { if let Ok(mut t) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) { t.recv().await; app.exit(0); } });
            }
            tauri::async_runtime::spawn(open(app));
            Ok(())
        })
        .build(context)
        .expect("Could not start the window system");
    app.run(|app, e| match e {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => front(app),
        // Closing an attachment while the main window is hidden is no reason to end.
        RunEvent::ExitRequested { api, code: None, .. } => api.prevent_exit(),
        RunEvent::Exit => if let Some(s) = app.try_state::<Shared>() { s.shutdown(); },
        _ => {}
    });
}

/// Starts the server and then shows its page.
async fn open(app: AppHandle) {
    let server = loop {
        match start::server(&app).await {
            Ok(s) => break s,
            Err(why) => {
                let handle = app.clone();
                let again = tauri::async_runtime::spawn_blocking(move || handle.dialog().message(why).title(format!("{NAME} could not start")).kind(MessageDialogKind::Error)
                    .buttons(MessageDialogButtons::OkCancelCustom("Try again".into(), "Quit".into())).blocking_show()).await.unwrap_or(false);
                if !again { return app.exit(1) }
            }
        }
    };
    app.manage(server.clone());
    let handle = app.clone();
    let _ = server.picker.set(Box::new(move |from| {
        let mut d = handle.dialog().file().set_title("Choose a folder").set_can_create_directories(true);
        if let Some(w) = handle.get_webview_window("main") { d = d.set_parent(&w); }
        if let Some(f) = from { d = d.set_directory(f); }
        d.blocking_pick_folder()?.into_path().ok()
    }));
    let (handle, for_window) = (app.clone(), server.clone());
    let _ = app.run_on_main_thread(move || if let Err(e) = main_window(&handle, &for_window) { eprintln!("Could not open the window: {e}"); handle.exit(1); });
    if let Some(missing) = start::claude_missing() {
        app.dialog().message(missing).title("Claude Code is missing").kind(MessageDialogKind::Warning).show(|_| {});
    }
    watch(app, server).await;
}

fn address(server: &Server) -> Url { format!("http://localhost:{}/", server.port.get().copied().unwrap_or(0)).parse().unwrap() }

fn main_window(app: &AppHandle, server: &Shared) -> tauri::Result<()> {
    let home = address(server);
    let (inside, links, handle, shown) = (home.clone(), app.clone(), app.clone(), server.clone());
    #[cfg(target_os = "macos")]
    browser::start(app, server);
    let w = window(app, "main", home.clone()).title(NAME).inner_size(1320.0, 860.0).min_inner_size(480.0, 400.0)
        // So the page can tell this window from a browser that shows the same address.
        .initialization_script(format!("window.browses = {};", cfg!(target_os = "macos")))
        // The window stays on the page. WebKit also asks here about links that open a new window, and does not say which are.
        // Pages Claude made cannot send their frame to a website, since the page's own rules (http.rs) forbid that.
        .on_navigation(move |to| {
            if to.origin() == inside.origin() || matches!(to.scheme(), "about" | "blob" | "data") { return true }
            outside(&links, to);
            false
        })
        .on_new_window(move |to, _| {
            if to.origin() != home.origin() { outside(&handle, &to); }
            else if shown.shows(to.path()) {
                let app = handle.clone();
                let _ = handle.run_on_main_thread(move || attachment(&app, to));
            } else if let Some(w) = handle.get_webview_window("main") {
                // Going to the address would download it too, but cuts off the page's live updates.
                let _ = w.eval(format!("{{ const a = document.createElement('a'); a.href = {}; a.download = ''; a.click(); }}", serde_json::json!(to.as_str())));
            }
            NewWindowResponse::Deny
        }).build()?;
    let _ = w.set_focus();
    Ok(())
}

/// Websites open in the person's browser.
fn outside(app: &AppHandle, to: &Url) {
    if matches!(to.scheme(), "http" | "https" | "mailto") { let _ = app.opener().open_url(to.as_str(), None::<&str>); }
}

/// What both kinds of window have in common.
fn window<'a>(app: &'a AppHandle, label: &str, at: Url) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let going: Mutex<HashMap<Url, PathBuf>> = Mutex::default();
    let handle = app.clone();
    WebviewWindowBuilder::new(app, label, WebviewUrl::External(at))
        .disable_drag_drop_handler() // the page takes dropped files itself
        .background_color(tauri::window::Color(0x1d, 0x24, 0x26, 0xff))
        .on_download(move |_, e| {
            match e {
                DownloadEvent::Requested { url, destination } => {
                    let Ok(dir) = handle.path().download_dir() else { return false };
                    *destination = free_name(dir, destination.file_name().and_then(|n| n.to_str()).unwrap_or("download"));
                    going.lock().unwrap().insert(url, destination.clone());
                }
                DownloadEvent::Finished { url, success, .. } => {
                    let Some(file) = going.lock().unwrap().remove(&url) else { return true };
                    if success { let _ = handle.opener().reveal_item_in_dir(file); }
                    else { handle.dialog().message(format!("Could not save {}.", file.display())).kind(MessageDialogKind::Error).show(|_| {}); }
                }
                _ => {}
            }
            true
        })
}
/// "chart.png", or "chart 2.png" if there is one already.
fn free_name(dir: PathBuf, name: &str) -> PathBuf {
    let (stem, ext) = match name.rfind('.') { Some(i) if i > 0 => name.split_at(i), _ => (name, "") };
    let first = dir.join(name);
    if !first.exists() { return first }
    (2..).map(|n| dir.join(format!("{stem} {n}{ext}"))).find(|p| !p.exists()).unwrap()
}

/// A picture or PDF in a window of its own.
fn attachment(app: &AppHandle, at: Url) {
    let label = format!("file-{}", at.path().rsplit('/').next().unwrap_or(""));
    if let Some(w) = app.get_webview_window(&label) { let _ = w.set_focus(); return }
    let only = at.clone();
    let made = window(app, &label, at).title("Attachment").inner_size(900.0, 700.0).on_navigation(move |to| *to == only || to.scheme() == "about").on_new_window(|_, _| NewWindowResponse::Deny).build();
    if let Err(e) = made { eprintln!("Could not open an attachment: {e}"); }
}

fn front(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") { let _ = w.show(); let _ = w.unminimize(); let _ = w.set_focus(); }
}

/* menus */

fn menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let item = |id: &str, text: &str, keys: Option<&str>| MenuItem::with_id(app, id, text, true, keys);
    let line = || PredefinedMenuItem::separator(app);
    let about = PredefinedMenuItem::about(app, Some(&format!("About {NAME}")), Some(AboutMetadata { name: Some(NAME.into()), version: Some(app.package_info().version.to_string()), ..Default::default() }))?;
    let m = Menu::new(app)?;
    let first = Submenu::new(app, NAME, true)?;
    first.append_items(&[&about, &line()?])?;
    if cfg!(target_os = "macos") { first.append_items(&[&PredefinedMenuItem::hide(app, None)?, &PredefinedMenuItem::hide_others(app, None)?, &PredefinedMenuItem::show_all(app, None)?, &line()?])?; }
    #[cfg(target_os = "macos")]
    if update::installed().is_some() {
        let install = item("install-update", "Install New Version…", None)?;
        let previous = item("previous-version", "Restore Previous Version…", None)?;
        previous.set_enabled(update::previous_exists())?;
        first.append_items(&[&install, &previous, &line()?])?;
        app.manage(update::UpdateMenu(install, previous));
    }
    // Not the ready-made one, which would end the app without asking.
    first.append(&item("quit", &format!("Quit {NAME}"), Some("CmdOrCtrl+Q"))?)?;
    let edit = Submenu::with_items(app, "Edit", true, &[&PredefinedMenuItem::undo(app, None)?, &PredefinedMenuItem::redo(app, None)?, &line()?, &PredefinedMenuItem::cut(app, None)?, &PredefinedMenuItem::copy(app, None)?, &PredefinedMenuItem::paste(app, None)?, &PredefinedMenuItem::select_all(app, None)?])?;
    let view = Submenu::with_items(app, "View", true, &[&item("reload", "Reload", Some("CmdOrCtrl+R"))?, &item("browser", "Open in Browser", None)?, &item("data", "Show Data Folder", None)?, &line()?, &item("tools", "Developer Tools", Some("CmdOrCtrl+Alt+I"))?])?;
    // The page listens for the keys (Ctrl+A and then another), which a menu cannot show as a shortcut.
    let window = Submenu::with_items(app, "Window", true, &[&item("pane-right", "Split Side by Side", None)?, &item("pane-down", "Split Stacked", None)?, &item("pane-terminal-right", "Terminal Beside", None)?, &item("pane-terminal-down", "Terminal Below", None)?, &item("pane-browser", "Browser", None)?, &item("pane-next", "Next Pane", None)?, &item("pane-zoom", "Zoom Pane", None)?, &item("pane-close", "Close Pane", None)?, &line()?, &item("pane-maps", "Maps", None)?, &item("pane-sessions", "Sessions…", None)?, &item("pane-session-next", "Next Session", None)?, &item("pane-session-previous", "Previous Session", None)?, &line()?, &PredefinedMenuItem::minimize(app, None)?, &PredefinedMenuItem::fullscreen(app, None)?, &PredefinedMenuItem::close_window(app, None)?])?;
    m.append_items(&[&first, &edit, &view, &window])?;
    Ok(m)
}
fn chosen(app: &AppHandle, what: &str) {
    let main = app.get_webview_window("main");
    match what {
        "quit" => quit(app),
        #[cfg(target_os = "macos")]
        "install-update" => update::choose(app),
        #[cfg(target_os = "macos")]
        "previous-version" => update::restore(app),
        #[cfg(target_os = "macos")]
        "reload" if browser::reload() => {}
        "reload" => { let focused = app.webview_windows().into_values().find(|w| w.is_focused().unwrap_or(false)).or(main); if let Some(w) = focused { let _ = w.reload(); } }
        _ if what.starts_with("pane-") => if let Some(w) = main { let _ = w.eval(format!("window.Panes?.run('{}')", &what[5..])); },
        "tools" => if let Some(w) = main { w.open_devtools(); },
        "browser" => if let Some(s) = app.try_state::<Shared>() { let _ = app.opener().open_url(address(&s).as_str(), None::<&str>); },
        "data" => if let Some(s) = app.try_state::<Shared>() { let _ = app.opener().open_path(s.config.data.to_string_lossy(), None::<&str>); },
        _ => {}
    }
}
/// Asks first if that would stop chats or programs in terminals.
fn quit(app: &AppHandle) {
    let busy = app.try_state::<Shared>().map_or(0, |s| s.status.borrow().iter().filter(|c| works(c)).count());
    let programs = app.try_state::<Shared>().map_or(0, |s| s.shells.busy());
    if busy + programs == 0 { return app.exit(0) }
    let handle = app.clone();
    front(app);
    let mut ask = app.dialog().message([
        (busy > 0).then(|| format!("{} still working. Quitting stops {}. What was written so far is kept.", if busy == 1 { "A chat is".into() } else { format!("{busy} chats are") }, if busy == 1 { "it" } else { "them" })),
        (programs > 0).then(|| format!("{} still running a program. Quitting ends it.", if programs == 1 { "A terminal is".into() } else { format!("{programs} terminals are") })),
    ].into_iter().flatten().collect::<Vec<_>>().join("\n\n"))
        .title(format!("Quit {NAME}?")).kind(MessageDialogKind::Warning).buttons(MessageDialogButtons::OkCancelCustom("Quit".into(), "Cancel".into()));
    if let Some(w) = app.get_webview_window("main") { ask = ask.parent(&w); }
    ask.show(move |yes| if yes { handle.exit(0); });
}

/* what the chats are doing */

fn works(c: &serde_json::Value) -> bool { c["state"] == "working" || c["state"] == "needs" }

/// Counts chats that wait for the person on the icon, tells when one starts to, and keeps the computer awake while chats work.
async fn watch(app: AppHandle, server: Shared) {
    let mut news = server.status.subscribe();
    let mut before: Option<HashMap<String, String>> = None;
    let mut awake = start::Awake::default();
    loop {
        let chats = news.borrow_and_update().clone();
        let waiting = chats.iter().filter(|c| c["state"] != "working").count();
        let main = app.get_webview_window("main");
        if let Some(w) = &main { let _ = w.set_badge_count((waiting > 0).then_some(waiting as i64)); }
        awake.set(chats.iter().any(works));
        let now: HashMap<String, String> = chats.iter().map(|c| (c["turn"].as_str().unwrap_or("").into(), c["state"].as_str().unwrap_or("").into())).collect();
        // Not for what had ended before the app was opened, and not while the person looks at it.
        if let Some(old) = &before && !main.as_ref().is_some_and(looked_at) {
            for c in chats.iter().filter(|c| c["state"] != "working" && old.get(c["turn"].as_str().unwrap_or("")) != now.get(c["turn"].as_str().unwrap_or(""))) {
                let what = match c["state"].as_str() { Some("needs") => "Waiting for you", Some("failed") => "Failed", _ => "Completed" };
                let _ = app.notification().builder().title(what).body(c["title"].as_str().unwrap_or("")).show();
            }
        }
        before = Some(now);
        if news.changed().await.is_err() { return }
    }
}
fn looked_at(w: &WebviewWindow) -> bool { w.is_focused().unwrap_or(false) && w.is_visible().unwrap_or(false) }
