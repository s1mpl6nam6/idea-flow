// The private HTTPS proxy gets its own listener. No Host header on that
// listener can select the desktop's unauthenticated routes.
use crate::{
    Shared,
    http::{self, reply},
    state::{Refused, need},
    util::uuid,
};
use axum::{
    body::{Body, to_bytes},
    http::{Method, Request, header},
    response::Response,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    fs,
    path::PathBuf,
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, watch};
use web_push::*;

#[derive(Clone)]
pub struct Remote;

#[derive(Default)]
pub struct Phone {
    setup: Mutex<()>,
    active: parking_lot::Mutex<Option<Access>>,
}
struct Access {
    saved: Saved,
    pairing: Option<(String, Instant)>,
    stop: watch::Sender<bool>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Saved {
    host: String,
    session: Option<String>,
    key: String,
    subscription: Option<Value>,
}

fn file(app: &Shared) -> PathBuf {
    app.config.data.join(".phone-access")
}
fn error(e: impl std::fmt::Display) -> Refused {
    Refused::new(500, format!("Phone access: {e}"))
}
fn save(app: &Shared, saved: &Saved) -> Result<(), Refused> {
    let tmp = file(app).with_extension(format!("{}.tmp", uuid()));
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let out = opts.open(&tmp).map_err(error)?;
    serde_json::to_writer(out, saved).map_err(error)?;
    fs::rename(tmp, file(app)).map_err(error)
}

pub async fn resume(app: &Shared) {
    if let Ok(bytes) = fs::read(file(app))
        && let Ok(saved) = serde_json::from_slice(&bytes)
        && let Err(e) = start(app, saved)
    {
        eprintln!("{}", e.text);
    }
}

fn start(app: &Shared, saved: Saved) -> Result<(), Refused> {
    let listener = std::net::TcpListener::bind("127.0.0.1:4149").map_err(error)?;
    listener.set_nonblocking(true).map_err(error)?;
    let listener = tokio::net::TcpListener::from_std(listener).map_err(error)?;
    save(app, &saved)?;
    let (stop, mut end) = watch::channel(false);
    *app.phone.active.lock() = Some(Access {
        saved,
        pairing: None,
        stop,
    });
    let server = app.clone();
    let routes = axum::Router::new().fallback(move |req| remote(server.clone(), req));
    tokio::spawn(async move {
        let _ = axum::serve(listener, routes)
            .with_graceful_shutdown(async move {
                let _ = end.wait_for(|off| *off).await;
            })
            .await;
    });
    tokio::spawn(notifications(app.clone()));
    Ok(())
}

pub async fn manage(app: &Shared, b: Value) -> Result<Value, Refused> {
    let _setup = app.phone.setup.lock().await;
    if b["action"] == "off" {
        if let Err(e) = fs::remove_file(file(app))
            && e.kind() != std::io::ErrorKind::NotFound
        {
            return Err(error(e));
        }
        if let Some(old) = app.phone.active.lock().take() {
            old.stop.send_replace(true);
        }
    }
    if b["action"] == "pair" && app.phone.active.lock().is_none() {
        let host = b["host"]
            .as_str()
            .unwrap_or("")
            .trim()
            .trim_start_matches("https://")
            .trim_end_matches('/')
            .to_ascii_lowercase();
        let domain = host.strip_suffix(":8443").unwrap_or(&host);
        need(
            domain.ends_with(".ts.net")
                && domain.len() < 254
                && domain.split('.').all(|s| {
                    !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                }),
            "Enter the Mac’s Tailscale address ending in .ts.net.",
        )?;
        let mut bytes = [0; 32];
        openssl::rand::rand_bytes(&mut bytes).map_err(error)?;
        start(
            app,
            Saved {
                host: format!("{domain}:8443"),
                session: None,
                key: B64.encode(bytes),
                subscription: None,
            },
        )?;
    }
    let mut active = app.phone.active.lock();
    let Some(access) = active.as_mut() else {
        return Ok(json!({}));
    };
    let mut result = json!({"host":access.saved.host,"paired":access.saved.session.is_some()});
    if b["action"] == "pair" {
        let code = uuid().replace('-', "");
        let url = format!("https://{}/#pair={code}", access.saved.host);
        let qr = qrcode::QrCode::new(url.as_bytes()).map_err(error)?;
        let svg = qr.render::<qrcode::render::svg::Color>().build();
        result["qr"] = format!(
            "data:image/svg+xml;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(svg)
        )
        .into();
        result["code"] = code.clone().into();
        access.pairing = Some((code, Instant::now()));
    }
    Ok(result)
}

fn denied() -> Response {
    reply(
        403,
        &[("cache-control", "no-store")],
        "Pair this phone again from Bluetree on your Mac.",
    )
}
fn header_value<'a>(r: &'a Request<Body>, k: header::HeaderName) -> &'a str {
    r.headers()
        .get(k)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
}

async fn remote(app: Shared, mut req: Request<Body>) -> Response {
    let host = header_value(&req, header::HOST).to_owned();
    let origin = format!("https://{host}");
    let post = req.method() == Method::POST;
    if (post || req.headers().contains_key(header::ORIGIN))
        && header_value(&req, header::ORIGIN) != origin
    {
        return denied();
    }
    let path = req.uri().path().to_string();
    let (paired, mut stop) = {
        let active = app.phone.active.lock();
        let Some(access) = active.as_ref().filter(|a| a.saved.host == host) else {
            return denied();
        };
        let paired = access.saved.session.as_ref().is_some_and(|id| {
            header_value(&req, header::COOKIE)
                .split(';')
                .any(|c| c.trim() == format!("__Host-bluetree={id}"))
        });
        (paired, access.stop.subscribe())
    };
    if post && path == "/pair" {
        let Ok(code) = to_bytes(req.into_body(), 128).await else {
            return denied();
        };
        let mut active = app.phone.active.lock();
        let Some(access) = active.as_mut() else {
            return denied();
        };
        if !access.pairing.as_ref().is_some_and(|(token, at)| {
            at.elapsed() < Duration::from_secs(300) && token.as_bytes() == code.as_ref()
        }) {
            return denied();
        }
        let session = uuid();
        let mut saved = access.saved.clone();
        saved.session = Some(session.clone());
        saved.subscription = None;
        if save(&app, &saved).is_err() {
            return denied();
        }
        access.saved = saved;
        access.pairing = None;
        access.stop.send_modify(|_| {});
        return reply(
            200,
            &[
                (
                    "set-cookie",
                    &format!(
                        "__Host-bluetree={session}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000"
                    ),
                ),
                ("cache-control", "no-store"),
            ],
            "OK",
        );
    }
    if !paired {
        let asset = match path.as_str() {
            "/" => "/pair.html",
            "/phone.js"
            | "/phone.css"
            | "/manifest.webmanifest"
            | "/phone.png"
            | "/small.png"
            | "/sw.js" => &path,
            _ => return denied(),
        };
        return http::page(asset).unwrap_or_else(|_| denied());
    }
    if path == "/api/saved" {
        return denied();
    }
    if path == "/saved.js" {
        return reply(
            200,
            &[
                ("content-type", "text/javascript"),
                ("cache-control", "no-store"),
            ],
            "",
        );
    }
    req.extensions_mut().insert(Remote);
    req.headers_mut()
        .insert(header::HOST, app.hosts()[0].parse().unwrap());
    req.headers_mut().remove(header::ORIGIN);
    let response = http::serve(app, req).await;
    let (mut parts, body) = response.into_parts();
    parts.headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    let stream = body.into_data_stream().take_until(async move {
        let _ = stop.changed().await;
    });
    Response::from_parts(parts, Body::from_stream(stream))
}

pub fn push(app: &Shared, b: Value) -> Result<Value, Refused> {
    let mut active = app.phone.active.lock();
    let access = active
        .as_mut()
        .ok_or_else(|| error("Phone access is off."))?;
    let mut saved = access.saved.clone();
    if let Some(sub) = b.get("subscription") {
        if !sub.is_null() {
            let info: SubscriptionInfo = serde_json::from_value(sub.clone()).map_err(error)?;
            need(
                [
                    "https://web.push.apple.com/",
                    "https://fcm.googleapis.com/",
                    "https://updates.push.services.mozilla.com/",
                ]
                .iter()
                .any(|prefix| info.endpoint.starts_with(prefix)),
                "Unsupported push service.",
            )?;
        }
        saved.subscription = (!sub.is_null()).then(|| sub.clone());
        save(app, &saved)?;
        access.saved = saved.clone();
    }
    let public = VapidSignatureBuilder::from_base64_no_sub(&saved.key)
        .map_err(error)?
        .get_public_key();
    Ok(json!({"key":B64.encode(public),"on":saved.subscription.is_some()}))
}

async fn notifications(app: Shared) {
    let Some(mut stop) = app.phone.active.lock().as_ref().map(|a| a.stop.subscribe()) else {
        return;
    };
    let mut status = app.status.subscribe();
    let mut before = status.borrow_and_update().clone();
    loop {
        tokio::select! {
            r=stop.changed()=>{if r.is_err()||*stop.borrow(){return} continue},
            r=status.changed()=>if r.is_err(){return},
        }
        let now = status.borrow_and_update().clone();
        for chat in &now {
            if chat["state"] == "working"
                || before
                    .iter()
                    .any(|c| c["turn"] == chat["turn"] && c["state"] == chat["state"])
            {
                continue;
            }
            let Some(saved) = app.phone.active.lock().as_ref().map(|a| a.saved.clone()) else {
                return;
            };
            let Some(sub) = saved.subscription else {
                continue;
            };
            let Ok(info) = serde_json::from_value::<SubscriptionInfo>(sub) else {
                continue;
            };
            let Ok(mut sig) = VapidSignatureBuilder::from_base64(&saved.key, &info) else {
                continue;
            };
            sig.add_claim("sub", format!("https://{}", saved.host));
            let Ok(signature) = sig.build() else { continue };
            let mut builder = WebPushMessageBuilder::new(&info);
            builder.set_vapid_signature(signature);
            let text = match chat["state"].as_str() {
                Some("needs") => "A chat needs your answer",
                Some("failed") => "A chat failed",
                _ => "A chat finished",
            };
            builder.set_payload(ContentEncoding::Aes128Gcm, text.as_bytes());
            builder.set_ttl(300);
            if let Ok(message) = builder.build() {
                let client = HyperWebPushClient::new();
                let _ = tokio::time::timeout(Duration::from_secs(10), client.send(message)).await;
            }
        }
        before = now;
    }
}
