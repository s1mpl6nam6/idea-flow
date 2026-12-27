//! Reads what Chrome keeps on this Mac, for a copy in Bluetree. Nothing of Chrome's is changed. Cookies go from here to the
//! web views only: the page hears how many there were, never what is in them.
use serde_json::{Map, Value, json};
use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub const NO_ACCESS: &str = "macOS did not let Bluetree read Chrome's folder.";
/// What WebKit knows, from WKWebExtensionPermission. nativeMessaging is there too, but needs the other app to know Bluetree.
const KNOWN: [&str; 16] = ["activeTab", "alarms", "clipboardWrite", "contextMenus", "cookies", "declarativeNetRequest", "declarativeNetRequestFeedback", "declarativeNetRequestWithHostAccess", "menus", "scripting", "storage", "tabs", "unlimitedStorage", "webNavigation", "webRequest", "favicon"];

fn root() -> Result<PathBuf, String> {
    Ok(PathBuf::from(std::env::var_os("HOME").ok_or("There is no home folder.")?).join("Library/Application Support/Google/Chrome"))
}
fn read(file: &Path) -> Result<Value, String> {
    let text = std::fs::read_to_string(file).map_err(|e| match e.kind() {
        std::io::ErrorKind::PermissionDenied => NO_ACCESS.to_string(),
        std::io::ErrorKind::NotFound => "Chrome has no data on this Mac.".into(),
        _ => format!("Could not read Chrome's {}: {e}", file.file_name().unwrap_or_default().display()),
    })?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("Could not read Chrome's {}: {e}", file.file_name().unwrap_or_default().display()))
}
/// Folder and name of each profile, the one used last first.
fn profiles(root: &Path) -> Result<Vec<(String, String)>, String> {
    let all = read(&root.join("Local State"))?;
    let last = all["profile"]["last_used"].as_str().unwrap_or("Default");
    let mut out: Vec<(String, String)> = all["profile"]["info_cache"].as_object().into_iter().flatten()
        .filter(|(dir, _)| !dir.contains(['/', '\\']) && *dir != ".." && root.join(dir).join("Preferences").exists())
        .map(|(dir, p)| (dir.clone(), p["name"].as_str().filter(|n| !n.is_empty()).unwrap_or(dir).to_string())).collect();
    out.sort_by_key(|(dir, _)| dir != last);
    if out.is_empty() { Err("Chrome has no profile on this Mac.".into()) } else { Ok(out) }
}
/// The folder of a profile that is there. The name comes from the page.
fn folder(name: &str) -> Result<PathBuf, String> {
    let root = root()?;
    profiles(&root)?.iter().any(|(dir, _)| dir == name).then(|| root.join(name)).ok_or_else(|| "Chrome does not have that profile.".into())
}

/// All there is to choose from.
pub fn found() -> Result<Value, String> {
    let root = root()?;
    let all = profiles(&root)?.into_iter().map(|(dir, name)| {
        let at = root.join(&dir);
        let (s, ext) = (settings(&at)?, extensions(&at)?);
        Ok(json!({ "id": dir, "name": name, "bookmarks": count(&s["bookmarks"]), "zoom": s["zoom"].as_object().map_or(0, Map::len), "search": s["search"]["name"],
            "extensions": ext.iter().map(|e| json!({ "id": e.id, "name": e.name, "on": e.on, "lacks": e.lacks })).collect::<Vec<_>>() }))
    }).collect::<Result<Vec<_>, String>>()?;
    Ok(json!({ "profiles": all }))
}
pub fn count(marks: &Value) -> usize { marks.as_array().into_iter().flatten().map(|m| if m["url"].is_string() { 1 } else { count(&m["items"]) }).sum() }

/* settings */

fn preferences(at: &Path) -> Result<(Value, Value), String> {
    let safe = at.join("Secure Preferences");
    Ok((read(&at.join("Preferences"))?, if safe.exists() { read(&safe)? } else { Value::Null }))
}
pub fn settings_of(profile: &str) -> Result<Value, String> { settings(&folder(profile)?) }
fn settings(at: &Path) -> Result<Value, String> {
    let (open, safe) = preferences(at)?;
    let get = |path: &str| [&open, &safe].into_iter().find_map(|p| p.pointer(path).filter(|v| !v.is_null())).cloned().unwrap_or(Value::Null);
    let factor = |level: f64| (1.2f64.powf(level) * 100.0).round() / 100.0;
    let mut zoom = Map::new();
    for sites in get("/partition/per_host_zoom_levels").as_object().into_iter().flatten().filter_map(|(_, v)| v.as_object()) {
        for (host, z) in sites { if let Some(level) = z["zoom_level"].as_f64().or(z.as_f64()) && !host.is_empty() { zoom.insert(host.clone(), json!(factor(level))); } }
    }
    let usual = get("/partition/default_zoom_level");
    let usual = usual.as_f64().or_else(|| usual.as_object()?.values().next()?.as_f64()).map(factor);
    let engine = [get("/default_search_provider_data/template_url_data"), get("/default_search_provider_data/mirrored_template_url_data")].into_iter().find_map(|e| search(&e));
    let home = get("/homepage").as_str().filter(|h| h.starts_with("http") && get("/homepage_is_newtabpage") != true).map(String::from);
    // 4 = opens certain pages, 5 = those and the ones from last time.
    let start: Vec<Value> = if matches!(get("/session/restore_on_startup").as_i64(), Some(4 | 5)) { get("/session/startup_urls").as_array().cloned().unwrap_or_default() } else { vec![] };
    let marks = at.join("Bookmarks");
    let marks = if marks.exists() { read(&marks)? } else { Value::Null };
    let bookmarks: Vec<Value> = ["bookmark_bar", "other", "synced"].iter().flat_map(|r| {
        let items = tidy(&marks["roots"][r]["children"]);
        // The bar comes first and as it is, the rest in folders.
        if *r == "bookmark_bar" || items.is_empty() { items } else { vec![json!({ "name": marks["roots"][r]["name"].as_str().unwrap_or("Other bookmarks"), "items": items })] }
    }).collect();
    Ok(json!({ "zoom": zoom, "usualZoom": usual, "search": engine, "home": home, "start": start, "bookmarks": bookmarks, "downloads": get("/download/default_directory"),
        "font": get("/webkit/webprefs/default_font_size"), "smallest": get("/webkit/webprefs/minimum_font_size") }))
}
fn tidy(items: &Value) -> Vec<Value> {
    items.as_array().into_iter().flatten().filter_map(|b| match b["type"].as_str() {
        Some("folder") => Some(json!({ "name": b["name"], "items": tidy(&b["children"]) })),
        _ => b["url"].as_str().filter(|u| u.starts_with("http://") || u.starts_with("https://")).map(|u| json!({ "name": b["name"], "url": u })),
    }).collect()
}
/// Name and address of the search engine, with %s for the words. None = Google.
fn search(e: &Value) -> Option<Value> {
    let url = e["url"].as_str()?;
    if url.contains("{google:base") || !url.starts_with("http") || !url.contains("{searchTerms}") { return None }
    let mut out = String::new();
    let mut rest = url;
    while let Some(i) = rest.find('{') {
        out += &rest[..i];
        let end = i + rest[i..].find('}')?;
        out += match &rest[i + 1..end] { "searchTerms" => "%s", "inputEncoding" => "UTF-8", _ => "" };
        rest = &rest[end + 1..];
    }
    Some(json!({ "name": e["short_name"], "url": out + rest }))
}

/* extensions */

/// lacks = what it asks for that is not there in WebKit. held = the person let it on sites only when clicked.
pub struct Extension { pub id: String, pub name: String, pub on: bool, pub held: bool, pub lacks: Vec<String>, pub at: PathBuf }

pub fn extensions_of(profile: &str) -> Result<Vec<Extension>, String> { extensions(&folder(profile)?) }
fn extensions(at: &Path) -> Result<Vec<Extension>, String> {
    let (open, safe) = preferences(at)?;
    let mut out: Vec<Extension> = vec![];
    for (id, e) in [&safe, &open].into_iter().filter_map(|p| p["extensions"]["settings"].as_object()).flatten() {
        // 5 and 10 are parts of Chrome itself.
        if out.iter().any(|o| o.id == *id) || !is_id(id) || matches!(e["location"].as_i64(), Some(5 | 10)) { continue }
        let Some(path) = e["path"].as_str().filter(|p| !p.is_empty()) else { continue };
        let dir = at.join("Extensions").join(path); // an extension under development has a full path
        let Ok(m) = read(&dir.join("manifest.json")) else { continue };
        if m["theme"].is_object() || m["app"].is_object() { continue }
        let off = match &e["disable_reasons"] { Value::Array(a) => !a.is_empty(), v => v.as_i64().unwrap_or(0) != 0 } || e["state"] == 0;
        let lacks = m["permissions"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|p| !p.contains(':') && !p.contains('*') && !p.starts_with('<') && !KNOWN.contains(p)).map(String::from).collect();
        out.push(Extension { id: id.clone(), name: name(&dir, &m), on: !off, held: e["withholding_permissions"] == true, lacks, at: dir });
    }
    out.sort_by_key(|e| (!e.on, e.name.to_lowercase()));
    Ok(out)
}
pub fn is_id(id: &str) -> bool { id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b)) }
fn name(dir: &Path, m: &Value) -> String {
    let name = m["name"].as_str().unwrap_or("Extension");
    let Some(key) = name.strip_prefix("__MSG_").and_then(|n| n.strip_suffix("__")) else { return name.into() };
    ["en", m["default_locale"].as_str().unwrap_or("en"), "en_US"].iter().filter(|l| !l.contains(['/', '.'])).find_map(|l| {
        read(&dir.join("_locales").join(l).join("messages.json")).ok()?.as_object()?.iter().find(|(k, _)| k.eq_ignore_ascii_case(key))?.1["message"].as_str().map(String::from)
    }).unwrap_or_else(|| key.replace('_', " "))
}
/// Links are left out, so that nothing from elsewhere comes along.
pub fn copy(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for f in std::fs::read_dir(from)? {
        let f = f?;
        let kind = f.file_type()?;
        if kind.is_dir() { copy(&f.path(), &to.join(f.file_name()))?; } else if kind.is_file() { std::fs::copy(f.path(), to.join(f.file_name()))?; }
    }
    Ok(())
}

/* cookies */

pub struct Cookie { pub host: String, pub name: String, pub value: String, pub path: String, /** in seconds since 1970 */ pub until: Option<f64>, pub secure: bool, pub script: bool, pub same: i64 }
/// left = could not be read, or tied to the site they are embedded in, which web views cannot be given.
pub struct Cookies { pub all: Vec<Cookie>, pub left: usize }

/// Removes the copy, however it ends.
struct Temp(PathBuf);
impl Drop for Temp { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }

pub fn cookies(profile: &str) -> Result<Cookies, String> {
    use std::os::unix::fs::DirBuilderExt;
    let at = folder(profile)?;
    let from = [at.join("Network/Cookies"), at.join("Cookies")].into_iter().find(|f| f.exists()).ok_or("This Chrome profile has no cookies.")?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    // Chrome locks the file while it runs, so this reads a copy. The values in it are still encrypted.
    let temp = Temp(std::env::temp_dir().join(format!("bluetree-cookies-{}-{}", std::process::id(), now.as_nanos())));
    std::fs::DirBuilder::new().mode(0o700).create(&temp.0).map_err(|e| e.to_string())?;
    for end in ["", "-wal", "-journal"] {
        let file = PathBuf::from(format!("{}{end}", from.display()));
        if end.is_empty() || file.exists() { std::fs::copy(&file, temp.0.join(format!("Cookies{end}"))).map_err(|e| if e.kind() == std::io::ErrorKind::PermissionDenied { NO_ACCESS.into() } else { format!("Could not read Chrome's cookies: {e}") })?; }
    }
    let db = Db::open(&temp.0.join("Cookies"))?;
    let version = db.rows("select value from meta where key='version'", |r| r.text(0).parse::<i64>().unwrap_or(0))?.first().copied().unwrap_or(0);
    let key = key(&password()?)?;
    let mut left = 0;
    let rows = db.rows("select host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, has_expires, top_frame_site_key from cookies", |r| {
        let (host, locked) = (r.text(0), r.blob(3));
        // Microseconds since 1601.
        let until = (r.int(9) != 0).then(|| r.int(5) as f64 / 1e6 - 11_644_473_600.0);
        if until.is_some_and(|u| u <= now.as_secs_f64()) { return None }
        let value = if locked.is_empty() { Some(r.text(2)) } else { unlock(&key, &locked, &host, version) };
        let Some(value) = value.filter(|_| r.text(10).is_empty()) else { left += 1; return None };
        Some(Cookie { name: r.text(1), value, path: r.text(4), until, secure: r.int(6) != 0, script: r.int(7) == 0, same: r.int(8), host })
    })?;
    Ok(Cookies { all: rows.into_iter().flatten().collect(), left })
}

#[link(name = "Security", kind = "framework")]
unsafe extern "C" {
    fn SecKeychainFindGenericPassword(keychain: *const c_void, service_len: u32, service: *const c_char, account_len: u32, account: *const c_char, len: *mut u32, data: *mut *mut c_void, item: *mut *const c_void) -> i32;
    fn SecKeychainItemFreeContent(attributes: *const c_void, data: *mut c_void) -> i32;
}
/// What Chrome locks its cookies with. macOS asks the person first.
fn password() -> Result<Vec<u8>, String> {
    // Tests have a Chrome of their own.
    #[cfg(debug_assertions)]
    if let Ok(p) = std::env::var("BLUETREE_TEST_CHROME_KEY") { return Ok(p.into_bytes()) }
    let (service, account) = ("Chrome Safe Storage", "Chrome");
    let (mut len, mut data) = (0u32, std::ptr::null_mut());
    let code = unsafe { SecKeychainFindGenericPassword(std::ptr::null(), service.len() as u32, service.as_ptr().cast(), account.len() as u32, account.as_ptr().cast(), &mut len, &mut data, std::ptr::null_mut()) };
    match code {
        0 => unsafe {
            let out = std::slice::from_raw_parts(data.cast::<u8>(), len as usize).to_vec();
            SecKeychainItemFreeContent(std::ptr::null(), data);
            Ok(out)
        },
        -25300 => Err("Chrome's key for its cookies is not in your keychain.".into()),
        -128 | -25293 => Err("Cookies were not imported, because the keychain did not give out Chrome's key.".into()),
        n => Err(format!("The keychain did not give out Chrome's key (error {n}).")),
    }
}

unsafe extern "C" {
    fn CCKeyDerivationPBKDF(algorithm: u32, password: *const c_char, password_len: usize, salt: *const u8, salt_len: usize, prf: u32, rounds: u32, key: *mut u8, key_len: usize) -> i32;
    fn CCCrypt(op: u32, alg: u32, options: u32, key: *const c_void, key_len: usize, iv: *const c_void, data: *const c_void, data_len: usize, out: *mut c_void, out_len: usize, moved: *mut usize) -> i32;
    fn CC_SHA256(data: *const c_void, len: u32, out: *mut u8) -> *mut u8;
}
fn key(password: &[u8]) -> Result<[u8; 16], String> {
    let (mut key, salt) = ([0u8; 16], b"saltysalt");
    // PBKDF2 with SHA-1, 1003 rounds, as Chrome does on a Mac.
    let code = unsafe { CCKeyDerivationPBKDF(2, password.as_ptr().cast(), password.len(), salt.as_ptr(), salt.len(), 1, 1003, key.as_mut_ptr(), key.len()) };
    if code == 0 { Ok(key) } else { Err("Could not make the key for Chrome's cookies.".into()) }
}
/// AES-128-CBC. Since version 24 of the file a hash of the host comes before the value.
fn unlock(key: &[u8; 16], locked: &[u8], host: &str, version: i64) -> Option<String> {
    let data = locked.strip_prefix(b"v10")?;
    let (mut out, mut len) = (vec![0u8; data.len() + 16], 0usize);
    let code = unsafe { CCCrypt(1, 0, 1, key.as_ptr().cast(), key.len(), [b' '; 16].as_ptr().cast(), data.as_ptr().cast(), data.len(), out.as_mut_ptr().cast(), out.len(), &mut len) };
    if code != 0 { return None }
    out.truncate(len);
    if version >= 24 {
        let mut hash = [0u8; 32];
        unsafe { CC_SHA256(host.as_ptr().cast(), host.len() as u32, hash.as_mut_ptr()); }
        out = out.strip_prefix(&hash)?.to_vec();
    }
    String::from_utf8(out).ok()
}

/* The SQLite of macOS, as far as it is needed. */

#[link(name = "sqlite3")]
unsafe extern "C" {
    fn sqlite3_open_v2(file: *const c_char, db: *mut *mut c_void, flags: c_int, vfs: *const c_char) -> c_int;
    fn sqlite3_close(db: *mut c_void) -> c_int;
    fn sqlite3_errmsg(db: *mut c_void) -> *const c_char;
    fn sqlite3_prepare_v2(db: *mut c_void, sql: *const c_char, len: c_int, out: *mut *mut c_void, tail: *mut *const c_char) -> c_int;
    fn sqlite3_step(s: *mut c_void) -> c_int;
    fn sqlite3_finalize(s: *mut c_void) -> c_int;
    fn sqlite3_column_int64(s: *mut c_void, i: c_int) -> i64;
    fn sqlite3_column_blob(s: *mut c_void, i: c_int) -> *const c_void;
    fn sqlite3_column_bytes(s: *mut c_void, i: c_int) -> c_int;
}
struct Db(*mut c_void);
impl Drop for Db { fn drop(&mut self) { unsafe { sqlite3_close(self.0); } } }
struct Row(*mut c_void);
impl Row {
    fn int(&self, i: c_int) -> i64 { unsafe { sqlite3_column_int64(self.0, i) } }
    fn blob(&self, i: c_int) -> Vec<u8> {
        unsafe { let p = sqlite3_column_blob(self.0, i); if p.is_null() { vec![] } else { std::slice::from_raw_parts(p.cast::<u8>(), sqlite3_column_bytes(self.0, i) as usize).to_vec() } }
    }
    fn text(&self, i: c_int) -> String { String::from_utf8_lossy(&self.blob(i)).into_owned() }
}
impl Db {
    fn open(file: &Path) -> Result<Db, String> {
        let name = CString::new(file.to_string_lossy().as_bytes()).map_err(|e| e.to_string())?;
        let mut db = std::ptr::null_mut();
        let code = unsafe { sqlite3_open_v2(name.as_ptr(), &mut db, 2, std::ptr::null()) }; // to read and write, so it can take in what is in the -wal
        let db = Db(db);
        if code == 0 { Ok(db) } else { Err(db.why()) }
    }
    fn why(&self) -> String { format!("Could not read Chrome's cookies: {}. Try again.", unsafe { CStr::from_ptr(sqlite3_errmsg(self.0)) }.to_string_lossy()) }
    fn rows<T>(&self, sql: &str, mut f: impl FnMut(&Row) -> T) -> Result<Vec<T>, String> {
        let (sql, mut s, mut out) = (CString::new(sql).unwrap(), std::ptr::null_mut(), vec![]);
        if unsafe { sqlite3_prepare_v2(self.0, sql.as_ptr(), -1, &mut s, std::ptr::null_mut()) } != 0 { return Err(self.why()) }
        let code = loop { match unsafe { sqlite3_step(s) } { 100 => out.push(f(&Row(s))), n => break n } };
        unsafe { sqlite3_finalize(s); }
        if code == 101 { Ok(out) } else { Err(self.why()) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn search_engines() {
        assert_eq!(search(&json!({ "short_name": "DuckDuckGo", "url": "https://duckduckgo.com/?q={searchTerms}&ie={inputEncoding}{x:y}" })), Some(json!({ "name": "DuckDuckGo", "url": "https://duckduckgo.com/?q=%s&ie=UTF-8" })));
        assert_eq!(search(&json!({ "short_name": "Google", "url": "{google:baseURL}search?q={searchTerms}" })), None);
    }
    #[test]
    fn only_with_the_right_key_and_host() {
        let k = key(b"peanuts").unwrap();
        let seal = |host: &str, value: &str| {
            let mut plain = vec![0u8; 32];
            unsafe { CC_SHA256(host.as_ptr().cast(), host.len() as u32, plain.as_mut_ptr()); }
            plain.extend(value.as_bytes());
            let (mut out, mut len) = (vec![0u8; plain.len() + 16], 0usize);
            unsafe { CCCrypt(0, 0, 1, k.as_ptr().cast(), 16, [b' '; 16].as_ptr().cast(), plain.as_ptr().cast(), plain.len(), out.as_mut_ptr().cast(), out.len(), &mut len); }
            out.truncate(len);
            [b"v10".to_vec(), out].concat()
        };
        let locked = seal(".example.com", "abc=1");
        assert_eq!(unlock(&k, &locked, ".example.com", 24).as_deref(), Some("abc=1"));
        assert_eq!(unlock(&k, &locked, ".other.com", 24), None);
        assert_eq!(unlock(&key(b"wrong").unwrap(), &locked, ".example.com", 24), None);
        assert_eq!(unlock(&k, b"v20abcdefghijklmnop", ".example.com", 24), None);
    }
}
