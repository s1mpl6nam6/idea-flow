//! Extensions copied from Chrome, and what else came from there: settings, bookmarks and cookies. WebKit runs the extensions
//! (macOS 15.4 and later). To them the window of the app is a browser window and each tab of a browser pane is a tab.
use crate::browser::{self, View};
use crate::chrome;
use block2::{DynBlock, RcBlock};
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, NSObject, NSObjectProtocol, ProtocolObject};
use objc2::{AnyThread, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, sel};
use objc2_app_kit::{NSAlert, NSAlertFirstButtonReturn, NSBackingStoreType, NSControlStateValueOn, NSEvent, NSMenu, NSMenuItem, NSWindow, NSWindowStyleMask};
use objc2_foundation::{NSArray, NSDate, NSDictionary, NSError, NSHTTPCookie, NSMutableDictionary, NSPoint, NSRect, NSRectEdge, NSSet, NSSize, NSString, NSURL, ns_string};
use objc2_web_kit::*;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::ptr::NonNull;
use std::rc::Rc;
use std::sync::{Condvar, Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Url};

/* what is kept, in the data folder */

static DIR: OnceLock<PathBuf> = OnceLock::new();
static KEPT: Mutex<Value> = Mutex::new(Value::Null);
fn dir() -> PathBuf { DIR.get().cloned().unwrap_or_default() }
fn kept<T>(f: impl FnOnce(&mut Value) -> T) -> T { f(&mut KEPT.lock().unwrap_or_else(|e| e.into_inner())) }
fn save() -> Result<(), String> {
    let text = kept(|k| k.to_string());
    let write = || { std::fs::create_dir_all(dir())?; let new = dir().join("settings.new"); std::fs::write(&new, text)?; std::fs::rename(new, dir().join("settings.json")) };
    write().map_err(|e: std::io::Error| format!("Could not save the settings of the browser: {e}"))
}
fn files(id: &str) -> PathBuf { dir().join("extensions").join(id) }

/// What the page needs to know of it.
pub fn about() -> Value { kept(|k| json!({ "search": k["search"], "imported": k.is_object() })) }
pub fn downloads() -> Option<PathBuf> { kept(|k| k["downloads"].as_str().map(PathBuf::from)).filter(|d| d.is_dir()) }

/// Its zoom, as Chrome had it or as it was set here.
pub fn zoom(host: &str) -> f64 { kept(|k| k["zoom"][host].as_f64().or(k["usualZoom"].as_f64())).filter(|z| (0.25..=5.0).contains(z)).unwrap_or(1.0) }
/// way = 1, -1 or 0 for the usual size.
pub fn change_zoom(host: &str, way: i32) -> f64 {
    const STEPS: [f64; 16] = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0];
    let now = zoom(host);
    let to = match way { 0 => None, 1 => Some(STEPS.into_iter().find(|s| *s > now + 0.01).unwrap_or(5.0)), _ => Some(STEPS.into_iter().rev().find(|s| *s < now - 0.01).unwrap_or(0.25)) };
    kept(|k| {
        if !k["zoom"].is_object() { if !k.is_object() { *k = json!({}); } k["zoom"] = json!({}); }
        match to { Some(z) => k["zoom"][host] = json!(z), None => { k["zoom"].as_object_mut().unwrap().remove(host); } }
    });
    let _ = save();
    zoom(host)
}
/// Font sizes.
pub fn fonts(web: &WKWebView) {
    let (usual, smallest) = kept(|k| (k["font"].as_f64(), k["smallest"].as_f64()));
    unsafe {
        let p = web.configuration().preferences();
        if let Some(n) = smallest.filter(|n| (0.0..=72.0).contains(n)) { p.setMinimumFontSize(n); }
        // Not a public setting of WebKit.
        if let Some(n) = usual.filter(|n| (6.0..=72.0).contains(n)) && p.respondsToSelector(sel!(_setDefaultFontSize:)) { let _: () = msg_send![&*p, _setDefaultFontSize: n as usize]; }
    }
}

/* the parts WebKit talks to */

struct Loaded { ctx: Retained<WKWebExtensionContext>, name: String, button: bool }
struct Host { app: AppHandle, controller: Retained<WKWebExtensionController>, _delegate: Retained<Delegate>, window: Retained<Window> }
type Opened = RcBlock<dyn Fn(*mut ProtocolObject<dyn WKWebExtensionTab>, *mut NSError)>;
thread_local! {
    static HOST: RefCell<Option<Rc<Host>>> = const { RefCell::new(None) };
    static LOADED: RefCell<BTreeMap<String, Rc<Loaded>>> = const { RefCell::new(BTreeMap::new()) };
    static TABS: RefCell<BTreeMap<String, Retained<Tab>>> = const { RefCell::new(BTreeMap::new()) };
    /// Their names, pane by pane.
    static ORDER: RefCell<Vec<String>> = const { RefCell::new(vec![]) };
    /// The one used last.
    static ACTIVE: RefCell<String> = const { RefCell::new(String::new()) };
    /// An extension waits for the tab it asked for.
    static WAITING: RefCell<Option<Opened>> = const { RefCell::new(None) };
    /// Windows with a page of an extension, such as its options.
    static PAGES: RefCell<Vec<Retained<NSWindow>>> = const { RefCell::new(vec![]) };
}
fn host() -> Option<Rc<Host>> { HOST.with_borrow(|h| h.clone()) }
fn loaded(id: &str) -> Option<Rc<Loaded>> { LOADED.with_borrow(|l| l.get(id).cloned()) }
fn tab(id: &str) -> Option<Retained<Tab>> { TABS.with_borrow(|t| t.get(id).cloned()) }
pub fn order(all: Vec<String>) { ORDER.set(all); }
fn sorted() -> Vec<Retained<Tab>> {
    let mut all: Vec<Retained<Tab>> = TABS.with_borrow(|t| t.values().cloned().collect());
    ORDER.with_borrow(|o| all.sort_by_key(|t| o.iter().position(|n| n == t.ivars()).unwrap_or(usize::MAX)));
    all
}
fn active() -> Option<Retained<Tab>> { ACTIVE.with_borrow(|a| tab(a)).or_else(|| TABS.with_borrow(|t| t.values().next().cloned())) }
fn as_tab(t: &Retained<Tab>) -> Retained<ProtocolObject<dyn WKWebExtensionTab>> { ProtocolObject::from_retained(t.clone()) }

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "BluetreeTab"]
    #[ivars = String]
    struct Tab;
    unsafe impl NSObjectProtocol for Tab {}
    unsafe impl WKWebExtensionTab for Tab {
        #[unsafe(method_id(windowForWebExtensionContext:))]
        fn window(&self, _: &WKWebExtensionContext) -> Option<Retained<ProtocolObject<dyn WKWebExtensionWindow>>> { host().map(|h| ProtocolObject::from_retained(h.window.clone())) }
        #[unsafe(method(indexInWindowForWebExtensionContext:))]
        fn index(&self, _: &WKWebExtensionContext) -> usize { sorted().iter().position(|t| t.ivars() == self.ivars()).unwrap_or(0) }
        #[unsafe(method_id(webViewForWebExtensionContext:))]
        fn web(&self, _: &WKWebExtensionContext) -> Option<Retained<WKWebView>> { self.view().map(|v| v.wk()) }
        #[unsafe(method_id(titleForWebExtensionContext:))]
        fn title(&self, _: &WKWebExtensionContext) -> Option<Retained<NSString>> { self.view().and_then(|v| unsafe { v.wk().title() }) }
        #[unsafe(method_id(urlForWebExtensionContext:))]
        fn url(&self, _: &WKWebExtensionContext) -> Option<Retained<NSURL>> { self.view().and_then(|v| unsafe { v.wk().URL() }) }
        #[unsafe(method(isLoadingCompleteForWebExtensionContext:))]
        fn complete(&self, _: &WKWebExtensionContext) -> bool { self.view().is_none_or(|v| !unsafe { v.wk().isLoading() }) }
        #[unsafe(method(isSelectedForWebExtensionContext:))]
        fn selected(&self, _: &WKWebExtensionContext) -> bool { active().is_some_and(|t| t.ivars() == self.ivars()) }
        #[unsafe(method(sizeForWebExtensionContext:))]
        fn size(&self, _: &WKWebExtensionContext) -> NSSize { self.view().map_or(NSSize::new(0.0, 0.0), |v| v.wk().frame().size) }
        #[unsafe(method(zoomFactorForWebExtensionContext:))]
        fn zoom(&self, _: &WKWebExtensionContext) -> f64 { self.view().map_or(1.0, |v| unsafe { v.wk().pageZoom() }) }
        #[unsafe(method(setZoomFactor:forWebExtensionContext:completionHandler:))]
        fn set_zoom(&self, to: f64, _: &WKWebExtensionContext, done: &DynBlock<dyn Fn(*mut NSError)>) { if let Some(v) = self.view() { unsafe { v.wk().setPageZoom(to.clamp(0.25, 5.0)) } } done.call((std::ptr::null_mut(),)); }
        #[unsafe(method(loadURL:forWebExtensionContext:completionHandler:))]
        fn load(&self, url: &NSURL, ctx: &WKWebExtensionContext, done: &DynBlock<dyn Fn(*mut NSError)>) { if let Some(url) = url.absoluteString() { show(ctx, &url.to_string(), Some(self.ivars())); } done.call((std::ptr::null_mut(),)); }
        #[unsafe(method(reloadFromOrigin:forWebExtensionContext:completionHandler:))]
        fn reload(&self, _: bool, _: &WKWebExtensionContext, done: &DynBlock<dyn Fn(*mut NSError)>) { if let Some(v) = self.view() { unsafe { v.wk().reload(); } } done.call((std::ptr::null_mut(),)); }
        #[unsafe(method(activateForWebExtensionContext:completionHandler:))]
        fn activate(&self, _: &WKWebExtensionContext, done: &DynBlock<dyn Fn(*mut NSError)>) { if let Some(h) = host() { browser::to_page(&h.app, "goTab", self.ivars()); } done.call((std::ptr::null_mut(),)); }
        #[unsafe(method(closeForWebExtensionContext:completionHandler:))]
        fn close(&self, _: &WKWebExtensionContext, done: &DynBlock<dyn Fn(*mut NSError)>) { if let Some(h) = host() { browser::to_page(&h.app, "closeTab", self.ivars()); } done.call((std::ptr::null_mut(),)); }
        // A click on the extension's button lets it at the page, as in Chrome.
        #[unsafe(method(shouldGrantPermissionsOnUserGestureForWebExtensionContext:))]
        fn by_click(&self, _: &WKWebExtensionContext) -> bool { true }
    }
);
impl Tab {
    fn new(id: &str, mtm: MainThreadMarker) -> Retained<Self> { let t = Self::alloc(mtm).set_ivars(id.into()); unsafe { msg_send![super(t), init] } }
    fn view(&self) -> Option<Rc<View>> { browser::view(self.ivars()) }
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "BluetreeBrowserWindow"]
    struct Window;
    unsafe impl NSObjectProtocol for Window {}
    unsafe impl WKWebExtensionWindow for Window {
        #[unsafe(method_id(tabsForWebExtensionContext:))]
        fn tabs(&self, _: &WKWebExtensionContext) -> Retained<NSArray<ProtocolObject<dyn WKWebExtensionTab>>> { NSArray::from_retained_slice(&sorted().iter().map(as_tab).collect::<Vec<_>>()) }
        #[unsafe(method_id(activeTabForWebExtensionContext:))]
        fn active(&self, _: &WKWebExtensionContext) -> Option<Retained<ProtocolObject<dyn WKWebExtensionTab>>> { active().as_ref().map(as_tab) }
        #[unsafe(method(windowTypeForWebExtensionContext:))]
        fn kind(&self, _: &WKWebExtensionContext) -> WKWebExtensionWindowType { WKWebExtensionWindowType::Normal }
        #[unsafe(method(isPrivateForWebExtensionContext:))]
        fn private(&self, _: &WKWebExtensionContext) -> bool { false }
        #[unsafe(method(frameForWebExtensionContext:))]
        fn frame(&self, _: &WKWebExtensionContext) -> NSRect { host().and_then(|h| main(&h.app)).map_or(NSRect::ZERO, |w| w.frame()) }
        #[unsafe(method(focusForWebExtensionContext:completionHandler:))]
        fn focus(&self, _: &WKWebExtensionContext, done: &DynBlock<dyn Fn(*mut NSError)>) { if let Some(w) = host().and_then(|h| main(&h.app)) { w.makeKeyAndOrderFront(None); } done.call((std::ptr::null_mut(),)); }
    }
);
fn main(app: &AppHandle) -> Option<Retained<NSWindow>> { unsafe { Retained::retain(app.get_webview_window("main")?.ns_window().ok()?.cast::<NSWindow>()) } }

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "BluetreeExtensions"]
    struct Delegate;
    unsafe impl NSObjectProtocol for Delegate {}
    unsafe impl WKWebExtensionControllerDelegate for Delegate {
        #[unsafe(method_id(webExtensionController:openWindowsForExtensionContext:))]
        fn windows(&self, _: &WKWebExtensionController, _: &WKWebExtensionContext) -> Retained<NSArray<ProtocolObject<dyn WKWebExtensionWindow>>> { NSArray::from_retained_slice(&host().map(|h| ProtocolObject::from_retained(h.window.clone())).into_iter().collect::<Vec<_>>()) }
        #[unsafe(method_id(webExtensionController:focusedWindowForExtensionContext:))]
        fn focused(&self, _: &WKWebExtensionController, _: &WKWebExtensionContext) -> Option<Retained<ProtocolObject<dyn WKWebExtensionWindow>>> { host().map(|h| ProtocolObject::from_retained(h.window.clone())) }
        #[unsafe(method(webExtensionController:openNewTabUsingConfiguration:forExtensionContext:completionHandler:))]
        fn new_tab(&self, _: &WKWebExtensionController, how: &WKWebExtensionTabConfiguration, ctx: &WKWebExtensionContext, done: &DynBlock<dyn Fn(*mut ProtocolObject<dyn WKWebExtensionTab>, *mut NSError)>) {
            // Many greet the person with a page when they are installed. An import would open one tab for each.
            if QUIET.lock().unwrap().is_some_and(|q| q.elapsed() < Duration::from_secs(10)) { return done.call((std::ptr::null_mut(), std::ptr::null_mut())) }
            // Only the last one that asked can be told which tab it got.
            if let Some(old) = WAITING.take() { old.call((std::ptr::null_mut(), std::ptr::null_mut())); }
            let url = unsafe { how.url() }.and_then(|u| u.absoluteString()).map(|u| u.to_string());
            if url.is_some_and(|u| show(ctx, &u, None)) { WAITING.set(Some(done.copy())); } else { done.call((std::ptr::null_mut(), std::ptr::null_mut())); }
        }
        #[unsafe(method(webExtensionController:openOptionsPageForExtensionContext:completionHandler:))]
        fn options(&self, _: &WKWebExtensionController, ctx: &WKWebExtensionContext, done: &DynBlock<dyn Fn(*mut NSError)>) { options(ctx); done.call((std::ptr::null_mut(),)); }
        #[unsafe(method(webExtensionController:promptForPermissions:inTab:forExtensionContext:completionHandler:))]
        fn permissions(&self, _: &WKWebExtensionController, all: &NSSet<WKWebExtensionPermission>, _: Option<&ProtocolObject<dyn WKWebExtensionTab>>, ctx: &WKWebExtensionContext, done: &DynBlock<dyn Fn(NonNull<NSSet<WKWebExtensionPermission>>, *mut NSDate)>) {
            let what: Vec<String> = all.iter().map(|p| p.to_string()).collect();
            let none = NSSet::new();
            done.call((NonNull::from(if allow(ctx, &format!("It asks to use: {}.", what.join(", "))) { all } else { &*none }), std::ptr::null_mut()));
        }
        #[unsafe(method(webExtensionController:promptForPermissionToAccessURLs:inTab:forExtensionContext:completionHandler:))]
        fn urls(&self, _: &WKWebExtensionController, all: &NSSet<NSURL>, _: Option<&ProtocolObject<dyn WKWebExtensionTab>>, ctx: &WKWebExtensionContext, done: &DynBlock<dyn Fn(NonNull<NSSet<NSURL>>, *mut NSDate)>) {
            let mut what: Vec<String> = all.iter().filter_map(|u| Some(u.host()?.to_string())).collect(); what.sort(); what.dedup();
            let none = NSSet::new();
            done.call((NonNull::from(if allow(ctx, &format!("It asks to read and change what you see on: {}.", what.join(", "))) { all } else { &*none }), std::ptr::null_mut()));
        }
        #[unsafe(method(webExtensionController:promptForPermissionMatchPatterns:inTab:forExtensionContext:completionHandler:))]
        fn patterns(&self, _: &WKWebExtensionController, all: &NSSet<WKWebExtensionMatchPattern>, _: Option<&ProtocolObject<dyn WKWebExtensionTab>>, ctx: &WKWebExtensionContext, done: &DynBlock<dyn Fn(NonNull<NSSet<WKWebExtensionMatchPattern>>, *mut NSDate)>) {
            let what: Vec<String> = all.iter().map(|p| unsafe { p.string() }.to_string()).collect();
            let none = NSSet::new();
            done.call((NonNull::from(if allow(ctx, &format!("It asks to read and change what you see on: {}.", what.join(", "))) { all } else { &*none }), std::ptr::null_mut()));
        }
        #[unsafe(method(webExtensionController:presentPopupForAction:forExtensionContext:completionHandler:))]
        fn popup(&self, _: &WKWebExtensionController, action: &WKWebExtensionAction, _: &WKWebExtensionContext, done: &DynBlock<dyn Fn(*mut NSError)>) {
            // Under the button in the bar, which is right above the top right corner of the site.
            if let Some(over) = active().and_then(|t| t.view()).filter(|v| v.shown()).map(|v| v.wk()) && let Some(p) = unsafe { action.popupPopover() } {
                let at = NSRect::new(NSPoint::new((over.bounds().size.width - 60.0).max(0.0), 0.0), NSSize::new(32.0, 1.0));
                p.showRelativeToRect_ofView_preferredEdge(at, &over, if over.isFlipped() { NSRectEdge::MaxY } else { NSRectEdge::MinY });
                if let Some(w) = p.contentViewController().and_then(|c| c.view().window()) { w.makeKeyWindow(); }
            }
            done.call((std::ptr::null_mut(),));
        }
    }
);

fn name(ctx: &WKWebExtensionContext) -> String { unsafe { ctx.webExtension().displayName() }.map_or_else(|| "An extension".into(), |n| n.to_string()) }
fn allow(ctx: &WKWebExtensionContext, text: &str) -> bool { sure(&format!("Allow “{}”?", name(ctx)), text, "Allow", "Don’t Allow") }
fn sure(title: &str, text: &str, yes: &str, no: &str) -> bool {
    let Some(mtm) = MainThreadMarker::new() else { return false };
    let a = NSAlert::new(mtm);
    a.setMessageText(&NSString::from_str(title));
    a.setInformativeText(&NSString::from_str(text));
    a.addButtonWithTitle(&NSString::from_str(yes));
    a.addButtonWithTitle(&NSString::from_str(no));
    a.runModal() == NSAlertFirstButtonReturn
}

/// Opens an address an extension asked for. True = it gets a new tab. Its own pages need a web view of their own kind, so they get a window.
fn show(ctx: &WKWebExtensionContext, url: &str, pane: Option<&str>) -> bool {
    let Some(h) = host() else { return false };
    let Ok(to) = Url::parse(url) else { return false };
    if matches!(to.scheme(), "http" | "https") {
        match pane.and_then(browser::view) {
            Some(v) => { v.go(url); false }
            None => { let id = active().map(|t| t.ivars().clone()).unwrap_or_default(); browser::open_tab(&h.app, &id, url, true); !id.is_empty() }
        }
    } else {
        if let Some(url) = NSURL::URLWithString(&NSString::from_str(url)) && let Some(base) = unsafe { ctx.baseURL() }.host() && url.host() == Some(base) { page(ctx, &url); }
        false
    }
}
fn options(ctx: &WKWebExtensionContext) { if let Some(url) = unsafe { ctx.optionsPageURL() } { page(ctx, &url); } }
fn page(ctx: &WKWebExtensionContext, url: &NSURL) {
    let (Some(mtm), Some(how)) = (MainThreadMarker::new(), unsafe { ctx.webViewConfiguration() }) else { return };
    let size = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(900.0, 680.0));
    unsafe {
        let web = WKWebView::initWithFrame_configuration(WKWebView::alloc(mtm), size, &how);
        let w = NSWindow::initWithContentRect_styleMask_backing_defer(NSWindow::alloc(mtm), size, NSWindowStyleMask::Titled | NSWindowStyleMask::Closable | NSWindowStyleMask::Resizable | NSWindowStyleMask::Miniaturizable, NSBackingStoreType::Buffered, false);
        w.setReleasedWhenClosed(false);
        w.setTitle(&NSString::from_str(&name(ctx)));
        w.setContentView(Some(&web));
        web.loadRequest(&objc2_foundation::NSURLRequest::requestWithURL(url));
        w.center();
        w.makeKeyAndOrderFront(None);
        PAGES.with_borrow_mut(|p| { p.retain(|w| w.isVisible() || w.isMiniaturized()); p.push(w); });
    }
}

/* what the web views tell. Nothing of this does anything before macOS 15.4 */

/// What a new web view needs so that extensions work in it.
pub fn configuration(mtm: MainThreadMarker) -> Retained<WKWebViewConfiguration> {
    unsafe {
        let c = WKWebViewConfiguration::new(mtm);
        if let Some(h) = host() { c.setWebExtensionController(Some(&h.controller)); }
        c
    }
}
pub fn opened(id: &str) {
    let (Some(h), Some(mtm)) = (host(), MainThreadMarker::new()) else { return };
    let t = Tab::new(id, mtm);
    TABS.with_borrow_mut(|all| all.insert(id.into(), t.clone()));
    let t = as_tab(&t);
    unsafe { h.controller.didOpenTab(&t); }
    if let Some(done) = WAITING.take() { done.call((Retained::as_ptr(&t).cast_mut(), std::ptr::null_mut())); }
}
pub fn closed(id: &str) {
    let Some(t) = TABS.with_borrow_mut(|all| all.remove(id)) else { return };
    if let Some(h) = host() { unsafe { h.controller.didCloseTab_windowIsClosing(&as_tab(&t), false); } }
}
pub fn entered(id: &str) {
    let old = active();
    if ACTIVE.with_borrow(|a| a == id) { return }
    ACTIVE.set(id.into());
    if let (Some(h), Some(t)) = (host(), tab(id)) { unsafe { h.controller.didActivateTab_previousActiveTab(&as_tab(&t), old.filter(|o| o.ivars() != id).as_ref().map(as_tab).as_deref()); } }
}
pub fn changed(id: &str) {
    if let (Some(h), Some(t)) = (host(), tab(id)) { unsafe { h.controller.didChangeTabProperties_forTab(WKWebExtensionTabChangedProperties::Loading | WKWebExtensionTabChangedProperties::Title | WKWebExtensionTabChangedProperties::URL, &as_tab(&t)); } }
}
/// A keyboard shortcut of an extension.
pub fn key(e: &NSEvent) -> bool { LOADED.with_borrow(|l| l.values().cloned().collect::<Vec<_>>()).iter().any(|l| unsafe { l.ctx.performCommandForEvent(e) }) }

/* start */

/// Until the extensions are there, a site would open without them.
static READY: (Mutex<bool>, Condvar) = (Mutex::new(false), Condvar::new());
pub fn wait() { let _ = READY.1.wait_timeout_while(READY.0.lock().unwrap(), Duration::from_secs(4), |ready| !*ready); }
fn ready() { *READY.0.lock().unwrap() = true; READY.1.notify_all(); }

pub fn start(app: &AppHandle, data: PathBuf) {
    let _ = DIR.set(data.join("browser"));
    if let Some(k) = std::fs::read(dir().join("settings.json")).ok().and_then(|t| serde_json::from_slice(&t).ok()) { kept(|now| *now = k); }
    let Some(mtm) = MainThreadMarker::new().filter(|_| AnyClass::get(c"WKWebExtensionController").is_some()) else { return ready() };
    unsafe {
        // The same addresses as in Chrome, since sites and extensions name each other by them.
        WKWebExtensionMatchPattern::registerCustomURLScheme(ns_string!("chrome-extension"), mtm);
        let how = WKWebExtensionControllerConfiguration::defaultConfiguration(mtm);
        let controller = WKWebExtensionController::initWithConfiguration(WKWebExtensionController::alloc(mtm), &how);
        let delegate: Retained<Delegate> = msg_send![Delegate::alloc(mtm), init];
        let window: Retained<Window> = msg_send![Window::alloc(mtm), init];
        controller.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        HOST.set(Some(Rc::new(Host { app: app.clone(), controller: controller.clone(), _delegate: delegate, window: window.clone() })));
        controller.didOpenWindow(ProtocolObject::from_ref(&*window));
        controller.didFocusWindow(Some(ProtocolObject::from_ref(&*window)));
    }
    let on: Vec<(String, bool)> = kept(|k| k["extensions"].as_array().into_iter().flatten().filter(|e| e["on"] == true).filter_map(|e| Some((e["id"].as_str()?.to_string(), e["held"] == true))).collect());
    let left = Rc::new(Cell::new(on.len()));
    if on.is_empty() { ready(); }
    for (id, held) in on {
        let left = left.clone();
        load(&id, held, move |r| { if let Err(e) = r { eprintln!("{e}"); } left.set(left.get() - 1); if left.get() == 0 { ready(); } });
    }
}

/// held = it may not read sites until its button is clicked or the person allows it.
fn load(id: &str, held: bool, done: impl Fn(Result<Vec<String>, String>) + 'static) {
    let Some(mtm) = MainThreadMarker::new().filter(|_| host().is_some()) else { return done(Err("Extensions need macOS 15.4 or later.".into())) };
    unload(id);
    let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(&files(id).to_string_lossy()), true);
    let id = id.to_string();
    let made = RcBlock::new(move |ext: *mut WKWebExtension, e: *mut NSError| {
        let why = |e: &NSError| e.localizedDescription().to_string();
        let Some(ext) = (unsafe { ext.as_ref() }) else { return done(Err(unsafe { e.as_ref() }.map_or("It could not be read.".into(), why))) };
        done(unsafe {
            let ctx = WKWebExtensionContext::contextForExtension(ext);
            ctx.setUniqueIdentifier(&NSString::from_str(&id));
            if let Some(base) = NSURL::URLWithString(&NSString::from_str(&format!("chrome-extension://{id}/"))) { ctx.setBaseURL(&base); }
            // The person let it have these in Chrome.
            for p in ext.requestedPermissions().iter() { ctx.setPermissionStatus_forPermission(WKWebExtensionContextPermissionStatus::GrantedExplicitly, &p); }
            if !held { for p in ext.allRequestedMatchPatterns().iter() { ctx.setPermissionStatus_forMatchPattern(WKWebExtensionContextPermissionStatus::GrantedExplicitly, &p); } }
            let m = ext.manifest();
            let button = ["action", "browser_action", "page_action"].iter().any(|k| m.objectForKey(&NSString::from_str(k)).is_some());
            match host().ok_or_else(|| "The window is closed.".to_string()).and_then(|h| h.controller.loadExtensionContext_error(&ctx).map_err(|e| why(&e))) {
                Err(e) => Err(e),
                Ok(()) => {
                    if ext.hasBackgroundContent() { let id = id.clone(); ctx.loadBackgroundContentWithCompletionHandler(&RcBlock::new(move |e: *mut NSError| if let Some(e) = e.as_ref() { eprintln!("Extension {id}: {}", e.localizedDescription()); })); }
                    let wrong = ext.errors().iter().chain(ctx.errors().iter()).map(|e| why(&e)).collect();
                    LOADED.with_borrow_mut(|l| l.insert(id.clone(), Rc::new(Loaded { name: name(&ctx), ctx, button })));
                    Ok(wrong)
                }
            }
        });
    });
    unsafe { WKWebExtension::extensionWithResourceBaseURL_completionHandler(&url, &made, mtm); }
}
fn unload(id: &str) {
    let old = LOADED.with_borrow_mut(|l| l.remove(id));
    if let (Some(l), Some(h)) = (old, host()) { let _ = unsafe { h.controller.unloadExtensionContext_error(&l.ctx) }; }
}

/* the menus in the bar */

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "BluetreeMenu"]
    #[ivars = Cell<isize>]
    struct Chosen;
    impl Chosen {
        #[unsafe(method(chosen:))]
        fn chosen(&self, item: &NSMenuItem) { self.ivars().set(item.tag()); }
    }
);
enum Does { Press(String), Options(String), Switch(String, bool), Remove(String), Import, Open(String) }
struct Menu { mtm: MainThreadMarker, to: Retained<Chosen>, does: Vec<Does> }
impl Menu {
    fn new(mtm: MainThreadMarker) -> Menu { let to = Chosen::alloc(mtm).set_ivars(Cell::new(0)); Menu { mtm, to: unsafe { msg_send![super(to), init] }, does: vec![] } }
    fn list(&self) -> Retained<NSMenu> { let m = NSMenu::new(self.mtm); m.setAutoenablesItems(false); m }
    fn item(&mut self, menu: &NSMenu, title: &str, does: Option<Does>) -> Retained<NSMenuItem> {
        let short: String = if title.chars().count() > 60 { title.chars().take(59).chain(['…']).collect() } else { title.into() };
        let i = unsafe { NSMenuItem::initWithTitle_action_keyEquivalent(NSMenuItem::alloc(self.mtm), &NSString::from_str(&short), does.is_some().then_some(sel!(chosen:)), ns_string!("")) };
        i.setEnabled(does.is_some());
        if let Some(d) = does { self.does.push(d); i.setTag(self.does.len() as isize); unsafe { i.setTarget(Some(&self.to)); } }
        menu.addItem(&i);
        i
    }
    fn folder(&mut self, menu: &NSMenu, title: &str) -> Retained<NSMenu> { let (i, m) = (self.item(menu, title, None), self.list()); i.setEnabled(true); i.setSubmenu(Some(&m)); m }
    fn marks(&mut self, menu: &NSMenu, items: &Value) {
        for b in items.as_array().into_iter().flatten() {
            let name = b["name"].as_str().filter(|n| !n.trim().is_empty());
            match b["url"].as_str() {
                Some(u) => { self.item(menu, name.unwrap_or(u), Some(Does::Open(u.into()))); }
                None => { let m = self.folder(menu, name.unwrap_or("Folder")); self.marks(&m, &b["items"]); if m.numberOfItems() == 0 { self.item(&m, "Empty", None); } }
            }
        }
    }
    /// Shows it and waits. x and y are in the page of the window.
    fn ask(mut self, app: &AppHandle, menu: &NSMenu, x: f64, y: f64) -> Option<Does> {
        let w = main(app)?;
        let (f, inside) = (w.frame(), w.contentLayoutRect());
        menu.popUpMenuPositioningItem_atLocation_inView(None, NSPoint::new(f.origin.x + x, f.origin.y + inside.origin.y + inside.size.height - y), None);
        let n = self.to.ivars().get();
        (n > 0).then(|| self.does.swap_remove(n as usize - 1))
    }
}

pub fn menu(app: &AppHandle, what: &str, pane: &str, x: f64, y: f64) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let mut m = Menu::new(mtm);
    let top = m.list();
    if what == "bookmarks" {
        let k = kept(|k| k.clone());
        if let Some(h) = k["home"].as_str() { m.item(&top, "Home page", Some(Does::Open(h.into()))); }
        if k["start"].as_array().is_some_and(|s| !s.is_empty()) { let s = m.folder(&top, "Startup pages"); for u in k["start"].as_array().into_iter().flatten().filter_map(Value::as_str) { m.item(&s, u, Some(Does::Open(u.into()))); } }
        if top.numberOfItems() > 0 { top.addItem(&NSMenuItem::separatorItem(mtm)); }
        let n = top.numberOfItems();
        m.marks(&top, &k["bookmarks"]);
        if top.numberOfItems() == n { m.item(&top, "No bookmarks", None); }
    } else {
        entered(pane);
        let t = tab(pane).as_ref().map(as_tab);
        let all = kept(|k| k["extensions"].as_array().cloned().unwrap_or_default());
        for e in &all {
            let Some((id, l)) = e["id"].as_str().and_then(|id| Some((id, loaded(id)?))) else { continue };
            let action = unsafe { l.ctx.actionForTab(t.as_deref()) }.filter(|_| l.button);
            let badge = action.as_ref().map(|a| unsafe { a.badgeText() }.to_string()).filter(|b| !b.is_empty());
            let can = t.is_some() && action.as_ref().is_some_and(|a| unsafe { a.isEnabled() });
            let title = match &badge { Some(b) => format!("{} ({b})", l.name), None => l.name.clone() };
            let i = m.item(&top, &title, can.then(|| Does::Press(id.into())));
            let size = NSSize::new(16.0, 16.0);
            if let Some(icon) = unsafe { action.and_then(|a| a.iconForSize(size)).or_else(|| l.ctx.webExtension().iconForSize(size)) } { icon.setSize(size); i.setImage(Some(&icon)); }
        }
        if top.numberOfItems() == 0 { m.item(&top, "No extensions", None); }
        top.addItem(&NSMenuItem::separatorItem(mtm));
        if !all.is_empty() {
            let manage = m.folder(&top, "Manage");
            for e in &all {
                let Some(id) = e["id"].as_str() else { continue };
                let (on, one) = (e["on"] == true, m.folder(&manage, e["name"].as_str().unwrap_or(id)));
                let i = m.item(&one, "On", Some(Does::Switch(id.into(), !on)));
                if on { i.setState(NSControlStateValueOn); }
                if loaded(id).is_some_and(|l| unsafe { l.ctx.optionsPageURL() }.is_some()) { m.item(&one, "Options…", Some(Does::Options(id.into()))); }
                m.item(&one, "Remove…", Some(Does::Remove(id.into())));
            }
        }
        m.item(&top, "Import from Chrome…", Some(Does::Import));
    }
    let Some(does) = m.ask(app, &top, x, y) else { return };
    match does {
        Does::Open(url) => browser::show_in(app, pane, &url),
        Does::Import => browser::to_page(app, "chrome", pane),
        Does::Press(id) => if let Some(l) = loaded(&id) { *QUIET.lock().unwrap() = None; unsafe { l.ctx.performActionForTab(tab(pane).as_ref().map(as_tab).as_deref()); } },
        Does::Options(id) => if let Some(l) = loaded(&id) { options(&l.ctx); },
        Does::Switch(id, on) => {
            let held = kept(|k| { let e = k["extensions"].as_array_mut()?.iter_mut().find(|e| e["id"] == *id)?; e["on"] = json!(on); Some(e["held"] == true) }).unwrap_or(false);
            let _ = save();
            if on { let app = app.clone(); let pane = pane.to_string(); load(&id, held, move |r| if let Err(e) = r { browser::notice(&app, &pane, &format!("The extension could not start: {e}")); }); } else { unload(&id); }
        }
        Does::Remove(id) => {
            let name = loaded(&id).map_or_else(|| "this extension".into(), |l| format!("“{}”", l.name));
            if !sure(&format!("Remove {name} from Bluetree?"), "It stays in Chrome, and you can import it again.", "Remove", "Cancel") { return }
            unload(&id);
            kept(|k| if let Some(all) = k["extensions"].as_array_mut() { all.retain(|e| e["id"] != *id); });
            let _ = save();
            if chrome::is_id(&id) { let _ = std::fs::remove_dir_all(files(&id)); }
        }
    }
}

/// When the last extension was imported.
static QUIET: Mutex<Option<Instant>> = Mutex::new(None);

/* import. Not on the main thread, since macOS may ask the person something on the way */

pub fn import(app: &AppHandle, ask: &Value) -> Result<Value, String> {
    static BUSY: Mutex<()> = Mutex::new(());
    let _one = BUSY.try_lock().map_err(|_| "An import is already running.")?;
    let profile = ask["profile"].as_str().ok_or("Choose a Chrome profile.")?;
    let (mut did, mut not) = (vec![], vec![]);
    if ask["settings"] == true {
        let s = chrome::settings_of(profile)?;
        did.push(format!("Settings and {} bookmarks", chrome::count(&s["bookmarks"])));
        kept(|k| { if !k.is_object() { *k = json!({}); } for (key, v) in s.as_object().into_iter().flatten() { k[key] = v.clone(); } });
        save()?;
        on_main(app, |_, done| { browser::refresh(); done(()); })?;
    }
    if ask["cookies"] == true {
        match chrome::cookies(profile) {
            Err(e) => not.push(e),
            Ok(c) => {
                let (n, left) = (c.all.len(), c.left);
                on_main(app, move |_, done| give(c.all, done))?;
                did.push(format!("{n} cookies"));
                if left > 0 { not.push(format!("{left} cookies could not be copied.")); }
            }
        }
    }
    let wanted: Vec<&str> = ask["extensions"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let mut names = vec![];
    for e in if wanted.is_empty() { vec![] } else { chrome::extensions_of(profile)? }.into_iter().filter(|e| wanted.contains(&&*e.id)) {
        let (new, at) = (dir().join("extensions").join(format!("{}.new", e.id)), files(&e.id));
        let _ = std::fs::remove_dir_all(&new);
        if let Err(why) = chrome::copy(&e.at, &new) { let _ = std::fs::remove_dir_all(&new); not.push(format!("{}: could not be copied ({why}).", e.name)); continue }
        let (id, held) = (e.id.clone(), e.held);
        *QUIET.lock().unwrap() = Some(Instant::now());
        let r = on_main(app, move |_, done| {
            unload(&id);
            let _ = std::fs::remove_dir_all(&at);
            if let Err(e) = std::fs::rename(&new, &at) { return done(Err(e.to_string())) }
            load(&id, held, done);
        })?;
        match r {
            Err(why) => { let _ = std::fs::remove_dir_all(files(&e.id)); kept(|k| if let Some(all) = k["extensions"].as_array_mut() { all.retain(|o| o["id"] != *e.id); }); not.push(format!("{}: {why}", e.name)); }
            Ok(wrong) => {
                kept(|k| {
                    if !k.is_object() { *k = json!({}); }
                    if !k["extensions"].is_array() { k["extensions"] = json!([]); }
                    let all = k["extensions"].as_array_mut().unwrap();
                    all.retain(|o| o["id"] != *e.id);
                    all.push(json!({ "id": e.id, "name": e.name, "on": true, "held": e.held }));
                });
                // Mostly small faults of the manifest that do no harm, so they are for whoever looks into it.
                for w in wrong { eprintln!("Extension {}: {w}", e.id); }
                let lacks: Vec<&str> = e.lacks.iter().map(String::as_str).filter(|l| *l != "nativeMessaging").collect();
                if lacks.len() < e.lacks.len() { not.push(format!("{}: works with another app on your Mac, which cannot connect to Bluetree.", e.name)); }
                if !lacks.is_empty() { not.push(format!("{}: may not fully work, since WebKit has no {}.", e.name, lacks.join(", "))); }
                names.push(e.name);
            }
        }
        save()?;
    }
    if !names.is_empty() { did.push(format!("Extensions: {}", names.join(", "))); }
    Ok(json!({ "did": did, "not": not }))
}
/// Does it on the main thread and waits until it says it is done.
fn on_main<T: Send + 'static>(app: &AppHandle, f: impl FnOnce(&AppHandle, Box<dyn Fn(T)>) + Send + 'static) -> Result<T, String> {
    let ((tx, rx), handle) = (mpsc::channel(), app.clone());
    app.run_on_main_thread(move || f(&handle, Box::new(move |t| { let _ = tx.send(t); }))).map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(60)).map_err(|_| "The browser did not answer.".into())
}
/// Puts cookies where all web views look for them.
fn give(all: Vec<chrome::Cookie>, done: Box<dyn Fn(())>) {
    let Some(mtm) = MainThreadMarker::new() else { return };
    let store = unsafe { WKWebsiteDataStore::defaultDataStore(mtm).httpCookieStore() };
    let made: Vec<Retained<NSHTTPCookie>> = all.iter().filter_map(cookie).collect();
    if made.is_empty() { return done(()) }
    let left = Cell::new(made.len());
    let each = RcBlock::new(move || { left.set(left.get() - 1); if left.get() == 0 { done(()); } });
    for c in &made { unsafe { store.setCookie_completionHandler(c, Some(&each)); } }
}
fn cookie(c: &chrome::Cookie) -> Option<Retained<NSHTTPCookie>> {
    let d: Retained<NSMutableDictionary<NSString, AnyObject>> = NSMutableDictionary::new();
    let put = |k: &str, v: &AnyObject| { let _: () = unsafe { msg_send![&*d, setObject: v, forKey: &*NSString::from_str(k)] }; };
    // With a dot in front the domain holds for what is under it too, as in Chrome.
    for (k, v) in [("Domain", &c.host), ("Path", &c.path), ("Name", &c.name), ("Value", &c.value)] { put(k, &NSString::from_str(v)); }
    if c.secure { put("Secure", ns_string!("TRUE")); }
    if !c.script { put("HttpOnly", ns_string!("TRUE")); }
    if let Some(s) = match c.same { 1 => Some("lax"), 2 => Some("strict"), _ => None } { put("SameSite", &NSString::from_str(s)); }
    if let Some(u) = c.until { put("Expires", &NSDate::initWithTimeIntervalSince1970(NSDate::alloc(), u)); }
    let d: &NSDictionary<NSString, AnyObject> = &d;
    unsafe { NSHTTPCookie::cookieWithProperties(d) }
}
