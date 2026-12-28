//! The web server: the page, and what it can ask for. Only this computer can reach it, and only pages served from here
//! may use it, so other websites cannot use your plan.
use crate::files::{MAX, SHELF};
use crate::state::*;
use crate::util::*;
use crate::{actions, bring, claude, codex, commands, guide, keys, ollama, run, sessions, shells, teleport};
use axum::body::{Body, Bytes, to_bytes};
use axum::http::{Method, Request, StatusCode, header};
use axum::response::Response;
use futures_util::{Stream, StreamExt, stream};
use serde_json::{Value, json};
use std::path::Path;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};

/// The page. A debug build reads it from the project folder at every request, so a reload shows changes. A release build has it inside.
#[derive(rust_embed::RustEmbed)]
#[folder = "../../public/"]
struct Public;

const PAGE: &str = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
/// Pages Claude made run in frame.html. The browser treats it as another site, so they cannot reach this app or its data.
const FRAME: &str = "sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com; style-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com; font-src data: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://fonts.gstatic.com; img-src data: blob:; media-src data: blob:; worker-src blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";

type Reply = Result<Response, Refused>;
pub(crate) fn reply(code: u16, headers: &[(&str, &str)], body: impl Into<Body>) -> Response {
    let mut r = Response::builder().status(StatusCode::from_u16(code).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR));
    for (k, v) in headers { r = r.header(*k, *v); }
    r.body(body.into()).unwrap_or_else(|_| Response::new(Body::empty()))
}
fn json_reply(code: u16, v: &Value) -> Response { reply(code, &[("content-type", "application/json"), ("cache-control", "no-store")], v.to_string()) }
fn good(v: Value) -> Reply { Ok(json_reply(200, &v)) }
fn missing() -> Refused { Refused::new(404, "Not found.") }

/// Runs something that reads files or starts programs where it cannot hold up other requests.
async fn aside<R: Send + 'static>(f: impl FnOnce() -> Result<R, Refused> + Send + 'static) -> Result<R, Refused> {
    tokio::task::spawn_blocking(f).await.unwrap_or_else(|_| Err(Refused::new(500, "Something went wrong in the server.")))
}

pub async fn serve(app: Shared, req: Request<Body>) -> Response {
    let requests = app.requests.clone();
    let Ok(_request) = requests.try_read() else {
        return json_reply(503, &json!({ "error": "Bluetree is restarting." }));
    };
    match route(app, req).await {
        Ok(r) => r,
        Err(e) => {
            let mut v = json!({ "error": e.text });
            if let Some(Value::Object(more)) = e.more { v.as_object_mut().unwrap().extend(more); }
            json_reply(e.code, &v)
        }
    }
}

fn head<'a>(req: &'a Request<Body>, k: header::HeaderName) -> &'a str { req.headers().get(k).and_then(|v| v.to_str().ok()).unwrap_or("") }
async fn body(req: Request<Body>) -> Result<Value, Refused> {
    need_or(head(&req, header::CONTENT_TYPE).starts_with("application/json"), 415, "Expected JSON.")?;
    let b = to_bytes(req.into_body(), 2_000_000).await.map_err(|_| Refused::new(413, "Too long."))?;
    if b.is_empty() { return Ok(json!({})) }
    serde_json::from_slice::<Value>(&b).ok().filter(Value::is_object).ok_or_else(|| Refused::new(400, "Bad JSON."))
}

async fn route(app: Shared, req: Request<Body>) -> Reply {
    let (hosts, origin) = (app.hosts(), head(&req, header::ORIGIN).to_string());
    need_or(hosts.iter().any(|h| h == head(&req, header::HOST)), 403, "Not allowed.")?;
    need_or(!req.headers().contains_key(header::ORIGIN) || hosts.iter().any(|h| origin == format!("http://{h}")), 403, "Not allowed.")?;
    let (path, ask) = (req.uri().path().to_string(), req.uri().query().unwrap_or("").to_string());
    let (get, post) = (req.method() == Method::GET, req.method() == Method::POST);
    let mut parts = path.split('/').skip(1).map(str::to_string);
    let mut part = || parts.next().unwrap_or_default();
    let (api, kind, id, action, part) = (part(), part(), part(), part(), part());

    // The guide's tools. Its Claude Code finds the secret address in a file only this user can read.
    let mobile = req.extensions().get::<crate::phone::Remote>().is_some();
    if mobile {
        need_or(api != "mcp" && !matches!(kind.as_str(), "phone" | "pick" | "bring" | "terminal" | "browser" | "window"), 403, "Use Bluetree on the Mac.")?;
        if path == "/api/push" && post {
            return good(crate::phone::push(&app, body(req).await?)?);
        }
    } else if path == "/api/phone" && post {
        need_or(!origin.is_empty(), 403, "Use Bluetree on the Mac.")?;
        return good(crate::phone::manage(&app, body(req).await?).await?);
    }
    if api == "mcp" {
        need_or(post && origin.is_empty(), 405, "Not found.")?;
        let b = body(req).await?;
        let (code, said) = aside(move || Ok(guide::mcp(&app, &kind, &b))).await?;
        return Ok(reply(code, &[("content-type", "application/json")], said.map(|v| v.to_string()).unwrap_or_default()));
    }
    if path == "/saved.js" {
        let kept = Value::Object(app.state.lock().kept.clone());
        return Ok(reply(200, &[("content-type", "text/javascript"), ("cache-control", "no-store"), ("cross-origin-resource-policy", "same-origin"), ("x-content-type-options", "nosniff")], format!("window.saved = {kept};\n")));
    }
    // On this computer "/" is the window with its panes, each of which is a frame with the page. A phone gets the page itself.
    if path == "/" && !mobile { return page("/panes.html") }
    if api != "api" { return page(&path) }

    match (kind.as_str(), post) {
        ("search", true) => {
            let b = body(req).await?;
            let query = s(&b, "query").trim();
            need(!query.is_empty() && query.chars().count() <= 200, "Enter between 1 and 200 characters.")?;
            let pattern = regex::RegexBuilder::new(&regex::escape(query)).case_insensitive(true)
                .build().map_err(|_| Refused::new(400, "Invalid search text."))?;
            return good(aside(move || Ok(keyword_search(&app.state.lock(), &pattern))).await?);
        }
        ("sessions", _) if get => return good(aside(move || { let own = app.state.lock().own.clone(); Ok(json!({ "sessions": sessions::recent(&own) })) }).await?),
        ("context", true) => {
            let b = body(req).await?;
            need(b["text"].is_string(), "Expected text.")?;
            let text = actions::good_context(s(&b, "text"))?;
            let files = if yes(&b, "files") { Some(actions::good_shared(&app, &b["files"])?) } else { None };
            let st = &mut *app.state.lock();
            let files = files.unwrap_or_else(|| st.every.files.clone());
            app.set_context(st, text, files)?;
            return good(json!({ "ok": true }));
        }
        ("saved", true) => {
            let b = body(req).await?;
            let new = b["values"].as_object().filter(|v| v.iter().all(|(k, v)| !k.is_empty() && k.len() <= 200 && v.is_string())).ok_or_else(|| Refused::new(400, "Bad settings."))?;
            let st = &mut *app.state.lock();
            for (k, v) in new { st.kept.insert(k.clone(), v.clone()); }
            app.keep(st)?;
            return good(json!({ "ok": true }));
        }
        ("pick", true) => {
            let b = body(req).await?;
            return good(aside(move || {
                let pick = app.picker.get().ok_or_else(missing)?;
                Ok(json!({ "folder": pick(Some(untilde(&text(&b["from"], 2000))).filter(|f| f.is_absolute() && f.is_dir())).map(|f| show(&f)) }))
            }).await?);
        }
        ("bring", true) => {
            let b = body(req).await?;
            return good(aside(move || {
                let from = untilde(&text(&b["folder"], 2000));
                need(from.is_absolute() && from.is_dir(), "That folder does not exist.")?;
                bring::bring(&app, &from)
            }).await?);
        }
        ("guide", false) if id == "models" => return good(aside(move || Ok(guide::models(&app))).await?),
        ("guide", true) => { let b = body(req).await?; return good(aside(move || guided(&app, &id, &b)).await?) }
        ("keys", true) => {
            let b = body(req).await?;
            return good(aside(move || {
                let service = s(&b, "service");
                need(keys::SERVICES.contains(&service), "Unknown service.")?;
                if yes(&b, "remove") { app.keys.remove(service) } else { app.keys.set(service, &text(&b["key"], 1000)) }.map_err(|e| Refused::new(400, e))?;
                Ok(json!({ "keys": app.keys.state() }))
            }).await?);
        }
        ("import", true) => { let b = body(req).await?; return good(aside(move || actions::import(&app, &b, None)).await?) }
        ("teleport", _) => {
            if id.is_empty() && post { let b = body(req).await?; return good(aside(move || teleport::open(&app, &b)).await?) }
            let job = app.teleports.get(&id).ok_or_else(|| Refused::new(404, "That terminal is closed."))?;
            if get && action == "events" {
                let (tx, rx) = unbounded_channel();
                let who = app.state.lock().next();
                job.watch(who, tx);
                let rx = stream::unfold(rx, |mut rx| async { rx.recv().await.map(|v: Value| (format!("data: {v}\n\n"), rx)) });
                return Ok(events(rx.boxed(), move || job.unwatch(&app, who)));
            }
            need_or(post && ["input", "import", "close"].contains(&action.as_str()), 404, "Not found.")?;
            let b = body(req).await?;
            return good(teleport::act(&app, job, &action, b).await?);
        }
        // The person's own shell, for a pane of the window.
        ("terminal", true) => {
            need_or(!origin.is_empty(), 403, "Not allowed.")?;
            let b = body(req).await?;
            return good(aside(move || if id.is_empty() { shells::open(&app, &b) } else { shells::act(app.shells.get(&id)?, &action, &b) }).await?);
        }
        ("terminal", false) if get => return good(aside(move || Ok(app.shells.get(&id)?.about())).await?),
        // Websites in panes, for the window of the desktop app.
        ("browser", true) => {
            need_or(!origin.is_empty(), 403, "Not allowed.")?;
            let b = body(req).await?;
            return good(aside(move || app.browser.get().ok_or_else(missing)?(b).map_err(|e| Refused::new(400, e))).await?);
        }
        // A browser keeps only about six connections to one address open, so all panes of a window share this one.
        ("window", false) if get => {
            need(good_id(&id), "Bad id.")?;
            let (tx, rx) = unbounded_channel();
            let _ = tx.send(": hi\n\n".into());
            let st = &mut *app.state.lock();
            let who = st.next();
            st.windows.insert(id, (who, tx));
            let app = app.clone();
            return Ok(events(lines(rx).boxed(), move || {
                let st = &mut *app.state.lock();
                st.windows.retain(|_, w| w.0 != who);
                st.listeners.retain(|l| l.id != who);
                app.shells.leave(who, None);
            }));
        }
        // Which map or terminal a pane of that window shows from now on, or none.
        ("window", true) => {
            let b = body(req).await?;
            let (page, map) = (s(&b, "page").to_string(), s(&b, "map").to_string());
            need(good_id(&page), "Bad page id.")?;
            let st = &mut *app.state.lock();
            let (who, tx) = st.windows.get(&id).cloned().ok_or_else(|| Refused::new(410, "That window is closed."))?;
            st.listeners.retain(|l| l.id != who || l.page.as_ref() != Some(&page));
            app.shells.leave(who, Some(&page));
            if yes(&b, "terminal") { app.shells.get(s(&b, "terminal"))?.watch(who, &page, tx); }
            else if !map.is_empty() { listen(&app, st, Listener { id: who, map, page: Some(page), tx, named: true })?; }
            return good(json!({ "ok": true }));
        }
        ("maps", _) => {}
        _ => return Err(missing()),
    }

    if id.is_empty() {
        if post { let b = body(req).await?; return good(actions::new_map(&app, yes(&b, "onlyIfEmpty"))?) }
        let st = app.state.lock();
        let mut maps: Vec<_> = st.maps.values().collect();
        maps.sort_by_key(|m| std::cmp::Reverse(m.updated));
        let maps: Vec<Value> = maps.into_iter().map(|m| json!({ "id": m.id, "title": m.title })).collect();
        return good(json!({ "folder": show(&app.config.folder), "modes": actions::modes(&app), "usage": st.usage, "maps": maps, "picks": !mobile && app.picker.get().is_some() }));
    }
    if !(id == SHELF && action == "files") { actions::map(&app.state.lock(), &id)?; }
    match action.as_str() {
        "events" if get => {
            let (tx, rx) = unbounded_channel();
            let who = {
                let st = &mut *app.state.lock();
                let who = st.next();
                listen(&app, st, Listener { id: who, map: id, page: query(&ask, "page"), tx, named: false })?;
                who
            };
            Ok(events(lines(rx).boxed(), move || app.state.lock().listeners.retain(|l| l.id != who)))
        }
        "files" if post => {
            need_or(head(&req, header::CONTENT_TYPE) == "application/octet-stream", 415, "Expected a file.")?;
            if part.is_empty() {
                let (made, file) = app.files.place(&id, &query(&ask, "name").unwrap_or_default())?;
                if let Err(e) = receive(req.into_body(), &file).await { app.files.remove(&id, &made); return Err(e) }
                return good(json!(app.files.find(&id, &made).ok_or_else(missing)?.info));
            }
            app.files.find(&id, &part).ok_or_else(|| Refused::new(404, "That file is gone."))?;
            let view = app.files.view_of(&id, &part);
            receive(req.into_body(), &view).await?;
            if crate::files::type_of(&view) != "image/jpeg" { let _ = std::fs::remove_file(&view); return Err(Refused::new(400, "Bad image.")) }
            good(json!(app.files.find(&id, &part).ok_or_else(missing)?.info))
        }
        "files" if get => {
            let f = app.files.find(&id, &part).ok_or_else(|| Refused::new(404, "That file is gone."))?;
            let (small, kind) = (f.info.view && query(&ask, "view").is_some(), f.info.kind.as_str());
            let drawing = kind.is_empty() && f.info.name.to_lowercase().ends_with(".svg");
            let shown = format!("{}; filename*=UTF-8''{}", if !kind.is_empty() || drawing { "inline" } else { "attachment" }, escape(&f.info.name));
            // Only images and PDFs open in the browser, and an SVG without its scripts. Anything else, such as a web page, is downloaded and never run here.
            let mut h = vec![("content-type", if small { "image/jpeg" } else if drawing { "image/svg+xml" } else if kind.is_empty() { "application/octet-stream" } else { kind }),
                ("cross-origin-resource-policy", "same-origin"), ("x-content-type-options", "nosniff"), ("cache-control", "private, max-age=86400"), ("content-disposition", &shown)];
            if drawing { h.push(("content-security-policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:")); }
            let data = tokio::fs::read(if small { app.files.view_of(&id, &part) } else { f.path.clone() }).await?;
            Ok(reply(200, &h, data))
        }
        "combine" if get => good(aside(move || actions::combine(&app, &id, &query(&ask, "from").unwrap_or_default(), &query(&ask, "with").unwrap_or_default())).await?),
        "places" if get => good(aside(move || actions::places(&app, &id, &query(&ask, "from").unwrap_or_default())).await?),
        "catalog" if get => catalog(app, &id, &ask).await,
        _ if post => { let b = body(req).await?; good(aside(move || actions::act(&app, &id, &action, &b)).await?) }
        _ => Err(missing()),
    }
}

pub(crate) fn page(path: &str) -> Reply {
    let name = unescape(path).ok_or_else(missing)?;
    let name = if name == "/" { "index.html" } else { name.trim_start_matches('/') };
    need_or(!name.split(['/', '\\']).any(|p| p == ".."), 404, "Not found.")?;
    let file = Public::get(name).ok_or_else(missing)?;
    let kind = match Path::new(name).extension().and_then(|x| x.to_str()) { Some("webmanifest") => "application/manifest+json", Some("png") => "image/png", Some("html") => "text/html; charset=utf-8", Some("css") => "text/css", Some("js") => "text/javascript", Some("svg") => "image/svg+xml", Some("woff2") => "font/woff2", _ => "application/octet-stream" };
    let data = match file.data { std::borrow::Cow::Borrowed(b) => Bytes::from_static(b), std::borrow::Cow::Owned(b) => b.into() };
    Ok(reply(200, &[("content-type", kind), ("cache-control", "no-cache"), ("x-content-type-options", "nosniff"), ("content-security-policy", if name == "frame.html" { FRAME } else { PAGE })], data))
}

fn guided(app: &Shared, what: &str, b: &Value) -> Result<Value, Refused> {
    let st = &mut *app.state.lock();
    let (page, wait) = (s(b, "page"), |st: &State, text: &str| need_or(!st.guide.busy(), 409, text));
    match what {
        "ask" => {
            let prompt = text(&b["prompt"], 20000);
            need(!prompt.is_empty(), "Write a question first.")?;
            need(good_id(page), "Bad page id.")?;
            need(good_name(s(b, "model")), "Unknown model.")?;
            wait(st, "The guide is still working on your last question.")?;
            guide::ask(app, st, prompt, page, s(b, "model"), s(b, "map"), s(b, "chat"));
        }
        "stop" => st.guide.stop(),
        "clear" => guide::clear(app, st),
        "undo" => { wait(st, "Wait for the guide to finish first.")?; need_or(guide::undo(app, st, s(b, "turn")), 404, "There is nothing to undo.")?; }
        "go" => { need(good_id(page) && good_id(s(b, "id")), "Bad id.")?; guide::go(app, st, page, s(b, "id"), "").map_err(|_| Refused::new(404, "That chat is gone."))?; }
        _ => return Err(missing()),
    }
    Ok(json!({ "ok": true }))
}

async fn catalog(app: Shared, id: &str, ask: &str) -> Reply {
    let folder = app.folder_of(actions::map(&app.state.lock(), id)?);
    let fresh = query(ask, "fresh").is_some();
    let look = |codex: bool| {
        let (a, f) = (app.clone(), folder.clone());
        let find = async move { if codex { codex::catalog(a, f).await } else { claude::catalog(a, f).await } };
        app.catalogs.get(folder.clone(), codex, fresh, find)
    };
    if query(ask, "engine").as_deref() != Some("codex") { return good(look(false).await.map_err(|e| Refused::new(502, e))?) }
    let keys = app.clone();
    let (found, billed, local) = tokio::join!(look(true), aside(move || Ok(keys.keys.models_of("openai"))), aside(|| Ok(ollama::models())));
    let (mut v, billed) = (found.unwrap_or_else(|e| json!({ "error": e, "models": [], "servers": [] })), billed?);
    v["ollama"] = local?;
    v["billed"] = list(&v, "models").iter().map(|m| m["id"].clone()).filter(|m| billed.as_ref().is_none_or(|b| b.contains(m.as_str().unwrap_or("")))).collect();
    let more = aside(move || Ok((commands::list(&folder), app.keys.state()))).await?;
    (v["commands"], v["keys"], v["canKeep"]) = (more.0.into(), more.1, keys::works().into());
    good(v)
}

/// Writes an upload to disk as it comes in.
async fn receive(from: Body, file: &Path) -> Result<(), Refused> {
    let work = async {
        let (mut out, mut from, mut size) = (tokio::fs::File::create(file).await?, from.into_data_stream(), 0);
        while let Some(c) = from.next().await {
            let c = c.map_err(|_| Refused::new(400, "The upload was cut off."))?;
            size += c.len() as u64;
            need_or(size <= MAX, 413, "Files can be up to 50 MB.")?;
            out.write_all(&c).await?;
        }
        Ok(out.flush().await?)
    };
    let done = work.await;
    if done.is_err() { let _ = std::fs::remove_file(file); }
    done
}

/* live updates */

/// Gives a page its map as it is now, and from then on what changes.
fn listen(app: &Shared, st: &mut State, l: Listener) -> Result<(), Refused> {
    let m = actions::map(st, &l.map)?;
    let first = json!({ "type": "map", "map": m, "home": app.home_of(m), "usage": st.usage, "guide": st.guide.state(), "context": st.every.text, "contextFiles": st.every.files, "chats": status_list(st) });
    l.send(&format!("data: {first}\n\n"));
    let (owner, id) = (app.clone(), l.map.clone());
    st.listeners.push(l);
    look_up_usage(app, st);
    tokio::task::spawn_blocking(move || run::recall(&owner, &id));
    Ok(())
}

/// Does something once the page has gone.
struct Leave<F: FnOnce()>(Option<F>);
impl<F: FnOnce()> Drop for Leave<F> { fn drop(&mut self) { if let Some(f) = self.0.take() { f() } } }

fn lines(rx: UnboundedReceiver<String>) -> impl Stream<Item = String> { stream::unfold(rx, |mut rx| async { rx.recv().await.map(|l| (l, rx)) }) }
fn events(from: stream::BoxStream<'static, String>, left: impl FnOnce() + Send + 'static) -> Response {
    let all = stream::unfold((from, Leave(Some(left))), |(mut from, leave)| async move {
        // A sign of life every now and then, which also shows whether the page is still there.
        let next = tokio::time::timeout(Duration::from_secs(25), from.next()).await.unwrap_or_else(|_| Some(": hi\n\n".into()))?;
        Some((Ok::<_, std::convert::Infallible>(Bytes::from(next)), (from, leave)))
    });
    reply(200, &[("content-type", "text/event-stream"), ("cache-control", "no-store")], Body::from_stream(all))
}

/// Both plans are looked up when a page opens and every few minutes while one is open, since they are also used outside of this app.
pub fn look_up_usage(app: &Shared, st: &mut State) {
    if st.listeners.is_empty() || st.usage_at.is_some_and(|t| t.elapsed() < Duration::from_secs(60)) { return }
    st.usage_at = Some(Instant::now());
    tokio::spawn(claude::usage(app.clone()));
    tokio::spawn(codex::usage(app.clone()));
}

fn keyword_search(st: &State, pattern: &regex::Regex) -> Value {
    const LIMIT: usize = 100;
    let mut maps: Vec<_> = st.maps.values().collect();
    maps.sort_by_key(|m| (std::cmp::Reverse(m.updated), &m.id));
    let mut results = Vec::new();
    for m in maps {
        for n in m.nodes.iter().rev() {
            for t in n.turns.iter().rev() {
                let hit = [("Name", t.name.as_deref().unwrap_or("")), ("Prompt", t.prompt.as_str()), ("Reply", t.reply.as_str())]
                    .into_iter().find_map(|(field, text)| pattern.find(text).map(|hit| (field, text, hit)));
                let Some((field, text, hit)) = hit else { continue };
                if results.len() == LIMIT { return json!({ "results": results, "more": true }); }
                let before = text[..hit.start()].char_indices().rev().nth(59).map_or(0, |(i, _)| i);
                let after = hit.end() + text[hit.end()..].char_indices().nth(100).map_or(text.len() - hit.end(), |(i, _)| i);
                results.push(json!({
                    "map": m.id, "mapTitle": clip(&m.title, 100), "chatTitle": clip(n.title(), 100),
                    "turn": t.id, "field": field, "quote": hit.as_str(),
                    "before": format!("{}{}", if before > 0 { "…" } else { "" }, &text[before..hit.start()]),
                    "after": format!("{}{}", &text[hit.end()..after], if after < text.len() { "…" } else { "" }),
                }));
            }
        }
    }
    json!({ "results": results, "more": false })
}
