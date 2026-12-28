//! The list of maps: which ones are starred, and the folders the person sorts them into. A map holds its star and the id
//! of its folder. The folders themselves are in data/page/folders.json.
use crate::model::Map;
use crate::state::*;
use crate::util::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::cmp::Reverse;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

#[derive(Clone, Serialize, Deserialize)]
pub struct Folder { pub id: String, pub name: String }

pub fn read(data: &Path) -> Vec<Folder> { std::fs::read(data.join("page/folders.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default() }
fn write(app: &App, all: &[Folder]) -> std::io::Result<()> {
    std::fs::create_dir_all(app.config.data.join("page"))?;
    write_whole(&app.config.data.join("page/folders.json"), &serde_json::to_vec(all).map_err(std::io::Error::other)?)
}

/// Every map, the one that changed last first, and every folder by name. state = what most needs the person among its chats.
pub fn list(st: &State) -> Value {
    let rank = |s: &str| ["done", "failed", "working", "needs"].iter().position(|x| *x == s);
    let mut states: HashMap<String, String> = HashMap::new();
    for c in status_list(st) {
        let (map, state) = (s(&c, "map"), s(&c, "state"));
        if states.get(map).is_none_or(|old| rank(old) < rank(state)) { states.insert(map.into(), state.into()); }
    }
    let mut maps: Vec<&Map> = st.maps.values().collect();
    maps.sort_by_key(|m| Reverse(m.updated));
    let mut folders = st.folders.clone();
    folders.sort_by_key(|f| (f.name.to_lowercase(), f.id.clone()));
    let known = |m: &Map| m.group.clone().filter(|g| st.folders.iter().any(|f| &f.id == g));
    json!({
        "maps": maps.iter().map(|m| json!({ "id": m.id, "title": m.title, "updated": m.updated, "star": m.star, "group": known(m), "state": states.get(&m.id) })).collect::<Vec<_>>(),
        "folders": folders,
    })
}

/// Changes one map without moving it up the list. Nothing changes if it cannot be saved.
fn change(app: &Shared, st: &mut State, id: &str, f: impl FnOnce(&mut Map)) -> Result<(), Refused> {
    let mut m = st.maps[id].clone();
    f(&mut m);
    write_whole(&app.file_of(id), &serde_json::to_vec(&m).map_err(std::io::Error::other)?)?;
    st.maps.insert(id.into(), m);
    app.tell_status(st);
    Ok(())
}
pub fn star(app: &Shared, st: &mut State, id: &str, b: &Value) -> Result<Value, Refused> {
    let on = b["on"].as_bool().ok_or_else(|| Refused::new(400, "Say whether it is starred."))?;
    change(app, st, id, |m| m.star = on)?;
    Ok(json!({ "ok": true }))
}
/// group = the id of a folder, or null for none.
pub fn group(app: &Shared, st: &mut State, id: &str, b: &Value) -> Result<Value, Refused> {
    let to = match &b["group"] { Value::Null => None, v => Some(v.as_str().unwrap_or("").to_string()) };
    need_or(to.as_ref().is_none_or(|g| st.folders.iter().any(|f| &f.id == g)), 404, "That folder no longer exists.")?;
    change(app, st, id, |m| m.group = to)?;
    Ok(json!({ "ok": true }))
}

/// Makes a folder (no id), names it, or removes it. Its maps stay.
pub fn act(app: &Arc<App>, id: &str, action: &str, b: &Value) -> Result<Value, Refused> {
    let st = &mut *app.state.lock();
    let mut all = st.folders.clone();
    let at = all.iter().position(|f| f.id == id);
    need_or(id.is_empty() || at.is_some(), 404, "That folder no longer exists.")?;
    if action == "delete" {
        let at = at.ok_or_else(|| Refused::new(404, "Not found."))?;
        all.remove(at);
        write(app, &all)?;
        st.folders = all;
        let inside: Vec<String> = st.maps.values().filter(|m| m.group.as_deref() == Some(id)).map(|m| m.id.clone()).collect();
        for m in inside { st.maps.get_mut(&m).unwrap().group = None; app.save(st, &m, true); }
        app.tell_status(st);
        return Ok(json!({ "ok": true }));
    }
    need_or(action.is_empty(), 404, "Not found.")?;
    let name = squash(&text(&b["name"], 80));
    need(!name.is_empty(), "Enter a name for the folder.")?;
    // Two with one name could not be told apart.
    need_or(!all.iter().any(|f| f.id != id && f.name.to_lowercase() == name.to_lowercase()), 409, "There is a folder with that name already.")?;
    let f = Folder { id: if id.is_empty() { uuid() } else { id.into() }, name };
    match at { Some(i) => all[i] = f.clone(), None => all.push(f.clone()) }
    write(app, &all)?;
    st.folders = all;
    app.tell_status(st);
    Ok(json!(f))
}

/// Adds the folders that maps from another data folder are in.
pub fn bring(app: &App, st: &mut State, from: &Path, maps: &mut [Map]) -> std::io::Result<()> {
    let (theirs, mut all) = (read(from), st.folders.clone());
    for m in maps.iter_mut() {
        let Some(f) = m.group.as_ref().and_then(|g| theirs.iter().find(|f| &f.id == g)) else { m.group = None; continue };
        let here = all.iter().find(|x| x.id == f.id || x.name.to_lowercase() == f.name.to_lowercase()).map(|x| x.id.clone());
        m.group = Some(here.unwrap_or_else(|| { all.push(f.clone()); f.id.clone() }));
    }
    if all.len() > st.folders.len() { write(app, &all)?; st.folders = all; }
    Ok(())
}
