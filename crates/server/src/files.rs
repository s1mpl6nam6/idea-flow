//! Files attached to prompts, and what Claude showed in its replies. Each is kept in data/files/<map>/<id>/<its name>.
//! Images that are too large for Claude also have a smaller copy, made by the page, in data/files/<map>/<id>.view.jpg.
use crate::model::{File, Turn};
use crate::util::*;
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};

pub const MAX: u64 = 50_000_000;
/// Bytes. Past these Claude gets only the path.
const IMAGE: u64 = 3_700_000;
const PDF: u64 = 10_000_000;
const TEXT: u64 = 60_000;
pub const TOTAL: u64 = 20_000_000;
/// Where the files of shared context are kept, in place of a map id.
pub const SHELF: &str = "shared";

/// Looked up in the file itself, since Claude refuses a wrong type.
pub fn type_of(file: &Path) -> &'static str {
    let mut b = Vec::new();
    let _ = std::fs::File::open(file).map(|f| f.take(12).read_to_end(&mut b));
    if b.starts_with(b"\x89PNG") { "image/png" }
    else if b.starts_with(b"\xff\xd8\xff") { "image/jpeg" }
    else if b.starts_with(b"GIF8") { "image/gif" }
    else if b.starts_with(b"RIFF") && b.get(8..) == Some(b"WEBP") { "image/webp" }
    else if b.starts_with(b"%PDF-") { "application/pdf" }
    else { "" }
}
fn clean_name(name: &str) -> String {
    let s: String = name.rsplit(['/', '\\']).next().unwrap_or("").chars().filter(|c| !c.is_control() && !"<>\"".contains(*c)).collect();
    let s = s.trim_start_matches('.').trim();
    let mut s = if s.is_empty() { "file".to_string() } else { s.to_string() };
    let ext = s.rfind('.').filter(|i| *i > 0).map(|i| clip(&s[i..], 20)).unwrap_or_default();
    let mut stem = s[..s.len() - ext.len().min(s.len())].to_string();
    if !s.ends_with(&ext) { stem = s.clone(); }
    while s.len() > 180 && stem.pop().is_some() { s = format!("{stem}{ext}"); }
    s
}

/// Everything kept for a turn: what the person attached, what the reply shows, and pictures that tools gave back.
/// Shared context files are not in here: they are kept for all maps together, in data/files/shared.
pub fn files_of(t: &Turn) -> Vec<String> {
    t.files.iter().chain(t.shown.iter().flat_map(|s| s.values())).chain(t.tools.iter().flat_map(|s| s.pics.iter().flatten())).map(|f| f.id.clone()).collect()
}

pub enum From<'a> { Disk(&'a Path), Data(&'a [u8]) }
pub struct Given { pub out: Vec<Value>, pub notes: Vec<String>, pub room: u64 }
pub struct Found { pub info: File, pub path: PathBuf }

pub struct Files { root: PathBuf }
impl Files {
    pub fn new(root: PathBuf) -> Self { Files { root } }
    pub fn dir(&self, map: &str) -> PathBuf { self.root.join(map) }
    pub fn view_of(&self, map: &str, id: &str) -> PathBuf { self.dir(map).join(format!("{id}.view.jpg")) }

    pub fn find(&self, map: &str, id: &str) -> Option<Found> {
        if !good_id(id) { return None }
        let path = std::fs::read_dir(self.dir(map).join(id)).ok()?.next()?.ok()?.path();
        let info = File { id: id.into(), name: path.file_name()?.to_string_lossy().into(), kind: type_of(&path).into(), size: path.metadata().ok()?.len(), view: self.view_of(map, id).exists(), ..Default::default() };
        Some(Found { info, path })
    }
    pub fn path_of(&self, map: &str, id: &str) -> Option<String> { self.find(map, id).map(|f| show(&f.path)) }

    /// Makes the folder for a new file. Gives its id and where to write it.
    pub fn place(&self, map: &str, name: &str) -> std::io::Result<(String, PathBuf)> {
        let id = uuid();
        let folder = self.dir(map).join(&id);
        std::fs::create_dir_all(&folder)?;
        Ok((id, folder.join(clean_name(name))))
    }
    /// Keeps a copy of something Claude shows: a file on this computer, or the data itself.
    pub fn keep(&self, map: &str, name: &str, from: From) -> Option<File> {
        let size = match &from { From::Disk(p) => p.metadata().ok()?.len(), From::Data(d) => d.len() as u64 };
        if size > MAX { return None }
        let (id, file) = self.place(map, name).ok()?;
        let done = match from { From::Disk(p) => std::fs::copy(p, &file).map(|_| ()), From::Data(d) => std::fs::write(&file, d) };
        if done.is_err() { self.remove(map, &id); return None }
        self.find(map, &id).map(|f| f.info)
    }
    pub fn remove(&self, map: &str, id: &str) {
        if !good_id(id) { return }
        let _ = std::fs::remove_dir_all(self.dir(map).join(id));
        let _ = std::fs::remove_file(self.view_of(map, id));
    }
    pub fn remove_all(&self, map: &str) { let _ = std::fs::remove_dir_all(self.dir(map)); }

    /// What Claude is given: images, PDFs and short text files as they are, and for every file a line on where it is saved.
    /// `room` = how many bytes may still be shown, since a prompt can only be so large.
    /// `paths_only` is for trying again after Claude could not take one of them. `pdf` = whether the model can be shown PDFs.
    pub fn given(&self, map: &str, files: &[File], paths_only: bool, room: u64, pdf: bool) -> Given {
        let (mut out, mut notes, mut total) = (vec![], vec![], 0);
        for f in files {
            let Some(Found { info, path }) = self.find(map, &f.id) else { notes.push(format!("- {} (no longer available)", f.name)); continue };
            let file = if info.view { self.view_of(map, &f.id) } else { path.clone() };
            let size = file.metadata().map(|m| m.len()).unwrap_or(0);
            let kind = if info.view { "image/jpeg" } else { info.kind.as_str() };
            let mut how = "open it from here if you need it";
            if !paths_only && total + size <= room && let Ok(data) = std::fs::read(&file) {
                let source = || json!({ "type": "base64", "media_type": kind, "data": B64.encode(&data) });
                if kind.starts_with("image/") && size <= IMAGE {
                    out.push(json!({ "type": "image", "source": source() }));
                    how = if info.view { "shown above, made smaller" } else { "shown above" };
                } else if kind == "application/pdf" && pdf && size <= PDF {
                    out.push(json!({ "type": "document", "title": info.name, "source": source() }));
                    how = "shown above";
                } else if kind.is_empty() && size > 0 && size <= TEXT && let Ok(s) = String::from_utf8(data) && !s.contains('\0') {
                    out.push(json!({ "type": "text", "text": format!("<file name=\"{}\">\n{s}\n</file>", info.name) }));
                    how = "shown above";
                }
                if how.starts_with("shown") { total += size; }
            }
            notes.push(format!("- {} ({how})", path.display()));
        }
        Given { out, notes, room: room - total }
    }
    pub fn blocks(&self, map: &str, files: &[File], paths_only: bool, pdf: bool) -> Given {
        let mut g = self.given(map, files, paths_only, TOTAL, pdf);
        g.out.push(json!({ "type": "text", "text": format!("<attached_files>\nThe person attached these files:\n{}\n</attached_files>", g.notes.join("\n")) }));
        g
    }

    pub fn maps(&self) -> Vec<String> {
        std::fs::read_dir(&self.root).map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into()).collect()).unwrap_or_default()
    }
    /// Drops files that nothing uses, once they are a day old: those that were added to a prompt box and never sent.
    pub fn clean(&self, map: &str, used: &HashSet<String>) {
        let Ok(list) = std::fs::read_dir(self.dir(map)) else { return };
        for e in list.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let id = name.strip_suffix(".view.jpg").unwrap_or(&name);
            let old = e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|d| d.as_secs() > 86400));
            if old && !used.contains(id) { self.remove(map, id); }
        }
        let _ = std::fs::remove_dir(self.dir(map)); // only goes if it is empty
    }
}
