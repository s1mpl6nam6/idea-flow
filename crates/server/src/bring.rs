//! Copies maps from another data folder, such as the one of the version in the browser, into the one in use. What is here
//! already is left as it is, and nothing in the other folder is changed.
use crate::files::SHELF;
use crate::model::{Map, Turn};
use crate::state::*;
use crate::util::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

fn maps_of(dir: &Path) -> Vec<Map> {
    let mut found: Vec<PathBuf> = std::fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json")).collect();
    found.sort();
    found.iter().filter_map(|f| serde_json::from_slice::<Map>(&std::fs::read(f).ok()?).ok()).filter(|m| good_id(&m.id)).collect()
}
/// Copies a folder. Files that are there already stay.
fn copy(from: &Path, to: &Path) -> std::io::Result<()> {
    if !from.is_dir() { return Ok(()) }
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let (kind, to) = (e.file_type()?, to.join(e.file_name()));
        if kind.is_dir() { copy(&e.path(), &to)?; } else if kind.is_file() && !to.exists() { std::fs::copy(e.path(), to)?; }
    }
    Ok(())
}

/// `folder` = a data folder, or the project folder it is in.
pub fn bring(app: &Shared, folder: &Path) -> Result<Value, Refused> {
    let (mut from, mut all) = (folder.to_path_buf(), maps_of(folder));
    if all.is_empty() { from = folder.join("data"); all = maps_of(&from); }
    all.retain(|m| m.turns().next().is_some());
    need(!all.is_empty(), "There are no maps in that folder. Choose the \"data\" folder of the other Bluetree.")?;
    let count = all.len();
    { let st = app.state.lock(); all.retain(|m| !st.maps.contains_key(&m.id)); }
    let here = count - all.len();
    // Everything a map needs is there before the map itself.
    let data = &app.config.data;
    for m in &all {
        copy(&from.join("files").join(&m.id), &data.join("files").join(&m.id))?;
        for f in m.turns().filter_map(|t| t.file.clone()).chain([format!("{}.jsonl", m.id)]) {
            let name = Path::new(&f).file_name().unwrap_or_default();
            let (old, new) = (from.join("imports").join(name), app.imports().join(name));
            if old.is_file() && !new.exists() { std::fs::copy(old, new)?; }
        }
    }
    copy(&from.join("files").join(SHELF), &data.join("files").join(SHELF))?;

    let st = &mut *app.state.lock();
    let latest = all.iter().max_by_key(|m| m.updated).map(|m| m.id.clone());
    for id in std::fs::read_to_string(from.join("sessions.txt")).unwrap_or_default().lines().filter(|l| !l.is_empty()) { app.own(st, id); }
    crate::shelf::bring(app, st, &from, &mut all)?;
    for mut m in all {
        let id = m.id.clone();
        for t in turns_mut(Some(&mut m)).filter(|t| Turn::running(t)) { t.status = "stopped".into(); t.session = None; t.asks.clear(); }
        st.maps.insert(id.clone(), m);
        app.save(st, &id, true);
    }
    // The context for every chat comes along only if there is none here.
    let text = std::fs::read_to_string(from.join("context.md")).unwrap_or_default();
    let files: Vec<_> = std::fs::read_to_string(from.join("context-files.jsonl")).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let context = st.every.text.is_empty() && st.every.files.is_empty() && !(text.is_empty() && files.is_empty());
    if context { app.set_context(st, text, files)?; }
    if let Ok(Value::Object(kept)) = serde_json::from_slice(&std::fs::read(from.join("page/kept.json")).unwrap_or_default()) {
        for (k, v) in kept { if k.starts_with("cards:") || k.starts_with("archived:") { st.kept.entry(k).or_insert(v); } }
        app.keep(st)?;
    }
    Ok(json!({ "brought": count - here, "here": here, "context": context, "latest": latest }))
}
