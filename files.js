// Files attached to prompts, and what Claude showed in its replies. Each is kept in data/files/<map>/<id>/<its name>. Images that are too large for Claude
// also have a smaller copy, made by the page, in data/files/<map>/<id>.view.jpg.
const fs = require("node:fs"), path = require("node:path"), { randomUUID } = require("node:crypto");
const { once } = require("node:events");

const MAX = 50e6, IMAGE = 3.7e6, PDF = 10e6, TEXT = 60e3, TOTAL = 20e6;   // bytes; past the last four Claude gets only the path
const tooBig = () => Object.assign(new Error("Files can be up to 50 MB."), { code: 413 });

const TYPES = { ".pdf": "application/pdf" };
function typeOf(file) {
  const fd = fs.openSync(file, "r"), b = Buffer.alloc(12); fs.readSync(fd, b, 0, 12, 0); fs.closeSync(fd);
  const s = b.toString("latin1");                    // looked up in the file itself, since Claude refuses a wrong type
  if (s.startsWith("\x89PNG")) return "image/png";
  if (s.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (s.startsWith("GIF8")) return "image/gif";
  if (s.startsWith("RIFF") && s.slice(8) === "WEBP") return "image/webp";
  return s.startsWith("%PDF-") ? TYPES[".pdf"] : "";
}
function cleanName(name) {
  let s = String(name || "").split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f<>"]/g, "").replace(/^\.+/, "").trim() || "file";
  const ext = path.extname(s).slice(0, 20);
  while (Buffer.byteLength(s) > 180) s = [...s.slice(0, s.length - ext.length)].slice(0, -1).join("") + ext;
  return s;
}

// Everything kept for a turn: what the person attached, what the reply shows, and pictures that tools gave back.
// Shared context files are not in here: they are kept for all maps together, in data/files/shared.
const filesOf = t => [...(t.files || []), ...Object.values(t.shown || {}), ...(t.tools || []).flatMap(s => s.pics || [])];

module.exports = root => {
  const dir = map => path.join(root, map), viewOf = (map, id) => path.join(dir(map), id + ".view.jpg");
  async function write(stream, file) {
    const out = fs.createWriteStream(file); let size = 0, bad = null; out.on("error", e => bad = e);
    try {
      for await (const c of stream) { size += c.length; if (size > MAX) throw tooBig(); if (bad) throw bad; if (!out.write(c)) await once(out, "drain"); }
      out.end(); await once(out, "close"); if (bad) throw bad;
    } catch (e) { out.destroy(); fs.rmSync(file, { force: true }); throw e; }
  }
  function find(map, id) {
    let name; try { [name] = fs.readdirSync(path.join(dir(map), id)); } catch {}
    if (!name) return null;
    const file = path.join(dir(map), id, name), view = fs.existsSync(viewOf(map, id));
    return { id, name, type: typeOf(file), size: fs.statSync(file).size, view, file };
  }
  const info = f => { const { file, ...rest } = f; return rest; };
  async function add(map, name, stream) {
    const id = randomUUID(), folder = path.join(dir(map), id); fs.mkdirSync(folder, { recursive: true });
    try { await write(stream, path.join(folder, cleanName(name))); } catch (e) { fs.rmSync(folder, { recursive: true, force: true }); throw e; }
    return info(find(map, id));
  }
  // Keeps a copy of something Claude shows: a file on this computer, or the data itself.
  function keep(map, name, from) {
    if ((Buffer.isBuffer(from) ? from.length : fs.statSync(from).size) > MAX) throw tooBig();
    const id = randomUUID(), folder = path.join(dir(map), id), file = path.join(folder, cleanName(name)); fs.mkdirSync(folder, { recursive: true });
    try { Buffer.isBuffer(from) ? fs.writeFileSync(file, from) : fs.copyFileSync(from, file); return info(find(map, id)); }
    catch (e) { fs.rmSync(folder, { recursive: true, force: true }); throw e; }
  }
  async function addView(map, id, stream) {
    await write(stream, viewOf(map, id));
    if (typeOf(viewOf(map, id)) !== "image/jpeg") { fs.rmSync(viewOf(map, id), { force: true }); throw Object.assign(new Error("Bad image."), { code: 400 }); }
    return info(find(map, id));
  }
  const remove = (map, id) => { fs.rmSync(path.join(dir(map), id), { recursive: true, force: true }); fs.rmSync(viewOf(map, id), { force: true }); };

  // What Claude is given: images, PDFs and short text files as they are, and for every file a line on where it is saved.
  // `room` = how many bytes may still be shown, since a prompt can only be so large.
  // `pathsOnly` is for trying again after Claude could not take one of them. `pdf` = whether the model can be shown PDFs.
  function given(map, files, pathsOnly, room = TOTAL, pdf = true) {
    const out = [], notes = []; let total = 0;
    for (const { id, name } of files) {
      const f = find(map, id); if (!f) { notes.push(`- ${name} (no longer available)`); continue; }
      const file = f.view ? viewOf(map, id) : f.file, size = fs.statSync(file).size, type = f.view ? "image/jpeg" : f.type;
      let how = "open it from here if you need it";
      if (!pathsOnly && total + size <= room) {
        const source = () => ({ type: "base64", media_type: type, data: fs.readFileSync(file).toString("base64") });
        if (type.startsWith("image/") && size <= IMAGE) { out.push({ type: "image", source: source() }); how = f.view ? "shown above, made smaller" : "shown above"; }
        else if (type === "application/pdf" && pdf && size <= PDF) { out.push({ type: "document", title: f.name, source: source() }); how = "shown above"; }
        else if (!type && size && size <= TEXT) try {
          const s = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
          if (!s.includes("\0")) { out.push({ type: "text", text: `<file name="${f.name}">\n${s}\n</file>` }); how = "shown above"; }
        } catch {}
        if (how.startsWith("shown")) total += size;
      }
      notes.push(`- ${f.file} (${how})`);
    }
    return { out, notes, room: room - total };
  }
  function blocks(map, files, pathsOnly, pdf) {
    const { out, notes, room } = given(map, files, pathsOnly, undefined, pdf);
    out.push({ type: "text", text: `<attached_files>\nThe person attached these files:\n${notes.join("\n")}\n</attached_files>` });
    return { out, room };
  }
  // Drops files that were added to a prompt box and never sent, once they are a day old.
  function sweep(maps, known) {
    let dirs = []; try { dirs = fs.readdirSync(root); } catch {}
    for (const map of dirs) {
      if (!maps.has(map) && known(map)) continue;     // a map that could not be read keeps its files
      const used = new Set((maps.get(map)?.nodes || []).flatMap(n => n.turns.flatMap(t => filesOf(t).map(f => f.id))));
      clean(map, used);
    }
  }
  function clean(map, used) {
    let list = []; try { list = fs.readdirSync(dir(map)); } catch { return; }
    for (const f of list) {
      const id = f.replace(/\.view\.jpg$/, "");
      try { if (!used.has(id) && Date.now() - fs.statSync(path.join(dir(map), f)).mtimeMs > 864e5) remove(map, id); } catch {}
    }
    try { fs.rmdirSync(dir(map)); } catch {}          // only goes if it is empty
  }
  return { add, addView, blocks, clean, dir, filesOf, find, given, info, keep, remove, sweep, viewOf, removeAll: map => fs.rmSync(dir(map), { recursive: true, force: true }) };
};
