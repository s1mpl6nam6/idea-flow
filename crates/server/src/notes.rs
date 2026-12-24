//! Post-its on a map: notes and to-do lists that the person puts beside chats. Chats do not get them, the guide can read them.
//! `title` and `items` are for to-do lists, `text` is for notes. `at` = when its words last changed. `by` = what it lies
//! next to, so that it moves along: dx, dy from that card's or box's left top corner, or with sx, sy = 1 from its right or
//! bottom side. Without it the note lies on its own at x, y.
use crate::model::{Beside, Item, Map, Note};
use crate::state::{Refused, need};
use crate::util::*;
use serde_json::Value;

fn line(s: &str, max: usize) -> String { clip(&re!(r"\s*\n\s*").replace_all(s, " "), max) }

/// Makes the note `b.note` (needs `b.kind`), changes what `b` holds of it, or removes it (`gone`). Returns it, or nothing once removed.
pub fn change(m: &mut Map, b: &Value) -> Result<Option<Note>, Refused> {
    let id = s(b, "note");
    need(good_id(id), "Bad note id.")?;
    let at = m.notes.iter().position(|n| n.id == id);
    if yes(b, "gone") { m.notes.retain(|n| n.id != id); return Ok(None) }
    let mut next = match at {
        Some(i) => m.notes[i].clone(),
        None => {
            if !matches!(s(b, "kind"), "note" | "todo") { return Err(Refused::new(404, "That note was deleted.")) }
            need(m.notes.len() < 1000, "This map has too many notes.")?;
            Note { id: id.into(), kind: s(b, "kind").into(), w: 240, h: 200, at: now(), ..Default::default() }
        }
    };
    let number = |v: &Value| v.as_f64().ok_or_else(|| Refused::new(400, "Bad position."));
    let whole = |v: f64| (v + 0.5).floor() as i64;
    for (k, place, min, max) in [("x", &mut next.x, -1e7, 1e7), ("y", &mut next.y, -1e7, 1e7), ("w", &mut next.w, 100.0, 4000.0), ("h", &mut next.h, 70.0, 4000.0)] {
        if let Some(v) = b.get(k) { *place = whole(number(v)?.clamp(min, max)); }
    }
    if let Some(y) = b.get("by") {
        next.by = if yes(b, "by") {
            let (turn, frame) = (some(y, "turn").filter(|t| !t.is_empty()), some(y, "box"));
            need(good_id(turn.as_deref().or(frame.as_deref()).unwrap_or("")), "Bad position.")?;
            let frame = if turn.is_some() { None } else { frame };
            Some(Beside { turn, frame, sx: yes(y, "sx") as u8, sy: yes(y, "sy") as u8, dx: whole(number(&y["dx"])?), dy: whole(number(&y["dy"])?) })
        } else { None };
    }
    if b.get("color").is_some() { need(!yes(b, "color") || good_color(s(b, "color")), "Unknown color.")?; next.color = some(b, "color").filter(|c| !c.is_empty()); }
    if let Some(t) = b["title"].as_str() { next.title = line(t, 200); }
    if let Some(t) = b["text"].as_str() { need(units(t) <= 50000, "This note is too long.")?; next.text = t.into(); }
    if let Some(items) = b.get("items") {
        let list = items.as_array().filter(|l| l.len() <= 1000 && l.iter().all(|i| good_id(s(i, "id")) && i["text"].is_string())).ok_or_else(|| Refused::new(400, "Bad list."))?;
        next.items = list.iter().map(|i| Item { id: s(i, "id").into(), text: line(s(i, "text"), 5000), done: yes(i, "done") }).collect();
    }
    if ["title", "text", "items"].iter().any(|k| b.get(k).is_some()) { next.at = now(); }
    match at { Some(i) => m.notes[i] = next.clone(), None => m.notes.push(next.clone()) }
    Ok(Some(next))
}

pub fn left(n: &Note) -> usize { n.items.iter().filter(|i| !i.done).count() }
pub fn name_of(n: &Note) -> String {
    let todo = n.kind == "todo";
    let name = if !todo { n.text.trim().lines().next().unwrap_or("").to_string() } else if n.title.is_empty() { n.items.first().map(|i| i.text.clone()).unwrap_or_default() } else { n.title.clone() };
    if name.is_empty() { if todo { "Empty to-do list" } else { "Empty note" }.into() } else { name }
}
pub fn words(n: &Note) -> String {
    if n.kind != "todo" { return n.text.clone() }
    std::iter::once(n.title.clone()).filter(|t| !t.is_empty()).chain(n.items.iter().map(|i| format!("[{}] {}", if i.done { "x" } else { " " }, i.text))).collect::<Vec<_>>().join("\n")
}
