//! What the person wants chats to know: text and files for every chat, for those on one map, and for each box. It travels with a prompt, since
//! Claude Code keeps the instructions a chat began with, and only when it differs from what that chat was last given.
use crate::model::{File, Frame, Knows, Map, Told};
use sha1::{Digest, Sha1};
use std::collections::HashMap;

#[derive(Clone, Default)]
pub struct Every { pub text: String, pub files: Vec<File> }

fn mark(text: &str, files: &[File]) -> String {
    if text.is_empty() && files.is_empty() { return String::new() }
    let all: Vec<&str> = std::iter::once(text).chain(files.iter().map(|f| f.id.as_str())).collect();
    Sha1::digest(all.join("\0").as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>()[..12].into()
}

/// What a chat knows from now on and, if something is new, `told` (for the page) and `note` (for Claude).
pub struct News { pub knows: Knows, pub told: Option<Told>, pub note: Option<String> }

/// `knows` = marks of the versions a chat already has, and the files it was given at any time.
/// `show` gets the files it was not given yet and the ones it has, and returns a line on each by id.
pub fn news(knows: Option<&Knows>, every: &Every, map: &Map, frame: Option<&Frame>, show: impl FnOnce(&[File], &[File]) -> HashMap<String, String>) -> News {
    let none = Knows::default();
    let knows = knows.unwrap_or(&none);
    let (text, files) = frame.map(|b| (b.context.as_str(), b.files.as_slice())).unwrap_or_default();
    let mut now = Knows { every: mark(&every.text, &every.files), map: mark(&map.context, &map.context_files), frame: mark(text, files), files: knows.files.clone() };
    if now.every == knows.every && now.map == knows.map && now.frame == knows.frame { return News { knows: now, told: None, note: None } }
    let (had, fresh): (Vec<File>, Vec<File>) = every.files.iter().chain(&map.context_files).chain(files).cloned().partition(|f| knows.files.contains(&f.id));
    let lines = show(&fresh, &had);
    now.files.extend(fresh.iter().map(|f| f.id.clone()));
    let part = |tag: &str, text: &str, files: &[File]| {
        if text.is_empty() && files.is_empty() { return format!("<{tag}>(empty)</{tag}>") }
        let list = files.iter().filter_map(|f| lines.get(&f.id)).cloned().collect::<Vec<_>>().join("\n");
        let all: Vec<String> = [text.to_string(), if files.is_empty() { String::new() } else { format!("Files:\n{list}") }].into_iter().filter(|s| !s.is_empty()).collect();
        format!("<{tag}>\n{}\n</{tag}>", all.join("\n\n"))
    };
    let group = frame.map(|b| format!("This chat is in a group{}:\n", if b.title.is_empty() { String::new() } else { format!(" named {}", serde_json::Value::from(b.title.as_str())) })).unwrap_or_default();
    let note = format!("<shared_context>
The person keeps notes in Idea flow that several of their chats share. This is the current version, complete. It replaces every earlier <shared_context> in this chat, and where it differs from what was said before, go by this one. Files that are no longer listed do not count any more. Apply it from now on without remarking on it, and pass on what matters when you give an agent instructions.
{}
{}
{group}{}
</shared_context>", part("for_every_chat", &every.text, &every.files), part("for_chats_on_this_map", &map.context, &map.context_files), part("for_this_group", text, files));
    let told = Told { every: every.text.clone(), every_files: every.files.clone(), map: map.context.clone(), map_files: map.context_files.clone(), frame: text.into(), box_files: files.to_vec(), title: frame.map(|b| b.title.clone()).unwrap_or_default() };
    News { knows: now, told: Some(told), note: Some(note) }
}
