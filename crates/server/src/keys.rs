//! API keys, kept in the Mac's keychain (where macOS stores passwords) under the name Bluetree. They are never written to a file or sent to the page.
use crate::util::*;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::process::{Command, Stdio};
use std::time::Duration;

const NAME: &str = "Bluetree";
pub const SERVICES: [&str; 2] = ["anthropic", "openai"];
fn var(name: &str, other: &str) -> String { std::env::var(name).ok().filter(|s| !s.is_empty()).unwrap_or_else(|| other.into()) }
pub fn openai_url() -> String { var("OPENAI_API_URL", "https://api.openai.com/v1") }

#[derive(Default)]
pub struct Keys { known: Mutex<HashMap<String, Option<String>>>, models: Mutex<HashMap<String, HashSet<String>>> }

pub fn works() -> bool { cfg!(target_os = "macos") || std::env::var_os("SECURITY_BIN").is_some() }
fn tool(args: &[&str], input: Option<String>) -> Option<String> {
    let mut child = Command::new(var("SECURITY_BIN", "/usr/bin/security")).args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let mut pipe = child.stdin.take()?;
    if let Some(i) = input { let _ = pipe.write_all(i.as_bytes()); }
    drop(pipe);
    let done = child.wait_with_output().ok()?;
    done.status.success().then(|| String::from_utf8_lossy(&done.stdout).into_owned())
}

impl Keys {
    pub fn get(&self, service: &str) -> Option<String> {
        if !works() { return None }
        if let Some(k) = self.known.lock().get(service) { return k.clone() }
        let key = tool(&["find-generic-password", "-s", NAME, "-a", service, "-w"], None).map(|k| k.trim().to_string()).filter(|k| !k.is_empty());
        self.known.lock().insert(service.into(), key.clone());
        key
    }
    /// Which models a key can use. This costs nothing, and shows whether the key works.
    fn check(&self, service: &str, key: &str) -> Result<HashSet<String>, String> {
        let (who, url) = if service == "openai" { ("OpenAI", openai_url() + "/models") } else { ("Anthropic", var("ANTHROPIC_API_URL", "https://api.anthropic.com/v1") + "/models?limit=1000") };
        let tls = ureq::tls::TlsConfig::builder().provider(ureq::tls::TlsProvider::NativeTls).root_certs(ureq::tls::RootCerts::PlatformVerifier).build();
        let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(15))).http_status_as_error(false).tls_config(tls).build().into();
        let ask = agent.get(&url);
        let ask = if service == "openai" { ask.header("authorization", format!("Bearer {key}")) } else { ask.header("x-api-key", key).header("anthropic-version", "2023-06-01") };
        let failed = || format!("Could not reach {who} to check the key.");
        let mut r = ask.call().map_err(|_| failed())?;
        match r.status().as_u16() {
            401 | 403 => return Err(format!("{who} does not accept this key.")),
            200..=299 => {}
            code => return Err(format!("{who} could not check the key (error {code}). Try again later.")),
        }
        let v: Value = serde_json::from_str(&r.body_mut().read_to_string().map_err(|_| failed())?).map_err(|_| failed())?;
        let list: HashSet<String> = crate::util::list(&v, "data").iter().map(|x| s(x, "id").to_string()).collect();
        self.models.lock().insert(service.into(), list.clone());
        Ok(list)
    }
    pub fn set(&self, service: &str, key: &str) -> Result<(), String> {
        if !works() { return Err("API keys need the Mac's keychain, so they only work on a Mac.".into()) }
        if !re!(r"^[A-Za-z0-9_-]{20,400}$").is_match(key) { return Err("That does not look like an API key.".into()) }
        self.check(service, key)?;
        // Handed over on stdin, because other programs can see a command's arguments.
        let done = tool(&["-i"], Some(format!("add-generic-password -U -s {NAME} -a {service} -w {key}\n")));
        self.known.lock().remove(service);
        if done.is_none() || self.get(service).as_deref() != Some(key) { self.known.lock().remove(service); return Err("The keychain did not save the key.".into()) }
        Ok(())
    }
    pub fn remove(&self, service: &str) -> Result<(), String> {
        tool(&["delete-generic-password", "-s", NAME, "-a", service], None);
        self.known.lock().remove(service);
        self.models.lock().remove(service);
        if self.get(service).is_some() { Err("The keychain did not remove the key.".into()) } else { Ok(()) }
    }
    /// The models of a saved key, or nothing if they are not known. A key that stopped working then fails with the first prompt, which says why.
    pub fn models_of(&self, service: &str) -> Option<HashSet<String>> {
        let key = self.get(service)?;
        if let Some(m) = self.models.lock().get(service) { return Some(m.clone()) }
        self.check(service, &key).ok()
    }
    pub fn state(&self) -> Value {
        Value::Object(SERVICES.iter().map(|k| (k.to_string(), self.get(k).map(|key| json!({ "ends": tail(&key, 4) })).unwrap_or(Value::Null))).collect())
    }
}
