//! What is saved. Each map is one JSON file, in the same form the Node version used. Fields this version does not know
//! are kept in `more`, so nothing is lost when a map moves between versions.
//!
//! In JSON some fields are null and some are left out when they are empty. The page reads both the same, except for
//! `spent`: left out means not looked up yet, null means not known.
use indexmap::IndexMap;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map as Object, Value};

fn off(b: &bool) -> bool { !*b }
/// Takes null for the empty value.
fn nul<'de, D: Deserializer<'de>, T: Default + Deserialize<'de>>(d: D) -> Result<T, D::Error> { Ok(Option::deserialize(d)?.unwrap_or_default()) }
fn given<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<Option<T>>, D::Error> { Option::deserialize(d).map(Some) }

/// star and group = where it is in the list of maps, see shelf.rs. `folder` is where its chats work.
/// notes = post-its, see notes.rs. context and context_files = what its chats should know.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Map {
    pub id: String,
    #[serde(default, deserialize_with = "nul")] pub title: String,
    #[serde(default, skip_serializing_if = "off")] pub named: bool,
    #[serde(default, deserialize_with = "nul")] pub updated: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub folder: Option<String>,
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "off")] pub star: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub group: Option<String>,
    pub nodes: Vec<Node>,
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "Vec::is_empty")] pub boxes: Vec<Frame>,
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "Vec::is_empty")] pub notes: Vec<Note>,
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "String::is_empty")] pub context: String,
    #[serde(default, rename = "contextFiles", deserialize_with = "nul", skip_serializing_if = "Vec::is_empty")] pub context_files: Vec<File>,
    #[serde(flatten)] pub more: Object<String, Value>,
}

/// A box: a named frame around cards. color = outline, ink = title, small = minimized, context and files = what its chats should know.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Frame {
    #[serde(default, rename = "turnsOnly", skip_serializing_if = "off")] pub turns_only: bool,
    pub id: String,
    #[serde(default, deserialize_with = "nul")] pub title: String,
    #[serde(default)] pub color: Option<String>,
    #[serde(default)] pub ink: Option<String>,
    #[serde(default, deserialize_with = "nul")] pub small: bool,
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "String::is_empty")] pub context: String,
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "Vec::is_empty")] pub files: Vec<File>,
    #[serde(flatten)] pub more: Object<String, Value>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Note {
    pub id: String,
    pub kind: String,
    #[serde(default, deserialize_with = "nul")] pub title: String,
    #[serde(default, deserialize_with = "nul")] pub text: String,
    #[serde(default, deserialize_with = "nul")] pub items: Vec<Item>,
    #[serde(default)] pub color: Option<String>,
    #[serde(default)] pub x: i64,
    #[serde(default)] pub y: i64,
    #[serde(default)] pub w: i64,
    #[serde(default)] pub h: i64,
    #[serde(default)] pub by: Option<Beside>,
    #[serde(default, deserialize_with = "nul")] pub at: i64,
    #[serde(flatten)] pub more: Object<String, Value>,
}
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Item { pub id: String, pub text: String, #[serde(default)] pub done: bool }
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Beside {
    #[serde(default, skip_serializing_if = "Option::is_none")] pub turn: Option<String>,
    #[serde(default, rename = "box", skip_serializing_if = "Option::is_none")] pub frame: Option<String>,
    #[serde(default)] pub sx: u8,
    #[serde(default)] pub sy: u8,
    #[serde(default)] pub dx: i64,
    #[serde(default)] pub dy: i64,
}

/// from = the parent's turn this branch starts after. A node with `sub` is an agent that Claude started in the parent's
/// turn. It has only its own context: nothing from the parent chat except the instructions it was given.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Node {
    pub id: String,
    #[serde(default)] pub parent: Option<String>,
    #[serde(default)] pub from: Option<String>,
    pub turns: Vec<Turn>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub sub: Option<Agent>,
    #[serde(flatten)] pub more: Object<String, Value>,
}
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Agent {
    pub task: String,
    #[serde(default)] pub tool: Option<String>,
    #[serde(default, rename = "type", deserialize_with = "nul")] pub kind: String,
    #[serde(default, deserialize_with = "nul")] pub title: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Turn {
    pub id: String,
    /// What the person calls this prompt. A card goes by the name of its first one.
    #[serde(default, skip_serializing_if = "Option::is_none")] pub name: Option<String>,
    #[serde(default, deserialize_with = "nul")] pub prompt: String,
    #[serde(default)] pub quote: Option<String>,
    #[serde(default, deserialize_with = "nul")] pub reply: String,
    /// As Claude Code names it, or with who runs it in front: claude-api: (Claude with an API key), codex: (the ChatGPT plan),
    /// openai: (an OpenAI API key) or ollama: (a model on this computer).
    #[serde(default, deserialize_with = "nul")] pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub toolset: Option<String>,
    /// The person turned shared context off for it.
    #[serde(default, rename = "noContext", deserialize_with = "nul", skip_serializing_if = "off")] pub no_context: bool,
    #[serde(default)] pub session: Option<String>,
    /// Codex's id of the turn within `session`. See codex.rs.
    #[serde(default, skip_serializing_if = "Option::is_none")] pub upto: Option<String>,
    /// A later prompt went on in that same session.
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "off")] pub continued: bool,
    /// For imported turns: how many lines of data/imports/<map id>.jsonl lead up to its end.
    #[serde(default, skip_serializing_if = "Option::is_none")] pub cut: Option<usize>,
    /// For an agent's turns: its transcript in data/imports, which the next prompt carries on from.
    #[serde(default)] pub file: Option<String>,
    #[serde(default, deserialize_with = "nul")] pub status: String,
    #[serde(default)] pub error: Option<String>,
    /// The steps Claude took.
    #[serde(default, deserialize_with = "nul")] pub tools: Vec<Step>,
    /// Things it is waiting for the person to answer.
    #[serde(default, deserialize_with = "nul")] pub asks: Vec<Value>,
    /// The size of its context at the end, and how large that can get.
    #[serde(default, skip_serializing_if = "Option::is_none")] pub tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub window: Option<u64>,
    #[serde(default, deserialize_with = "given", skip_serializing_if = "Option::is_none")] pub spent: Option<Option<Spent>>,
    #[serde(default)] pub color: Option<String>,
    /// The id of the box it is in. What follows from it starts in the same one.
    #[serde(default, rename = "box")] pub frame: Option<String>,
    /// It finished or failed and the person has not looked at it yet.
    #[serde(default, deserialize_with = "nul")] pub unseen: bool,
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "Vec::is_empty")] pub marks: Vec<Mark>,
    /// Attachments, kept in data/files.
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "Vec::is_empty")] pub files: Vec<File>,
    /// The folder it was started in, the place it came from, and where it works. The last is kept up to date while it
    /// runs, so it is also where the next prompt starts.
    #[serde(default, skip_serializing_if = "Option::is_none")] pub began: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub before: Option<Place>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub place: Option<Place>,
    /// Copies of the files the reply shows, by the path it gives.
    #[serde(default, skip_serializing_if = "Option::is_none")] pub shown: Option<IndexMap<String, File>>,
    /// Which shared context the chat has after this turn, and the text and files of it if this turn brought it. See context.rs.
    #[serde(default, skip_serializing_if = "Option::is_none")] pub knows: Option<Knows>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub told: Option<Told>,
    /// "claude" if Claude wrote the prompt, as it does for the agents it starts.
    #[serde(default, skip_serializing_if = "Option::is_none")] pub by: Option<String>,
    /// Other chats combined into this one.
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "Vec::is_empty")] pub with: Vec<With>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub at: Option<i64>,
    /// For a message to an agent at work: waiting, passed or failed.
    #[serde(default)] pub sent: Option<String>,
    /// The chat was summarized to free up context.
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "off")] pub compacted: bool,
    /// Claude Code has to write its instructions afresh from here on.
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "off")] pub rewrite: bool,
    #[serde(flatten)] pub more: Object<String, Value>,
}
impl Turn {
    pub fn running(&self) -> bool { self.status == "running" }
    pub fn mode(&self) -> &str { self.mode.as_deref().filter(|s| !s.is_empty()).unwrap_or("default") }
    pub fn toolset(&self) -> &str { self.toolset.as_deref().filter(|s| !s.is_empty()).unwrap_or("full") }
    pub fn agent(&self) -> &str { self.agent.as_deref().unwrap_or("") }
    pub fn effort(&self) -> &str { self.effort.as_deref().unwrap_or("") }
    /// Usage that was never found counts as not known.
    pub fn settle_spent(&mut self) { self.spent.get_or_insert(None); }
    pub fn told_files(&self) -> impl Iterator<Item = &File> { self.told.iter().flat_map(|t| t.files()) }
}

/// tree = the top folder of its git worktree, left out when that is the one the map itself is in.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Place {
    pub folder: String,
    #[serde(default)] pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub tree: Option<String>,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct File {
    pub id: String,
    #[serde(default)] pub name: String,
    #[serde(default, rename = "type")] pub kind: String,
    #[serde(default)] pub size: u64,
    #[serde(default)] pub view: bool,
    #[serde(default, skip_serializing_if = "off")] pub shared: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub stamp: Option<String>,
}

/// at = characters before it, not counting spaces.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Mark { pub id: String, pub part: String, pub text: String, pub at: i64, pub color: String }

/// One step. `pics` are pictures its tool gave back. `images` and `shows` are only there until those are saved.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Step {
    #[serde(default, skip_serializing_if = "Option::is_none")] pub id: Option<String>,
    #[serde(default, deserialize_with = "nul")] pub name: String,
    #[serde(default, deserialize_with = "nul")] pub about: String,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub old: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub new: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub out: Option<String>,
    #[serde(default, deserialize_with = "nul", skip_serializing_if = "off")] pub error: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub pics: Option<Vec<File>>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub to: Option<String>,
    #[serde(skip)] pub images: Vec<Image>,
    #[serde(skip)] pub shows: Option<String>,
    #[serde(flatten)] pub more: Object<String, Value>,
}
#[derive(Clone, Default)]
pub struct Image { pub kind: String, pub data: String }

/// What a turn used, see sessions.rs. cost = dollars at API prices, agents it started included, so their own turns have none.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Spent {
    #[serde(default)] pub calls: u64,
    #[serde(default)] pub fresh: u64,
    #[serde(default)] pub read: u64,
    #[serde(default)] pub write: u64,
    #[serde(default)] pub out: u64,
    #[serde(default)] pub think: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub first: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub cost: Option<f64>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Knows {
    #[serde(default, deserialize_with = "nul")] pub every: String,
    #[serde(default, deserialize_with = "nul")] pub map: String,
    #[serde(default, rename = "box", deserialize_with = "nul")] pub frame: String,
    #[serde(default, deserialize_with = "nul")] pub files: Vec<String>,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Told {
    #[serde(default)] pub every: String,
    #[serde(default)] pub every_files: Vec<File>,
    #[serde(default, skip_serializing_if = "String::is_empty")] pub map: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")] pub map_files: Vec<File>,
    #[serde(default, rename = "box")] pub frame: String,
    #[serde(default)] pub box_files: Vec<File>,
    #[serde(default)] pub title: String,
}
impl Told {
    pub fn files(&self) -> impl Iterator<Item = &File> { self.every_files.iter().chain(&self.map_files).chain(&self.box_files) }
}

/// from = the turn it was taken at, turns = what is covered, text = what Claude is given, brief = as a summary, done = it is written.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct With {
    pub from: String,
    #[serde(default)] pub title: String,
    #[serde(default)] pub turns: Vec<String>,
    #[serde(default)] pub text: String,
    #[serde(default)] pub files: bool,
    #[serde(default)] pub brief: bool,
    #[serde(default, skip_serializing_if = "off")] pub done: bool,
}
