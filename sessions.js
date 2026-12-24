// Reads chats that Claude Code has already saved on this computer. Never writes to them.
// A chat is one .jsonl file: a line per event, each pointing at the one before it through parentUuid.
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");

const ROOT = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
const parse = line => { try { return JSON.parse(line); } catch { return null; } };

function files() {
  const out = []; let dirs = [];
  try { dirs = fs.readdirSync(ROOT(), { withFileTypes: true }).filter(d => d.isDirectory()); } catch { return out; }
  for (const d of dirs) for (const f of fs.readdirSync(path.join(ROOT(), d.name))) if (f.endsWith(".jsonl")) {
    const file = path.join(ROOT(), d.name, f);
    try { const s = fs.statSync(file); out.push({ id: f.slice(0, -6), file, when: s.mtimeMs, size: s.size }); } catch {}
  }
  return out;
}

const cut = (s, n) => s.length > n ? s.slice(0, n) + "\n…" : s;
// One tool call, kept small enough to store and show: what it was about, and the change or input itself.
function step(b, root = "") {
  const i = b.input || {}, about = i.file_path || i.query || i.url || i.pattern || i.command || i.description || i.skill || i.subagent_type || "";
  const out = { id: b.id, name: b.name, about: String(about).replace(root + path.sep, "").replace(/\s+/g, " ").slice(0, 160) };
  if (typeof i.old_string === "string") { out.old = cut(i.old_string, 4000); out.new = cut(String(i.new_string), 4000); }
  else if (typeof i.content === "string" && i.file_path) out.new = cut(i.content, 4000);
  else if (Object.keys(i).length) out.text = cut(typeof i.command === "string" ? i.command : JSON.stringify(i, null, 2), 4000);
  return out;
}
function outcome(st, b) {
  const c = b.content;
  st.out = cut((typeof c === "string" ? c : (c || []).map(x => x.type === "text" ? x.text : `[${x.type}]`).join("\n")).trim(), 1500);
  if (b.is_error) st.error = true;
  // Pictures the tool gave back. The server saves these as files and takes them off again.
  const images = Array.isArray(c) ? c.filter(x => x.type === "image" && x.source?.type === "base64").map(x => x.source) : [];
  if (images.length) st.images = images;
}

// What a turn used, added up from its calls to the model. Each call sends the whole context again.
// `calls` = message id -> { fresh, read, write, out, think }: input that is new, read from the cache or written to it,
// and output, of which some is thinking. Claude Code reports a call several times, with the final counts last.
function call(calls, id, u) {
  const now = { fresh: u.input_tokens || 0, read: u.cache_read_input_tokens || 0, write: u.cache_creation_input_tokens || 0, out: u.output_tokens || 0, think: u.output_tokens_details?.thinking_tokens || 0 };
  const was = calls.get(id); if (was) for (const k in now) now[k] = Math.max(now[k], was[k]);
  if (now.fresh + now.read + now.write + now.out) calls.set(id, now);
}
// `before` = what the turn had used already, when it is run again. `first` = the context its first call was given.
function spent(calls, before) {
  if (!calls.size) return before || null;
  const list = [...calls.values()], out = { ...before, calls: (before?.calls || 0) + list.length };
  for (const k of ["fresh", "read", "write", "out", "think"]) out[k] = list.reduce((s, c) => s + c[k], before?.[k] || 0);
  out.first ??= list[0].fresh + list[0].read + list[0].write; return out;
}
// The same for the last turn of a chat that is already saved.
const lastSpent = lines => parsed(lines).turns.at(-1)?.spent || null;
// Adds the final counts from a transcript to calls that were seen while it was still being written.
function recount(calls, lines) {
  for (const l of lines) { const m = parse(l)?.message; if (m?.usage && calls.has(m.id)) call(calls, m.id, m.usage); }
}

// What the person typed, or null when the line is something Claude Code added by itself.
function typed(e) {
  if (e.type !== "user" || e.isMeta || e.isSidechain || e.isCompactSummary || e.isVisibleInTranscriptOnly) return null;
  if (e.origin?.kind && e.origin.kind !== "human") return null;
  const c = e.message?.content;
  if (Array.isArray(c) && c.some(b => b.type === "tool_result")) return null;
  let s = typeof c === "string" ? c : (c || []).map(b => b.type === "text" ? b.text : b.type === "image" ? "[image]" : b.type === "document" ? "[file]" : "").join("\n");
  const command = /<command-name>([\s\S]*?)<\/command-name>/.exec(s);
  if (command) s = `${command[1]} ${/<command-args>([\s\S]*?)<\/command-args>/.exec(s)?.[1] || ""}`;
  s = s.replace(/<(system-reminder|local-command-\w+|command-\w+|bash-std\w+|task-notification)\b[^>]*>[\s\S]*?<\/\1>/g, "")
    .replace(/<bash-input>([\s\S]*?)<\/bash-input>/g, "! $1").trim();
  return !s || s.startsWith("[Request interrupted") ? null : { text: s, command: !!command };
}

// Newest first. Reads only the start and end of each file, since long chats can be many megabytes.
function list(hide) {
  const out = [];
  for (const { id, file, when, size } of files().sort((a, b) => b.when - a.when)) {
    if (hide.has(id)) continue;
    if (out.length === 200) break;
    const fd = fs.openSync(file, "r");
    const part = (at, n) => { const b = Buffer.alloc(Math.min(n, size - at)); fs.readSync(fd, b, 0, b.length, at); return b.toString().split("\n").map(parse).filter(Boolean); };
    let head, tail;
    try { head = part(0, 600000); tail = part(Math.max(0, size - 100000), 100000); } finally { fs.closeSync(fd); }
    const first = head.map(typed).find(t => t && !t.command)?.text;
    if (!first) continue;
    const all = [...head, ...tail], named = k => all.findLast(e => typeof e[k] === "string" && e[k])?.[k];
    out.push({ id, when, title: (named("customTitle") || named("aiTitle") || first).replace(/\s+/g, " ").slice(0, 120), folder: head.find(e => e.cwd)?.cwd || "" });
  }
  return out;
}

const alias = m => ["opus", "sonnet", "haiku", "fable"].find(a => String(m).includes(a));

// The chat as turns. `cut` is how many lines of the file lead up to the end of that turn.
function read(id) {
  const found = files().find(f => f.id === id); if (!found) return null;
  const chat = parsed(fs.readFileSync(found.file, "utf8").split("\n").filter(l => l.trim()));
  return { ...chat, agents: agents(id).map(a => ({ ...a, ...parsed(a.lines) })) };
}
function parsed(lines) {
  const events = lines.map(parse), at = new Map(), steps = new Map();
  const folder = events.find(e => e?.cwd)?.cwd;
  events.forEach((e, i) => { if (e?.uuid) at.set(e.uuid, i); });
  // Follow the current line of the chat back from its end, which leaves out anything that was rewound.
  const chain = [], seen = new Set();
  let i = events.findLastIndex(e => e && !e.isSidechain && e.uuid && (e.type === "assistant" || e.type === "user"));
  while (i != null && i >= 0 && !seen.has(i)) { seen.add(i); chain.unshift(i); i = at.get(events[i].parentUuid ?? events[i].logicalParentUuid); }

  const turns = []; let turn = null;
  for (const i of chain) {
    const e = events[i], t = typed(e);
    if (t) turns.push(turn = { prompt: t.text, command: t.command, quote: null, parts: [], calls: new Map(), tools: [], model: null, cut: i + 1, at: Date.parse(e.timestamp) || 0 });
    if (!turn) continue;
    turn.cut = Math.max(turn.cut, i + 1);
    if (e.type === "user" && Array.isArray(e.message?.content))
      for (const b of e.message.content) if (b.type === "tool_result" && steps.has(b.tool_use_id)) outcome(steps.get(b.tool_use_id), b);
    if (e.type !== "assistant" || !Array.isArray(e.message?.content)) continue;
    for (const b of e.message.content) {
      if (b.type === "text" && b.text.trim()) turn.parts.push(b.text.trim());
      if (b.type === "tool_use") { const st = step(b, folder); steps.set(b.id, st); turn.tools.push(st); }
    }
    turn.model = alias(e.message.model) || turn.model;
    const u = e.message.usage, n = u && (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
    if (n) { turn.tokens = n; call(turn.calls, e.message.id || e.uuid, u); }
  }
  let model = turns.find(t => t.model)?.model || "sonnet";
  const kept = turns.filter(t => t.parts.length || t.tools.length || !t.command)
    .map(({ parts, command, calls, ...t }) => ({ ...t, spent: spent(calls), model: model = t.model || model, reply: parts.join("\n\n"), status: parts.length ? "done" : "stopped" }));
  return { turns: kept, lines, folder };
}

// Agents that a chat started. Each has its own transcript beside the chat. The lines are changed just enough
// (no longer marked as belonging to another chat) for Claude Code to carry on from them as a chat of their own.
const own = l => { const { agentId, ...e } = parse(l) || {}; return JSON.stringify({ ...e, isSidechain: false }); };
function agents(id, only) {
  const out = []; let dirs = [];
  try { dirs = fs.readdirSync(ROOT()); } catch {}
  for (const d of dirs) {
    const dir = path.join(ROOT(), d, id, "subagents"); if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      const task = /^agent-([\w-]+)\.jsonl$/.exec(f)?.[1]; if (!task || (only && task !== only)) continue;
      try {
        const lines = fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter(l => parse(l)).map(own);
        const meta = parse(fs.readFileSync(path.join(dir, `agent-${task}.meta.json`), "utf8")) || {};
        out.push({ task, lines, tool: meta.toolUseId, type: meta.agentType || "", title: meta.description || "" });
      } catch {}
    }
  }
  return out;
}

// Chats kept for one folder. Claude Code names the place after the folder, with every other character as "-".
const kept = folder => {
  const dir = path.join(ROOT(), fs.realpathSync(folder).replace(/[^a-zA-Z0-9]/g, "-"));
  try { return fs.readdirSync(dir).filter(f => f.endsWith(".jsonl")).map(f => f.slice(0, -6)); } catch { return []; }
};

module.exports = { agents, alias, call, files, kept, lastSpent, list, parsed, read, recount, spent, step, outcome };
