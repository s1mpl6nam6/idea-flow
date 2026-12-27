//! Websites in panes. Most refuse to be shown in a frame, so each is a web view of its own that lies over the room its
//! pane leaves for it (public/browser.html). The page says where that is and what to do, through the server (http.rs).
//! The websites get nothing from this app, and hear nothing of it.
use crate::{chrome, extensions, free_name, outside};
use block2::{Block, RcBlock};
use bluetree_server::Shared;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{ClassType, MainThreadMarker, msg_send, sel};
use objc2_app_kit::{NSAlert, NSAlertFirstButtonReturn, NSApplication, NSEvent, NSEventMask, NSEventModifierFlags, NSEventType, NSTextField, NSView, NSWindow};
use objc2_foundation::{NSPoint, NSRect, NSSize, NSString};
use objc2_web_kit::{WKFrameInfo, WKWebView};
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ptr::NonNull;
use std::rc::Rc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_opener::OpenerExt;
use wry::raw_window_handle::{AppKitWindowHandle, HandleError, HasWindowHandle, RawWindowHandle, WindowHandle};
use wry::dpi::{LogicalPosition, LogicalSize};
use wry::{NewWindowResponse, PageLoadEvent, Rect, WebView, WebViewBuilder, WebViewBuilderExtMacos, WebViewExtMacOS};

/// As Safari says it, since sites turn away what they do not know. It is the same engine.
const AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const AGENT_END: &str = "Version/26.0 Safari/605.1.15";

/// wanted = an address that was asked for and has not begun to show, and since when.
pub struct View { web: WebView, wanted: Rc<RefCell<Option<(String, Instant)>>>, shown: Cell<bool> }
impl View {
    pub fn go(&self, url: &str) { *self.wanted.borrow_mut() = Some((url.into(), Instant::now())); let _ = self.web.load_url(url); }
    pub fn shown(&self) -> bool { self.shown.get() }
    pub fn wk(&self) -> Retained<WKWebView> { self.web.webview().into_super() }
    fn state(&self, id: &str) -> Value {
        let wk = self.wk();
        let loading = unsafe { wk.isLoading() };
        let failed = self.wanted.borrow().as_ref().filter(|(_, at)| !loading && at.elapsed() > Duration::from_millis(400)).map(|(u, _)| u.clone());
        let url = unsafe { wk.URL() }.and_then(|u| u.absoluteString()).map(|u| u.to_string());
        json!({ "id": id, "url": url, "title": unsafe { wk.title() }.map(|t| t.to_string()), "loading": loading, "failed": failed, "back": unsafe { wk.canGoBack() }, "forward": unsafe { wk.canGoForward() } })
    }
    /// The view or something in it, such as a text field, has the keyboard.
    fn focused(&self) -> bool {
        let wk = self.wk();
        wk.window().and_then(|w| w.firstResponder()).and_then(|r| r.downcast::<NSView>().ok()).is_some_and(|v| v.isDescendantOf(&wk))
    }
    fn covers(&self, at: NSPoint, window: &NSWindow) -> bool {
        let wk = self.wk();
        self.shown.get() && wk.window().is_some_and(|w| &*w == window) && { let (p, b) = (wk.convertPoint_fromView(at, None), wk.bounds()); p.x >= 0.0 && p.y >= 0.0 && p.x < b.size.width && p.y < b.size.height }
    }
}
thread_local! {
    /// The last click with Cmd held in a site, and whether Shift was too. A link it is on opens in a new tab.
    static CLICKED: Cell<Option<(Instant, bool)>> = const { Cell::new(None) };
    /// By the numbers of the pane and the tab, such as 2.3. Only the main thread can touch web views.
    static VIEWS: RefCell<HashMap<String, Rc<View>>> = RefCell::default();
}
/// Whether the new tab comes to the front, if this comes from such a click.
fn clicked() -> Option<bool> { CLICKED.take().filter(|(at, _)| at.elapsed() < Duration::from_millis(600)).map(|(_, shift)| shift) }
pub fn view(id: &str) -> Option<Rc<View>> { VIEWS.with_borrow(|v| v.get(id).cloned()) }
fn find(f: impl Fn(&View) -> bool) -> Option<(String, Rc<View>)> { VIEWS.with_borrow(|v| v.iter().find(|(_, v)| f(v)).map(|(k, v)| (k.clone(), v.clone()))) }

/// Lets the page use them. Called on the main thread, before the page is there.
pub fn start(app: &AppHandle, server: &Shared) {
    extensions::start(app, server.config.data.clone());
    let handle = app.clone();
    let _ = server.browser.set(Box::new(move |ask| {
        match ask["do"].as_str().unwrap_or("") {
            // These may wait for the person.
            "chrome" => return chrome::found(),
            "import" => return extensions::import(&handle, &ask),
            "open" | "go" => extensions::wait(),
            _ => {}
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let app = handle.clone();
        handle.run_on_main_thread(move || { let _ = tx.send(act(&app, &ask)); }).map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }));
    listen(app.clone());
}

/// The menu's Reload, if a website has the keyboard.
pub fn reload() -> bool { find(View::focused).map(|(_, v)| v.web.reload()).is_some() }

fn web(url: &str) -> Result<Url, String> {
    Url::parse(url).ok().filter(|u| matches!(u.scheme(), "http" | "https")).ok_or_else(|| "That is not the address of a website.".into())
}
pub fn to_page(app: &AppHandle, what: &str, id: &str) {
    if let Some(w) = app.get_webview_window("main") { let _ = w.eval(format!("window.Panes?.native({}, {})", json!(what), json!(id))); }
}
/// A site in a new tab next to this one. front = it comes to the front.
pub fn open_tab(app: &AppHandle, id: &str, url: &str, front: bool) { call(app, &format!("openTab({}, {}, {front})", json!(id), json!(url))); }
/// A site in this pane, as if its address was typed.
pub fn show_in(app: &AppHandle, id: &str, url: &str) { call(app, &format!("show({}, {})", json!(id), json!(url))); }
pub fn notice(app: &AppHandle, id: &str, text: &str) { call(app, &format!("notice({}, {})", json!(id), json!(text))); }
fn call(app: &AppHandle, what: &str) { if let Some(w) = app.get_webview_window("main") { let _ = w.eval(format!("window.Panes?.{what}")); } }
/// Zoom and fonts, after they changed.
pub fn refresh() { for v in VIEWS.with_borrow(|v| v.values().cloned().collect::<Vec<_>>()) { let wk = v.wk(); extensions::fonts(&wk); unsafe { wk.setPageZoom(extensions::zoom(&host(&wk))); } } }
fn host(wk: &WKWebView) -> String { unsafe { wk.URL() }.and_then(|u| u.host()).map(|h| h.to_string()).unwrap_or_default() }
/// On the main thread, but not now: asked for from there, Tauri would do it at once.
fn later(app: &AppHandle, f: impl FnOnce() + Send + 'static) {
    let app = app.clone();
    std::thread::spawn(move || { let _ = app.run_on_main_thread(f); });
}
/// Gives the keyboard back to the page.
fn blur(app: &AppHandle) { if find(View::focused).is_some() && let Some(w) = app.get_webview_window("main") { let _ = w.as_ref().set_focus(); } }

fn act(app: &AppHandle, ask: &Value) -> Result<Value, String> {
    let (id, url) = (ask["id"].as_str().unwrap_or(""), ask["url"].as_str().unwrap_or(""));
    let ok = Ok(json!({ "ok": true }));
    match ask["do"].as_str().unwrap_or("") {
        "state" => { name_popups(); return Ok(json!({ "views": VIEWS.with_borrow(|v| v.iter().map(|(id, v)| v.state(id)).collect::<Vec<_>>()) })) }
        // Where all of them are. One that is not named belongs to a pane that is gone.
        "place" => {
            let all = ask["views"].as_array().ok_or("Expected views.")?;
            let old: Vec<String> = VIEWS.with_borrow(|v| v.keys().filter(|k| !all.iter().any(|a| a["id"] == ***k)).cloned().collect());
            for id in &old { extensions::closed(id); }
            extensions::order(all.iter().filter_map(|a| a["id"].as_str().map(String::from)).collect());
            let gone: Vec<Rc<View>> = VIEWS.with_borrow_mut(|v| old.iter().filter_map(|k| v.remove(k)).collect());
            if gone.iter().any(|v| v.focused()) && let Some(w) = app.get_webview_window("main") { let _ = w.as_ref().set_focus(); }
            drop(gone);
            for a in all {
                let Some(v) = view(a["id"].as_str().unwrap_or("")) else { continue };
                let (n, shown) = (|k: &str| a[k].as_f64().unwrap_or(0.0), a["shown"] == true);
                // The content of the window reaches under its title bar, and the page begins below that.
                let top = unsafe { v.wk().superview() }.map_or(0.0, |s| s.safeAreaInsets().top);
                if shown { let _ = v.web.set_bounds(Rect { position: LogicalPosition::new(n("x"), n("y") + top).into(), size: LogicalSize::new(n("w").max(1.0), n("h").max(1.0)).into() }); }
                if v.shown.replace(shown) != shown { let _ = v.web.set_visible(shown); }
            }
        }
        // open = unless it is there already, as after the page was loaded again.
        what @ ("open" | "go") => {
            let url = web(url)?;
            match view(id) { Some(v) => if what == "go" { v.go(url.as_str()) }, None => make(app, id, &url)? }
        }
        "outside" => outside(app, &web(url)?),
        "about" => return Ok(extensions::about()),
        // It stays open until the person chooses, and the page should not wait for that.
        "menu" => {
            let (app2, id, what, at) = (app.clone(), id.to_string(), ask["what"].as_str().unwrap_or("").to_string(), |k: &str| ask[k].as_f64().unwrap_or(0.0));
            let (x, y) = (at("x"), at("y"));
            later(app, move || extensions::menu(&app2, &what, &id, x, y));
        }
        // Where macOS lets the person decide who can read Chrome's folder.
        "access" => { let _ = app.opener().open_url("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles", None::<&str>); }
        "blur" => blur(app),
        what => {
            let v = view(id).ok_or("That page is closed.")?;
            match what {
                "back" => { let _ = v.web.go_back(); }
                "forward" => { let _ = v.web.go_forward(); }
                "reload" => { let _ = v.web.reload(); }
                "stop" => { v.wanted.take(); unsafe { v.wk().stopLoading() } }
                "focus" => if v.shown.get() { extensions::entered(id); let _ = v.web.focus(); },
                _ => return Err("Unknown command.".into()),
            }
        }
    }
    ok
}

/// The content of the window as it is now. Tauri replaces the one its own handle names.
struct Content(NonNull<std::ffi::c_void>);
impl HasWindowHandle for Content {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> { Ok(unsafe { WindowHandle::borrow_raw(RawWindowHandle::AppKit(AppKitWindowHandle::new(self.0))) }) }
}

fn make(app: &AppHandle, id: &str, url: &Url) -> Result<(), String> {
    let main = app.get_webview_window("main").ok_or("The window is closed.")?;
    let window = unsafe { &*main.ns_window().map_err(|e| e.to_string())?.cast::<NSWindow>() };
    let content = window.contentView().ok_or("The window is closed.")?;
    let at = Content(NonNull::from(&*content).cast());
    let wanted: Rc<RefCell<Option<(String, Instant)>>> = Rc::default();
    let going: Rc<RefCell<HashMap<String, std::path::PathBuf>>> = Rc::default();
    let (begun, saved, down) = (wanted.clone(), wanted.clone(), going.clone());
    let (tabs, from) = (app.clone(), id.to_string());
    let (links, new, files, name, done) = (app.clone(), app.clone(), app.clone(), id.to_string(), app.clone());
    let (loads, pane) = (app.clone(), id.to_string());
    let mtm = MainThreadMarker::new().ok_or("Not on the main thread.")?;
    let web = WebViewBuilder::new().with_webview_configuration(extensions::configuration(mtm)).with_visible(false).with_focused(false).with_accept_first_mouse(true).with_user_agent(AGENT)
        .with_back_forward_navigation_gestures(true).with_hotkeys_zoom(false).with_devtools(true).with_background_color((255, 255, 255, 255))
        .with_bounds(Rect { position: LogicalPosition::new(0, 0).into(), size: LogicalSize::new(400, 300).into() })
        .with_navigation_handler(move |to| {
            let Ok(to) = Url::parse(&to) else { return false };
            if to.scheme() == "mailto" { outside(&links, &to); }
            if matches!(to.scheme(), "http" | "https") && let Some(front) = clicked() {
                let (app, from) = (tabs.clone(), from.clone());
                later(&tabs, move || open_tab(&app, &from, to.as_str(), front));
                return false
            }
            matches!(to.scheme(), "http" | "https" | "about" | "blob" | "data")
        })
        // A link for a new window opens in a tab. A window with a size is one the site goes on talking to, such as for signing in.
        .with_new_window_req_handler(move |to, how| {
            if how.size.is_some() {
                unsafe { how.opener.target_configuration.setApplicationNameForUserAgent(Some(&NSString::from_str(AGENT_END))); }
                let name = name.clone();
                // Once it is there.
                later(&new, move || if let Some(v) = view(&name) { connect_popups(&v.wk()); });
                return NewWindowResponse::Allow
            }
            let (app, id, front) = (new.clone(), name.clone(), clicked().unwrap_or(true));
            // Not while the web view is still asking.
            later(&new, move || if let Ok(to) = web(&to) { open_tab(&app, &id, to.as_str(), front); });
            NewWindowResponse::Deny
        })
        .with_on_page_load_handler(move |e, _| {
            if matches!(e, PageLoadEvent::Started) { begun.take(); if let Some(v) = view(&pane) { let wk = v.wk(); unsafe { wk.setPageZoom(extensions::zoom(&host(&wk))); } } }
            let pane = pane.clone();
            later(&loads, move || extensions::changed(&pane));
        })
        .with_download_started_handler(move |from, to| {
            saved.take(); // it saves a file instead of showing something
            let Some(dir) = extensions::downloads().or_else(|| files.path().download_dir().ok()) else { return false };
            *to = free_name(dir, to.file_name().and_then(|n| n.to_str()).unwrap_or("download"));
            down.borrow_mut().insert(from, to.clone());
            true
        })
        .with_download_completed_handler(move |from, _, ok| if let Some(f) = going.borrow_mut().remove(&from) && ok { let _ = done.opener().reveal_item_in_dir(f); })
        .build_as_child(&at).map_err(|e| e.to_string())?;
    let v = Rc::new(View { web, wanted, shown: Cell::new(false) });
    answer_questions(&v.wk());
    // Only after a click, or a site could open one tab after another.
    unsafe { v.wk().configuration().preferences().setJavaScriptCanOpenWindowsAutomatically(false); }
    extensions::fonts(&v.wk());
    VIEWS.with_borrow_mut(|all| all.insert(id.into(), v.clone()));
    extensions::opened(id);
    v.go(url.as_str());
    Ok(())
}

/// Keys and clicks go straight to the web view that has them. The ones the window needs are looked at first.
fn listen(app: AppHandle) {
    let seen = RcBlock::new(move |e: NonNull<NSEvent>| -> *mut NSEvent {
        if take(&app, unsafe { e.as_ref() }) { std::ptr::null_mut() } else { e.as_ptr() }
    });
    let mask = NSEventMask::KeyDown | NSEventMask::LeftMouseDown | NSEventMask::LeftMouseUp | NSEventMask::RightMouseDown;
    // For as long as the app runs.
    std::mem::forget(unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &seen) });
}
/// Whether the event is dealt with.
fn take(app: &AppHandle, e: &NSEvent) -> bool {
    let Some(mtm) = MainThreadMarker::new() else { return false };
    if e.r#type() == NSEventType::LeftMouseUp {
        let with = e.modifierFlags();
        CLICKED.set((with.contains(NSEventModifierFlags::Command) && e.window(mtm).is_some_and(|w| find(|v| v.covers(e.locationInWindow(), &w)).is_some())).then(|| (Instant::now(), with.contains(NSEventModifierFlags::Shift))));
        return false;
    }
    if e.r#type() != NSEventType::KeyDown {
        if let Some((id, _)) = e.window(mtm).and_then(|w| find(|v| v.covers(e.locationInWindow(), &w))) { extensions::entered(&id); to_page(app, "entered", &id); }
        return false;
    }
    let Some((id, v)) = find(View::focused) else { return false };
    let key = e.charactersIgnoringModifiers().map(|c| c.to_string().to_lowercase()).unwrap_or_default();
    let with = e.modifierFlags() & (NSEventModifierFlags::Command | NSEventModifierFlags::Control | NSEventModifierFlags::Option | NSEventModifierFlags::Shift);
    if with == NSEventModifierFlags::Control && key == "a" { blur(app); to_page(app, "prefix", &id); return true }
    // Tabs, with the same keys as in public/browser.js.
    let shift = with.contains(NSEventModifierFlags::Shift);
    let tab = match (with & !NSEventModifierFlags::Shift, key.as_str()) {
        (NSEventModifierFlags::Control, "\t" | "\u{19}") => if shift { "previous" } else { "next" },
        (NSEventModifierFlags::Command, "t") => if shift { "reopen" } else { "newTab" },
        (NSEventModifierFlags::Command, "w") if !shift => "closeTab",
        (NSEventModifierFlags::Command, "[" | "{") if shift => "previous",
        (NSEventModifierFlags::Command, "]" | "}") if shift => "next",
        (NSEventModifierFlags::Command, n) if !shift && matches!(n.as_bytes(), [b'1'..=b'9']) => "nth",
        _ => "",
    };
    if !tab.is_empty() {
        blur(app);
        call(app, &format!("native({}, {}, {})", json!(tab), json!(id), json!(key)));
        return true
    }
    if with.0 & !NSEventModifierFlags::Shift.0 == 0 { return false }
    // With Shift too, since + is on = with it.
    if with.contains(NSEventModifierFlags::Command) && !with.intersects(NSEventModifierFlags::Control | NSEventModifierFlags::Option)
        && let Some(way) = match key.as_str() { "=" | "+" => Some(1), "-" | "_" => Some(-1), "0" => Some(0), _ => None } {
        let wk = v.wk();
        unsafe { wk.setPageZoom(extensions::change_zoom(&host(&wk), way)); }
        return true
    }
    if with == NSEventModifierFlags::Command {
        match key.as_str() {
            "l" => { blur(app); to_page(app, "address", &id); return true }
            "r" => { let _ = v.web.reload(); return true }
            "[" => { let _ = v.web.go_back(); return true }
            "]" => { let _ = v.web.go_forward(); return true }
            _ => {}
        }
    }
    if extensions::key(e) { return true }
    if !with.contains(NSEventModifierFlags::Command) { return false }
    // The menu first, for copy, paste and quit, and then the site. wry leaves the site out.
    if NSApplication::sharedApplication(mtm).mainMenu().is_some_and(|m| m.performKeyEquivalent(e)) { return true }
    let wk = v.wk();
    unsafe { msg_send![super(&*wk, WKWebView::class()), performKeyEquivalent: e] }
}

/* Small windows a site opens. wry makes them, but does not listen to them and does not say whose they are. */

fn popups() -> Vec<(Retained<NSWindow>, Retained<WKWebView>)> {
    let Some(mtm) = MainThreadMarker::new() else { return vec![] };
    NSApplication::sharedApplication(mtm).windows().iter().filter_map(|w| { let c = w.contentView()?.downcast::<WKWebView>().ok()?; Some((w, c)) }).collect()
}
fn connect_popups(from: &WKWebView) {
    for (_, web) in popups() { unsafe { if web.UIDelegate().is_none() { web.setUIDelegate(from.UIDelegate().as_deref()); } } }
    name_popups();
}
/// There is no address bar, so the title is the site it is on now.
fn name_popups() {
    for (window, web) in popups() {
        // Pages of extensions have the name of the extension.
        if unsafe { web.URL() }.and_then(|u| u.scheme()).is_some_and(|s| !s.to_string().starts_with("http")) { continue }
        let host = unsafe { web.URL() }.and_then(|u| u.host()).unwrap_or_else(NSString::new);
        if window.title() != host { window.setTitle(&host); }
    }
}
/// The site is done with it.
extern "C-unwind" fn on_close(_: &AnyObject, _: Sel, web: &WKWebView) {
    let Some(w) = popups().into_iter().find(|(_, c)| &**c == web).map(|(w, _)| w) else { return };
    // Not while the web view is still telling.
    unsafe { let _: () = msg_send![&*w, performSelectorOnMainThread: sel!(close), withObject: std::ptr::null::<AnyObject>(), waitUntilDone: false]; }
}

/* What a site asks with alert(), confirm() and prompt(). wry does not show these, and then every answer is no. */

fn ask(web: &WKWebView, text: &NSString, field: Option<&NSString>, cancel: bool) -> Option<Retained<NSString>> {
    let mtm = MainThreadMarker::new()?;
    let alert = NSAlert::new(mtm);
    let host = unsafe { web.URL() }.and_then(|u| u.host()).map(|h| h.to_string()).unwrap_or_else(|| "This page".into());
    alert.setMessageText(&NSString::from_str(&format!("{host} says")));
    alert.setInformativeText(text);
    alert.addButtonWithTitle(&NSString::from_str("OK"));
    if cancel { alert.addButtonWithTitle(&NSString::from_str("Cancel")); }
    let input = field.map(|f| { let i = NSTextField::textFieldWithString(f, mtm); i.setFrame(NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(260.0, 24.0))); alert.setAccessoryView(Some(&i)); i });
    (alert.runModal() == NSAlertFirstButtonReturn).then(|| input.map(|i| i.stringValue()).unwrap_or_else(NSString::new))
}
extern "C-unwind" fn on_alert(_: &AnyObject, _: Sel, web: &WKWebView, text: &NSString, _: &WKFrameInfo, done: &Block<dyn Fn()>) { ask(web, text, None, false); done.call(()); }
extern "C-unwind" fn on_confirm(_: &AnyObject, _: Sel, web: &WKWebView, text: &NSString, _: &WKFrameInfo, done: &Block<dyn Fn(objc2::runtime::Bool)>) { done.call((ask(web, text, None, true).is_some().into(),)); }
extern "C-unwind" fn on_prompt(_: &AnyObject, _: Sel, web: &WKWebView, text: &NSString, old: Option<&NSString>, _: &WKFrameInfo, done: &Block<dyn Fn(*mut NSString)>) {
    let said = ask(web, text, Some(old.unwrap_or(&NSString::new())), true);
    done.call((said.as_ref().map_or(std::ptr::null_mut(), |s| Retained::as_ptr(s).cast_mut()),));
}
/// Adds the answers to the object wry has for such questions, and what happens when a small window closes itself.
fn answer_questions(web: &WKWebView) {
    unsafe {
        let Some(to) = web.UIDelegate() else { return };
        let class: *mut AnyClass = (objc2::ffi::object_getClass((&raw const *to).cast())).cast_mut();
        type Alert = extern "C-unwind" fn(&AnyObject, Sel, &WKWebView, &NSString, &WKFrameInfo, &Block<dyn Fn()>);
        type Confirm = extern "C-unwind" fn(&AnyObject, Sel, &WKWebView, &NSString, &WKFrameInfo, &Block<dyn Fn(objc2::runtime::Bool)>);
        type Prompt = extern "C-unwind" fn(&AnyObject, Sel, &WKWebView, &NSString, Option<&NSString>, &WKFrameInfo, &Block<dyn Fn(*mut NSString)>);
        for (name, what, types) in [
            (sel!(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:), std::mem::transmute::<Alert, Imp>(on_alert), c"v@:@@@@?"),
            (sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:), std::mem::transmute::<Confirm, Imp>(on_confirm), c"v@:@@@@?"),
            (sel!(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:), std::mem::transmute::<Prompt, Imp>(on_prompt), c"v@:@@@@@?"),
        ] { objc2::ffi::class_addMethod(class, name, what, types.as_ptr()); }
        type Close = extern "C-unwind" fn(&AnyObject, Sel, &WKWebView);
        objc2::ffi::class_addMethod(class, sel!(webViewDidClose:), std::mem::transmute::<Close, Imp>(on_close), c"v@:@".as_ptr());
        // The web view looks at what its delegate can do when it gets it.
        web.setUIDelegate(None);
        web.setUIDelegate(Some(&to));
    }
}
