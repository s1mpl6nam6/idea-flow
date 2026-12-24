#!/usr/bin/env node
// Local server: serves the canvas and runs every prompt through the Claude Code CLI that is already
// signed in on this computer. No npm packages needed.
//
//   node server.js [folder] [--port 4141] [--allow-skip-permissions] [-- extra claude flags]
//
// How separate contexts work: every reply is saved by Claude Code as its own session. The next prompt
// resumes the session of the turn it follows with --fork-session, which copies that history into a new
// session. So each turn is a snapshot that any number of branches can start from, and branches never
// see each other.
const Sessions = require("./sessions.js"), openFiles = require("./files.js"), Trees = require("./worktrees.js"), openGuide = require("./guide.js"), news = require("./context.js"), Combine = require("./combine.js");
const http = require("node:http"), fs = require("node:fs"), path = require("node:path");
const { spawn } = require("node:child_process"), { randomUUID } = require("node:crypto");

const args = process.argv.slice(2), split = args.indexOf("--");
const extra = split < 0 ? [] : args.splice(split).slice(1);
const option = (name, fallback) => {
  const i = args.indexOf("--" + name);
  return i < 0 ? fallback : args.splice(i, 2)[1];
};
const flag = name => { const i = args.indexOf("--" + name); if (i >= 0) args.splice(i, 1); return i >= 0; };
const PORT = +option("port", 4141), SKIP = flag("allow-skip-permissions");
if (option("tools")) console.log("--tools is now set per chat, under Options.");
const FOLDER = path.resolve(args[0] || process.cwd());
const DATA = process.env.IDEA_FLOW_DATA || path.join(__dirname, "data");
const PUBLIC = path.join(__dirname, "public");
const CLAUDE = process.env.CLAUDE_BIN || "claude";

const WEB = "WebSearch,WebFetch", READ = "Read,Glob,Grep," + WEB;
const TOOLS = {
  full: [],                                        // everything Claude Code is set up with here, MCP servers included
  read: ["--tools", READ, "--allowedTools", WEB, "--strict-mcp-config"],
  none: ["--tools", "", "--strict-mcp-config"],
};
const MODES = ["default", "acceptEdits", "plan", "auto", ...(SKIP ? ["bypassPermissions"] : [])];
const goodColor = s => typeof s === "string" && /^(#[0-9a-f]{6}|yellow|orange|green|blue|pink)$/.test(s);   // names are from older maps
const EFFORTS = ["", "low", "medium", "high", "xhigh", "max"];
if (!fs.existsSync(FOLDER)) { console.error(`No such folder: ${FOLDER}`); process.exit(1); }
fs.mkdirSync(DATA, { recursive: true });

const STYLE = "The person is talking to you through a branching chat canvas. Replies are shown as Markdown, with LaTeX between $ or $$ signs. Answer in full in your reply text."
  + " To show the person a picture, drawing, chart or page, put it in the reply itself: ![title](/path/to/file) for a png, jpg, gif, webp, svg, html or pdf file (path in <> if it has spaces), or the source in a ```svg block or in a ```html block that starts with <!doctype html>."
  + " Drawings and pages appear on white. Pages can run scripts but must be one self-contained file: no storage or network, except scripts and styles from cdnjs, jsdelivr and unpkg.";
const SHARED = " Other chats may be working in this folder too, so to work on another git branch, enter a new worktree and leave the branch checked out here as it is.";

/* ---------- saved maps ---------- */
// map  { id, title, updated, folder, nodes: [node], boxes: [box] }
// box  { id, title, color, ink, small, context, files }  a named frame around cards: color = outline, ink = title, small = minimized, context and files = what its chats should know
// node { id, parent, from, turns: [turn] }        from = the parent's turn this branch starts after
// turn { id, prompt, quote, reply, model, mode, agent, effort, toolset, session, cut, status, error, tools, asks, tokens, window, spent, color, box, unseen, marks, files, began, before, place, shown }
//      place = where it works { folder, branch, tree }, kept up to date while it runs, so also where the next prompt starts
//              tree = the top folder of its git worktree, left out when that is the one the map itself is in
//      before = the place it came from, began = the folder it was started in
//      box = the id of the box it is in. The next turn, branches and agents that follow from it start in the same one
//      unseen = it finished or failed and the person has not looked at it yet
//      files = attachments { id, name, type, size, view }, kept in data/files
//      shown = copies of the files the reply shows, by the path it gives. A step's `pics` are pictures its tool gave back
//      knows = which shared context the chat has after this turn, told = the text and files of it if this turn brought it. See context.js
//      by = "claude" if Claude wrote the prompt, as it does for the agents it starts
//      marks = highlights { id, part: prompt or reply, text, at, color }, at = characters before it, not counting spaces
//      with = other chats combined into this one { from, title, turns, text, files, brief, done }: from = the turn each was
//             taken at, turns = what is covered, text = what Claude is given, brief = as a summary, done = it is written
//      tokens = the size of its context at the end, window = how large that can get
//      spent = what it used { calls, fresh, read, write, out, think, first, cost }, see sessions.js. null = not known.
//              cost = dollars at API prices, agents it started included, so their own turns have none
//      tools = the steps Claude took, asks = things it is waiting for the person to answer
//      file = for an agent's turns: its transcript in data/imports, which the next prompt carries on from
//      sent = for a message to an agent at work: waiting, passed or failed
// A node with `sub` { task, tool, type, title } is an agent that Claude started in the parent's turn. It has only
// its own context: nothing from the parent chat except the instructions it was given.
//      cut = for imported turns: how many lines of data/imports/<map id>.jsonl lead up to its end

const maps = new Map();
for (const f of fs.readdirSync(DATA).filter(f => f.endsWith(".json"))) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(DATA, f), "utf8"));
    for (const n of m.nodes) for (const t of n.turns) if (t.status === "running") { t.status = "stopped"; t.session = null; t.asks = []; }
    maps.set(m.id, m);
  } catch (e) { console.error(`Skipped ${f}: ${e.message}`); }
}
const IMPORTS = path.join(DATA, "imports"), OWN = path.join(DATA, "sessions.txt");
fs.mkdirSync(IMPORTS, { recursive: true });
const importOf = m => path.join(IMPORTS, m.id + ".jsonl");
// Sessions made by this app, so the import list can leave them out.
const own = new Set(fs.existsSync(OWN) ? fs.readFileSync(OWN, "utf8").split("\n") : []);
for (const m of maps.values()) for (const n of m.nodes) for (const t of n.turns) if (t.session) own.add(t.session);
const SHELF = "shared";                              // where the files of shared context are kept, in place of a map id
const Files = openFiles(path.join(DATA, "files"));
Files.sweep(maps, id => id === SHELF || fs.existsSync(path.join(DATA, id + ".json")));
const CONTEXT = path.join(DATA, "context.md");        // what every chat on every map should know
const CONTEXT_FILES = path.join(DATA, "context-files.jsonl");
let everyChat = { text: "", files: [] };
try { everyChat.text = fs.readFileSync(CONTEXT, "utf8"); } catch {}
try { everyChat.files = fs.readFileSync(CONTEXT_FILES, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)); } catch {}
const newsFor = (m, turn, knows, show) => news(knows, everyChat, (m.boxes || []).find(b => b.id === turn.box), (fresh, had) =>
  new Map([...show(fresh).map((line, i) => [fresh[i].id, line]), ...had.map(f => [f.id, `- ${Files.find(SHELF, f.id)?.file || f.name} (you have this from earlier in this chat)`])]));
const toldFiles = t => [...(t.told?.everyFiles || []), ...(t.told?.boxFiles || [])];
// Files taken out of the shared context stay while a chat still shows that it got them. If a map could not be read, it may need them.
if (fs.readdirSync(DATA).filter(f => f.endsWith(".json")).length === maps.size) Files.clean(SHELF, new Set([...everyChat.files,
  ...[...maps.values()].flatMap(m => [...(m.boxes || []).flatMap(b => b.files || []), ...m.nodes.flatMap(n => n.turns.flatMap(toldFiles))])].map(f => f.id)));
const fileOf = m => path.join(DATA, m.id + ".json");
function save(m, quiet) {                            // quiet = not a reason to move it up the list
  if (!maps.has(m.id)) return; tellStatus();
  if (!quiet) m.updated = Date.now();
  const tmp = fileOf(m) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(m, null, 1)); fs.renameSync(tmp, fileOf(m));
}

/* ---------- live updates ---------- */

const listeners = new Map();                       // map id -> open event streams
let usage = null;
const write = (res, data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
const tell = (m, data) => { listeners.get(m.id)?.forEach(res => write(res, data)); if (data.type !== "delta") tellStatus(); };

// The chats on every map that are at work, wait for the person, or ended without the person having looked. Agents are
// left out while only Claude talks to them, since the chat that started them stands for them, unless they wait for the person.
function statusList() {
  const line = s => s.replace(/\s+/g, " ").trim().slice(0, 160), out = [];
  for (const m of maps.values()) for (const n of m.nodes) {
    const t = n.turns.at(-1); if (!t) continue;
    const works = t.status === "running", asks = works && t.asks?.length > 0; if (!works && !t.unseen) continue;
    if (n.sub && !asks && (t.by === "claude" || n.turns.length === 1)) continue;
    out.push({ map: m.id, on: m.title, turn: t.id, title: line(n.sub?.title || n.turns[0].prompt), latest: n.turns.length > 1 ? line(t.prompt) : "", at: t.at || 0,
      state: asks ? "needs" : works ? "working" : t.status === "failed" ? "failed" : "done" });
  }
  return out.sort((a, b) => b.at - a.at);
}
// Goes to every open page, a moment later, so that a chat the person has in front of them is marked as seen before it is counted.
let statusTimer = null, statusSent = "";
function tellStatus() {
  statusTimer ||= setTimeout(() => {
    statusTimer = null; const chats = statusList(), now = JSON.stringify(chats); if (now === statusSent) return; statusSent = now;
    for (const list of listeners.values()) for (const res of list) write(res, { type: "chats", chats });
  }, 200);
}

function see(m, turns) {
  turns = turns.filter(t => t.unseen); if (!turns.length) return;
  for (const t of turns) t.unseen = false;
  save(m, true); tell(m, { type: "seen", turns: turns.map(t => t.id) });
}

/* ---------- what Claude shows ---------- */

const SHOWS = /\.(png|jpe?g|gif|webp|svg|html?|pdf)$/i;
const plainPath = s => { try { return decodeURIComponent(s); } catch { return s; } };
// Copies the files a reply shows, as in ![title](chart.png), so it still shows them once they are changed or gone.
function keepShown(m, node, turn) {
  let changed = false;
  for (const [, to] of (turn.reply || "").replace(/^ *(```|~~~)[\s\S]*?(^ *\1|$(?![\s\S]))/gm, "").matchAll(/!\[[^\]\n]*\]\(\s*(<[^<>\n]+>|(?:[^()\s]|\([^()\s]*\))+)/g)) {
    const key = plainPath(to.replace(/^<|>$/g, "")); if (!SHOWS.test(key) || /^(https?|data):/i.test(key)) continue;
    const file = path.resolve(turn.place?.folder || turn.began || folderOf(m), key.replace(/^file:\/\//, "").replace(/^~(?=\/)/, require("node:os").homedir()));
    try {
      const s = fs.statSync(file), stamp = `${s.mtimeMs} ${s.size}`, old = turn.shown?.[key]; if (!s.isFile() || old?.stamp === stamp) continue;
      turn.shown = { ...turn.shown, [key]: { ...Files.keep(m.id, path.basename(file), file), stamp } }; changed = true;
      if (old) Files.remove(m.id, old.id);
    } catch {}                                       // not there, or too large: the page says so
  }
  if (changed) tell(m, { type: "shown", node: node.id, turn: turn.id, shown: turn.shown });
}
// Moves the pictures a tool gave back out of the step and into files.
function keepPictures(m, st) {
  const images = st.images; delete st.images; if (!images) return;
  st.pics = images.flatMap((x, i) => { try { return [Files.keep(m.id, `${st.name.replace(/^mcp__/, "")}-${i + 1}.${/^image\/(\w+)/.exec(x.media_type)?.[1] || "png"}`, Buffer.from(x.data, "base64"))]; } catch { return []; } });
}
// Claude Code's own artifacts are published from a file, which is shown here too.
function keepArtifact(m, st, file, folder) {
  if (st.error || !file || !SHOWS.test(file)) return;
  try { st.pics = [Files.keep(m.id, path.basename(file), path.resolve(folder, file))]; } catch {}
}

/* ---------- usage of turns from before it was counted ---------- */

// Looks it up in what Claude Code has saved, once per turn, a little at a time so that nothing else has to wait.
const recalling = new Set();
async function recall(m) {
  const list = m.nodes.flatMap(n => n.turns).filter(t => t.spent === undefined && t.status !== "running"); if (!list.length || recalling.has(m.id)) return;
  recalling.add(m.id);
  try {
    const saved = new Map(Sessions.files().map(f => [f.id, f.file])), read = async f => (await fs.promises.readFile(f, "utf8")).split("\n").filter(l => l.trim()), found = {};
    let imported = null;
    for (const t of list) {
      let spent = null;
      try {
        if (saved.has(t.session)) spent = Sessions.lastSpent(await read(saved.get(t.session)));
        else if (t.file) spent = Sessions.lastSpent(await read(path.join(IMPORTS, t.file)));
        else if (t.cut) spent = (imported ||= Sessions.parsed(await read(importOf(m))).turns).find(x => x.cut === t.cut)?.spent || null;
      } catch {}
      if (t.spent === undefined && t.status !== "running") found[t.id] = t.spent = spent;
      await new Promise(setImmediate);
    }
    save(m, true); tell(m, { type: "spents", spent: found });
  } finally { recalling.delete(m.id); }
}

/* ---------- running Claude ---------- */

const running = new Map();                         // turn id -> { child, send, asks }, shared with the agents it started

// Every turn leading up to (not including) `turn`, oldest first, across parent branches.
function history(m, node, turn) {
  const out = [];
  for (let n = node, stop = n.turns.indexOf(turn); n;) {
    out.unshift(...n.turns.slice(0, stop));
    const up = !n.sub && m.nodes.find(x => x.id === n.parent);
    if (!up) break;
    stop = up.turns.findIndex(t => t.id === n.from) + 1;
    n = up;
  }
  return out;
}
const asked = t => (t.quote ? t.quote.split("\n").map(l => "> " + l).join("\n") + "\n\n" : "") + t.prompt;
const named = t => t.files?.length ? `[Attached: ${t.files.map(f => f.name).join(", ")}]\n` : "";

// Resume from the nearest turn that has a session (or an imported transcript to cut). Turns after it (stopped or failed ones, or ones whose
// session file Claude Code has cleaned up) are passed along as text, so the context is never lost.
function contextFor(m, node, turn) {
  const past = history(m, node, turn);
  const at = past.findLastIndex(t => t.session || t.cut || t.file);
  const loose = past.slice(at + 1).filter(t => t.reply || t.status === "done");
  const text = loose.map(t => `<user>\n${Combine.words(t.with)}${named(t)}${asked(t)}\n</user>\n<assistant>\n${t.reply}\n</assistant>`).join("\n");
  return { base: past[at], files: [...loose, turn].flatMap(t => t.files || []), any: [...past, turn].some(t => t.files?.length || t.with?.some(w => w.files)), prompt: (text ? `<earlier_conversation>\n${text}\n</earlier_conversation>\n\n` : "") + Combine.words(turn.with) + asked(turn) };
}
// What combining would pass on, with the turn `from` as the chat that is carried on.
function combined(m, from, ids) {
  need(Array.isArray(ids) && ids.length && ids.length <= 30, "Choose the chats to combine.");
  const find = id => { const node = m.nodes.find(n => n.turns.some(t => t.id === id)); return { node: need(node, "One of these chats no longer exists.", 404), turn: node.turns.find(t => t.id === id) }; };
  const base = find(from).turn, others = [...new Set(ids)].filter(id => id !== from).map(id => find(id).turn);
  need(![base, ...others].some(t => t.status === "running"), "Wait until these chats have finished.", 409);
  return { base, list: Combine.gather({ base, others, line: t => [...history(m, find(t.id).node, t), t], fileOf: id => Files.find(m.id, id)?.file,
    titleOf: end => { const { node } = find(end.id); return node.sub?.title || node.turns[0].prompt; } }) };
}

function childEnv() {
  const env = { ...process.env };
  // With these set, Claude Code would bill an API account in place of the signed-in plan.
  delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN;
  return env;
}

// The folder a map was started in. The one the server was started with stands in for a folder that is gone.
const folderOf = m => m.folder && fs.existsSync(m.folder) ? m.folder : FOLDER;

const placeOf = (m, folder) => {
  const { root, branch } = Trees.where(folder);
  return { folder, branch, tree: root === Trees.where(folderOf(m)).root ? undefined : root };
};
const samePlace = (a, b) => a.folder === b.folder && a.branch === b.branch && a.tree === b.tree;
const homeOf = m => ({ ...placeOf(m, folderOf(m)), git: !!Trees.where(folderOf(m)).repo });

const PROTOCOL = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio"];
const readLines = (stream, each) => {
  let buffer = ""; stream.setEncoding("utf8");
  stream.on("data", d => { buffer += d; const lines = buffer.split("\n"); buffer = lines.pop(); for (const l of lines) if (l.trim()) each(l); });
};

// Runs a prompt, after summarizing the chats combined into it if the person asked for that.
async function begin(m, node, turn) {
  const list = (turn.with || []).filter(w => w.brief && !w.done); if (!list.length) return run(m, node, turn);
  const work = Combine.summarize(list, { claude: CLAUDE, env: childEnv(), cwd: DATA, extra });
  const job = { child: { kill: work.stop }, send() {}, stopped: false, asks: new Map(), subs: new Map(), cancel: work.stop };
  Object.assign(turn, { status: "running", reply: "", error: null, unseen: false, tools: [], asks: [] }); running.set(turn.id, job);
  save(m); tell(m, { type: "turn", node: node.id, turn });
  const { used, error } = await work.done; running.delete(turn.id);
  for (const { usage: u, cost } of used) {           // counts for this turn, but is not part of its context
    const s = turn.spent ||= { calls: 0, fresh: 0, read: 0, write: 0, out: 0, think: 0, cost: 0 };
    s.calls++; s.fresh += u.input_tokens || 0; s.read += u.cache_read_input_tokens || 0; s.write += u.cache_creation_input_tokens || 0;
    s.out += u.output_tokens || 0; s.think += u.output_tokens_details?.thinking_tokens || 0; s.cost = (s.cost || 0) + cost;
  }
  if (!maps.has(m.id) || !m.nodes.includes(node)) return;
  if (!job.stopped && !error) return run(m, node, turn);
  Object.assign(turn, job.stopped ? { status: "stopped" } : { status: "failed", unseen: true, error: error.code === "ENOENT" ? `Could not find "${CLAUDE}".` : error.message });
  turn.spent ??= null; save(m); tell(m, { type: "turn", node: node.id, turn });
}

function run(m, node, turn) {
  const { base, prompt, files, any } = contextFor(m, node, turn);
  turn.began ||= folderOf(m); turn.place = placeOf(m, turn.began); turn.before ||= turn.place;
  // The history says it was somewhere else, and Claude goes by that unless it is told.
  const old = base && { folder: base.began || folderOf(m), branch: base.place ? base.place.branch : turn.place.branch };
  const moved = old && (old.folder !== turn.began || old.branch !== turn.place.branch)
    && `[From Idea flow, not typed by the person: this chat now works in ${turn.began}${turn.place.branch ? `, on git branch ${turn.place.branch}` : ""}. Use this folder and not ${old.folder === turn.began ? "the branch from before" : old.folder}. Files may differ from what you saw earlier.]`;
  const pathsOnly = turn.toolset !== "none" && /image|pdf|document|page|too (large|long)/i.test(turn.error || "");   // tried before, and it was refused
  for (const f of Files.filesOf({ ...turn, files: [] })) Files.remove(m.id, f.id);
  Object.assign(turn, { status: "running", reply: "", shown: undefined, error: null, session: null, file: null, sent: null, unseen: false, tools: [], asks: [],
    marks: (turn.marks || []).filter(h => h.part === "prompt") });          // the reply they were on is being replaced
  const mine = files.length ? Files.blocks(m.id, files, pathsOnly) : { out: [] }; let shared = [];
  const { note, ...fresh } = newsFor(m, turn, base?.knows, list => { const g = Files.given(SHELF, list, pathsOnly, mine.room); shared = g.out; return g.notes; }); turn.told = undefined; Object.assign(turn, fresh);
  if (note && prompt.startsWith("/")) turn.knows = base?.knows;                // a command may not pass it on to Claude, so it comes again
  const dirs = [...(any ? [Files.dir(m.id)] : []), ...new Set([...history(m, node, turn), turn].flatMap(toldFiles).map(f => path.join(Files.dir(SHELF), f.id)).filter(d => fs.existsSync(d)))];
  const argv = [...PROTOCOL, "--include-partial-messages", "--forward-subagent-text", "--model", turn.model, "--permission-mode", turn.mode || "default",
    ...(dirs.length ? ["--add-dir", ...dirs] : []), "--append-system-prompt", STYLE + (Trees.where(turn.began).repo && (turn.toolset || "full") === "full" ? SHARED : ""), ...TOOLS[turn.toolset || "full"]];
  if (turn.agent) argv.push("--agent", turn.agent);
  if (turn.effort) argv.push("--effort", turn.effort);
  if (SKIP) argv.push("--allow-dangerously-skip-permissions");
  // Claude Code reuses the instructions a chat began with, so a change of agent needs them written afresh from there on.
  turn.rewrite = !!base && (!!base.rewrite || (base.agent || "") !== (turn.agent || ""));
  if (turn.rewrite) argv.push("--system-prompt-snapshot", "off");
  let cutFile = null;
  if (base && !base.session && base.file) {
    if (!fs.existsSync(path.join(IMPORTS, base.file))) { base.file = null; return run(m, node, turn); }
  } else if (base && !base.session) {
    // Give Claude the imported chat exactly as it stood at the end of that turn, tool results included.
    try {
      const lines = fs.readFileSync(importOf(m), "utf8").split("\n").slice(0, base.cut);
      cutFile = path.join(IMPORTS, `cut-${turn.id}.jsonl`); fs.writeFileSync(cutFile, lines.join("\n") + "\n");
    } catch { base.cut = null; return run(m, node, turn); }
  }
  if (base) argv.push("--resume", cutFile || base.session || path.join(IMPORTS, base.file), "--fork-session");
  const child = spawn(CLAUDE, [...argv, ...extra], { cwd: turn.began, env: childEnv(), windowsHide: true });
  const send = o => { if (child.stdin.writable) child.stdin.write(JSON.stringify(o) + "\n"); };
  const job = { child, send, stopped: false, asks: new Map(), subs: new Map(), idle: false };   // subs = agents by task id
  running.set(turn.id, job);
  save(m); tell(m, { type: "turn", node: node.id, turn });

  let problem = "", session = null, result = null, over = false;
  const add = text => { turn.reply += text; tell(m, { type: "delta", node: node.id, turn: turn.id, text }); };
  const ended = (st, b, at) => { Sessions.outcome(st, b); keepPictures(m, st); if (st.shows) { keepArtifact(m, st, st.shows, at.turn.place.folder); delete st.shows; } };
  const begun = (b, at) => { const st = Sessions.step(b, at.turn.place.folder); if (b.name === "Artifact") st.shows = b.input?.file_path; at.turn.tools.push(st); tellTool(st, at); return st; };
  const main = { node, turn }, tellTool = (tool, at = main) => tell(m, { type: "tool", node: at.node.id, turn: at.turn.id, tool });
  // Claude can change where it works in the middle of a prompt, by entering a worktree or switching branches.
  const follow = (at, folder = at.turn.place.folder) => {
    const now = placeOf(m, fs.existsSync(folder) ? folder : at.turn.began); if (samePlace(now, at.turn.place)) return;
    if (now.tree && now.tree !== at.turn.place.tree) Trees.hide(now.folder).catch(e => console.error("Could not hide worktrees from git: " + e.message));
    at.turn.place = now; save(m, true); tell(m, { type: "place", node: at.node.id, turn: at.turn.id, place: now });
  };
  const movedTo = (st, e) => { const key = st && !st.error && { EnterWorktree: "worktreePath", ExitWorktree: "restoredCwd" }[st.name]; return (key && e.tool_use_result?.[key]) || undefined; };
  job.showAsks = ({ node, turn }) => { turn.asks = [...job.asks.values()].filter(a => a.at.turn === turn).map(a => a.shown); tell(m, { type: "asks", node: node.id, turn: turn.id, asks: turn.asks }); };

  const already = turn.spent, calls = new Map(); let calling = null, model = null;   // trying again adds to what was used before
  const count = (at, all, id, u, before) => {
    Sessions.call(all, id, u); const c = all.get(id), t = at.turn; if (!c) return;
    t.tokens = c.fresh + c.read + c.write + c.out; t.spent = { ...Sessions.spent(all, before), ...(t.spent?.cost != null ? { cost: t.spent.cost } : {}) };
    tell(m, { type: "spent", node: at.node.id, turn: t.id, tokens: t.tokens, window: t.window, spent: t.spent });
  };

  /* agents that Claude starts: each is shown as a chat of its own */
  const working = () => [...job.subs.values()].filter(s => s.turn.status === "running");
  // The chat is over when Claude has answered and no agent is still at work. After an agent ends Claude gets another go,
  // so wait a little for that before closing.
  let closing = 0;
  const settle = wait => { clearTimeout(closing); if (job.idle && (!working().length || job.stopped)) closing = setTimeout(() => { if (job.idle) child.stdin.end(); }, wait); };
  const newTurn = (s, prompt, more) => {
    s.calls = new Map();
    s.turn = { id: randomUUID(), prompt, quote: null, reply: "", model: turn.model, mode: turn.mode, agent: s.node.sub.type === "general-purpose" ? "" : s.node.sub.type,
      effort: turn.effort, toolset: turn.toolset, at: Date.now(), status: "running", error: null, session: null, tools: [], asks: [], rewrite: true, knows: s.turn?.knows, by: more ? undefined : "claude", ...more };
    const from = s.node.turns.at(-1) || m.nodes.flatMap(n => n.turns).find(t => t.id === s.node.from) || turn;
    s.turn.place = s.turn.before = { ...from.place }; s.turn.began = from.place.folder;
    s.turn.color = s.node.turns.at(-1)?.color || null; s.turn.box = (s.node.turns.at(-1) || m.nodes.flatMap(n => n.turns).find(t => t.id === s.node.from))?.box || null; s.node.turns.push(s.turn); running.set(s.turn.id, job); save(m);
  };
  const subStarted = e => {
    let s = job.subs.get(e.task_id);
    const above = job.subs.get(e.parent_task_id) || main;
    if (!s) {
      // The same agent, woken again later in this chat. If the person took it somewhere else since, it gets a new card.
      const known = m.nodes.find(n => n.sub?.task === e.task_id && n.parent === above.node.id && !n.turns.some(t => t.session) && n.turns.at(-1).status !== "running");
      s = { node: known || { id: "n" + randomUUID(), parent: above.node.id, from: above.turn.id, turns: [], sub: { task: e.task_id, tool: e.tool_use_id, type: e.subagent_type || "", title: e.description || "" } } };
      if (!known) { m.nodes.push(s.node); tell(m, { type: "node", node: s.node }); }
      job.subs.set(e.task_id, s);
      s.turn = s.node.turns.at(-1);
    }
    if (s.turn?.status === "running") return;
    if (s.turn?.sent && !s.turn.reply && !s.turn.tools.length) { s.turn.status = "running"; s.turn.sent = "passed"; s.turn.error = null; running.set(s.turn.id, job); }
    else newTurn(s, e.prompt || e.description || "Carry on");
    tell(m, { type: "turn", node: s.node.id, turn: s.turn });
  };
  const transcript = s => session && Sessions.agents(session, s.node.sub.task)[0]?.lines;
  // An agent can be given a worktree of its own from the start, which only its transcript tells.
  const locate = s => {
    const folder = JSON.parse(transcript(s)?.findLast(l => JSON.parse(l).cwd) || "{}").cwd;
    const at = folder && Trees.where(folder); if (at?.repo && at.repo === Trees.where(folderOf(m)).repo && at.root !== Trees.where(s.turn.place.folder).root) follow(s, folder);
    s.located = true;
  };
  const copy = s => {
    const lines = transcript(s); if (!lines?.length || s.turn.session) return;
    s.turn.file = `sub-${s.turn.id}.jsonl`; fs.writeFileSync(path.join(IMPORTS, s.turn.file), lines.join("\n") + "\n");
  };
  const subEnded = (s, status, summary) => {
    if (s.turn.status !== "running") return;
    const t = s.turn;
    t.status = status === "completed" ? "done" : status === "failed" ? "failed" : "stopped";
    if (t.status === "failed") t.error = summary || "The agent stopped because of an error.";
    if (t.sent === "waiting") { t.sent = "failed"; t.status = "stopped"; t.knows = null; t.told = undefined; }
    else if (!t.reply && t.status === "done") t.reply = summary || "";
    for (const [id, a] of job.asks) if (a.at.turn === t) job.asks.delete(id);
    t.asks = []; t.unseen = t.status !== "stopped"; running.delete(t.id);
    try { locate(s); } catch {}
    if (!fs.existsSync(s.turn.place.folder)) s.turn.place = placeOf(m, fs.existsSync(s.turn.began) ? s.turn.began : folderOf(m));   // its own worktree was cleaned up
    follow(s);
    try { copy(s); } catch {}
    if (s.calls?.size) try { Sessions.recount(s.calls, transcript(s) || []); t.spent = Sessions.spent(s.calls); } catch {}
    keepShown(m, s.node, t); save(m); tell(m, { type: "turn", node: s.node.id, turn: t });
    settle(8000);
  };
  // Claude Code has no direct line to an agent at work, so the chat that started it is asked to pass the message on.
  job.message = (node, prompt, files) => {
    const [task, s] = [...job.subs].find(([, s]) => s.node === node), was = s.turn;
    was.status = "done"; running.delete(was.id); tell(m, { type: "turn", node: node.id, turn: was });
    const { note, ...fresh } = newsFor(m, was, was.knows, list => Files.given(SHELF, list, true).notes); fresh.knows.files = was.knows?.files || [];   // it only gets the paths
    newTurn(s, prompt, { sent: "waiting", model: was.model, files, ...fresh }); tell(m, { type: "turn", node: node.id, turn: s.turn });
    // An agent that Claude is waiting for has to move to the background first, or Claude cannot read this until it ends.
    if (node.sub.tool) send({ type: "control_request", request_id: "back" + s.turn.id, request: { subtype: "background_tasks", tool_use_id: node.sub.tool } });
    job.idle = false; clearTimeout(closing);
    send({ type: "user", message: { role: "user", content: `I have a message for the agent "${node.sub.title}" (agent id ${task}). Pass it on word for word with SendMessage, then carry on as before.\n\n<message>\n${prompt}${files.length ? "\n\nAttached files:\n" + files.map(f => "- " + Files.find(m.id, f.id)?.file).join("\n") : ""}${note ? "\n\n" + note : ""}\n</message>` } });
  };
  job.stopAgent = node => { for (const [task, s] of job.subs) if (s.node === node) send({ type: "control_request", request_id: "end" + s.turn.id, request: { subtype: "stop_task", task_id: task } }); };
  const fromAgent = e => {
    const s = job.subs.get(e.agent_id) || [...job.subs.values()].find(s => s.node.sub.tool === e.parent_tool_use_id);
    const content = e.message?.content; if (!s || !Array.isArray(content)) return;
    const t = s.turn;
    if (e.type === "assistant") {
      if (e.message.usage && s.calls) count(s, s.calls, e.message.id, e.message.usage);
      t.model = Sessions.alias(e.message.model) || t.model;
    }
    for (const b of content) {
      if (e.type === "assistant" && b.type === "text" && b.text.trim()) {
        const text = (t.reply ? "\n\n" : "") + b.text.trim(); t.reply += text; tell(m, { type: "delta", node: s.node.id, turn: t.id, text }); keepShown(m, s.node, t);
      }
      if (b.type === "tool_use") begun(b, s);
      const st = b.type === "tool_result" && s.node.turns.flatMap(t => t.tools).find(x => x.id === b.tool_use_id);
      if (st) { ended(st, b, s); tellTool(st, { node: s.node, turn: s.node.turns.find(t => t.tools.includes(st)) }); }
      if (b.type === "tool_result") { if (!s.located) try { locate(s); } catch {} follow(s, movedTo(st, e)); }
    }
  };

  const onEvent = e => {
    if (e.type === "rate_limit_event") {
      const w = e.rate_limit_info?.unifiedWindows;
      if (w) { usage = { hours: w.five_hour?.utilization, week: w.seven_day?.utilization }; tell(m, { type: "usage", usage }); }
    }
    if (e.type === "control_request" && e.request?.subtype === "can_use_tool") {
      const q = e.request, st = Sessions.step({ name: q.tool_name, input: q.input }, (job.subs.get(q.agent_id) || main).turn.place.folder);
      // Offers such as "always allow this command", exactly as Claude Code words them.
      const offers = (q.permission_suggestions || []).filter(o => o.type === "addRules" || (o.type === "setMode" && o.mode === "acceptEdits"));
      const shown = { ...st, id: e.request_id, about: q.description || st.about, why: q.decision_reason || "",
        offers: offers.map(o => o.type === "setMode" ? { mode: o.mode } : { rules: o.rules.map(x => x.ruleContent ? `${x.toolName}(${x.ruleContent})` : x.toolName), where: o.destination }) };
      if (q.tool_name === "AskUserQuestion") shown.questions = q.input.questions;
      if (q.tool_name === "ExitPlanMode") shown.plan = q.input.plan || "";
      const at = job.subs.get(q.agent_id) || main;
      job.asks.set(e.request_id, { shown, offers, input: q.input, at: { node: at.node, turn: at.turn } }); return job.showAsks(at);
    }
    if (e.type === "control_request") return send({ type: "control_response", response: { subtype: "error", request_id: e.request_id, error: "Not supported here" } });
    if (e.type === "control_cancel_request") { const a = job.asks.get(e.request_id); job.asks.delete(e.request_id); return a && job.showAsks(a.at); }
    if (e.type === "system" && e.subtype === "task_started" && e.task_type === "local_agent" && !e.ambient && !e.skip_transcript) return subStarted(e);
    if (e.type === "system" && e.subtype === "task_notification" && job.subs.has(e.task_id)) return subEnded(job.subs.get(e.task_id), e.status, e.summary);
    if (e.parent_tool_use_id) return fromAgent(e);
    if (e.type === "assistant" || e.type === "stream_event") { job.idle = false; clearTimeout(closing); }
    if (e.type === "system" && e.subtype === "init") {
      session = e.session_id;
      if (!own.has(session)) { own.add(session); fs.appendFile(OWN, session + "\n", () => {}); }
    }
    if (e.type === "system" && e.subtype === "compact_boundary") { turn.compacted = true; turn.knows = null; }   // the summary may have lost the shared context
    if (e.type === "stream_event") {
      const ev = e.event;
      if (ev.type === "message_start" && ev.message?.usage) { model = ev.message.model; count(main, calls, calling = ev.message.id, ev.message.usage, already); }
      if (ev.type === "message_delta" && ev.usage && calling) count(main, calls, calling, ev.usage, already);
      if (ev.type === "content_block_start" && ev.content_block.type === "text" && turn.reply) add("\n\n");
      if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") add(ev.delta.text);
    }
    if (e.type === "assistant") {
      const u = e.message.usage;
      if (u) count(main, calls, e.message.id, u, already);
      for (const b of e.message.content) if (b.type === "tool_use") { const st = begun(b, main); if (b.name === "SendMessage") st.to = b.input?.to; } else if (b.type === "text") keepShown(m, node, turn);
    }
    if (e.type === "user" && Array.isArray(e.message?.content)) for (const b of e.message.content) {
      const st = b.type === "tool_result" && turn.tools.find(t => t.id === b.tool_use_id);
      if (!st) continue;
      ended(st, b, main); tellTool(st);
      follow(main, movedTo(st, e));
      const s = st.to && !st.error && job.subs.get(st.to);
      if (s && s.turn.sent === "waiting") { s.turn.sent = "passed"; tell(m, { type: "turn", node: s.node.id, turn: s.turn }); }
    }
    if (e.type === "result") {
      // The total Claude Code gives includes the chat it resumed, so only what is new since its last result is added.
      const since = Object.values(e.model_usage_since_last_result || {}), size = (e.modelUsage?.[model] || Object.values(e.modelUsage || {})[0])?.contextWindow;
      if (size) turn.window = size;
      if (turn.spent && since.length) turn.spent.cost = (turn.spent.cost || 0) + since.reduce((s, x) => s + (x.costUSD || 0), 0);
      if (turn.spent) tell(m, { type: "spent", node: node.id, turn: turn.id, tokens: turn.tokens, window: turn.window, spent: turn.spent });
      result = e; job.idle = true; settle(0); }
  };
  readLines(child.stdout, l => { let e; try { e = JSON.parse(l); } catch { problem += l + "\n"; return; } onEvent(e); });
  child.stderr.setEncoding("utf8"); child.stderr.on("data", d => problem = (problem + d).slice(-4000));
  child.stdin.on("error", () => {});
  send({ type: "control_request", request_id: "start", request: { subtype: "initialize" } });
  const more = [...shared, ...(note ? [{ type: "text", text: note }] : []), ...mine.out, ...(moved ? [{ type: "text", text: moved }] : [])];
  send({ type: "user", message: { role: "user", content: more.length ? [...more, { type: "text", text: prompt }] : prompt } });

  const finish = failure => {
    if (over) return; over = true; clearTimeout(closing);
    for (const s of job.subs.values()) { if (s.turn.status === "running") subEnded(s, "stopped"); else if (s.turn === s.node.turns.at(-1)) try { copy(s); } catch {} }
    clearTimeout(closing);
    running.delete(turn.id); turn.asks = []; follow(main);
    if (cutFile) fs.rmSync(cutFile, { force: true });
    const why = failure || problem.trim() || result?.errors?.join("\n") || (result?.is_error ? result.result : "") || "";
    if (!job.stopped && base && !turn.reply && /No conversation found/i.test(why)) {
      for (const n of m.nodes) for (const t of n.turns) if (t.session === base.session) t.session = null;
      return run(m, node, turn);                     // session file is gone: go again from the saved text
    }
    if (!job.stopped && cutFile && !turn.reply && !result) { base.cut = null; return run(m, node, turn); }
    if (result && !result.is_error) {
      turn.status = "done"; turn.session = session;
      if (!turn.reply) turn.reply = result.result || (turn.compacted ? "The chat so far was summarised to free up context." : "");
    } else if (job.stopped) { turn.status = "stopped"; turn.session = result ? session : null; }   // a clean stop keeps its context
    else { turn.status = "failed"; turn.error = why || "Claude Code stopped without an answer."; }
    turn.spent ??= null; turn.unseen = turn.status !== "stopped"; keepShown(m, node, turn);
    save(m); tell(m, { type: "turn", node: node.id, turn });
  };
  child.on("error", e => finish(e.code === "ENOENT"
    ? `Could not find "${CLAUDE}". Install Claude Code and run "claude" once to sign in, or set CLAUDE_BIN to its full path.` : e.message));
  child.on("close", () => finish());
}

// Asks Claude to stop, as Esc does in the terminal, and only kills it if that does not work.
function stop(turnId) {
  const job = running.get(turnId); if (!job) return;
  if (job.cancel) { job.stopped = true; return job.cancel(); }
  const agent = [...job.subs.values()].find(s => s.turn.id === turnId);
  if (agent) return job.stopAgent(agent.node);
  if (job.stopped) return job.child.kill();
  job.stopped = true; for (const s of job.subs.values()) if (s.turn.status === "running") job.stopAgent(s.node);
  if (job.idle) job.child.stdin.end();               // it has answered and was only waiting for its agents
  else job.send({ type: "control_request", request_id: "stop", request: { subtype: "interrupt" } });
  setTimeout(() => job.child.kill(), 5000).unref();
}

/* ---------- what is available in a folder ---------- */

// Starts Claude Code without a prompt (which uses no tokens) and asks for its agents, commands, models and MCP servers.
const catalogs = new Map();
function catalog(folder, fresh) {
  const known = catalogs.get(folder);
  if (known && !fresh && Date.now() - known.at < 300000) return known.wait;
  const wait = new Promise((resolve, reject) => {
    const child = spawn(CLAUDE, [...PROTOCOL, ...extra], { cwd: folder, env: childEnv(), windowsHide: true });
    const send = o => { if (child.stdin.writable) child.stdin.write(JSON.stringify(o) + "\n"); };
    let info = null, servers = [], asked = 0, problem = "";
    const done = () => { child.kill(); info ? resolve({ ...info, servers }) : reject(new Refused(502, problem.trim() || "Claude Code did not answer.")); };
    const limit = setTimeout(done, 20000);
    child.stdin.on("error", () => {});
    child.stderr.on("data", d => problem = (problem + d).slice(-2000));
    readLines(child.stdout, l => {
      let e; try { e = JSON.parse(l); } catch { return; }
      if (e.type !== "control_response") return;
      const r = e.response.response || {};
      if (e.response.request_id === "start") {
        const pick = (list, ...keys) => (list || []).map(x => Object.fromEntries(keys.map(k => [k, x[k]])));
        info = { folder, models: pick(r.models, "value", "displayName", "description", "supportedEffortLevels"),
          agents: pick(r.agents, "name", "description"), commands: pick(r.commands, "name", "description", "argumentHint") };
      } else servers = (r.mcpServers || []).map(x => ({ name: x.name, status: x.status, tools: x.tools?.length || 0, error: x.error }));
      if (info && asked && !servers.some(x => x.status === "pending")) return done();
      setTimeout(() => send({ type: "control_request", request_id: "mcp" + asked++, request: { subtype: "mcp_status" } }), asked ? 600 : 0);
    });
    child.on("error", e => { problem = e.code === "ENOENT" ? `Could not find "${CLAUDE}".` : e.message; clearTimeout(limit); done(); });
    child.on("close", () => { clearTimeout(limit); done(); });
    send({ type: "control_request", request_id: "start", request: { subtype: "initialize" } });
  });
  catalogs.set(folder, { at: Date.now(), wait });
  wait.catch(() => catalogs.delete(folder));
  return wait;
}

/* ---------- requests ---------- */

class Refused extends Error { constructor(code, text, more) { super(text); this.code = code; this.more = more; } }   // more = what the page needs to offer a way out
const need = (value, text, code = 400) => { if (!value) throw new Refused(code, text); return value; };
const goodName = s => typeof s === "string" && /^[\w][\w.:@\/ \[\]-]{0,120}$/.test(s);   // cannot be mistaken for a flag
const goodId = s => typeof s === "string" && /^[\w-]{1,60}$/.test(s);
const text = (s, max) => typeof s === "string" ? s.trim().slice(0, max) : "";

// A folder this map may work in: its own, or another copy of the same project.
function goodFolder(m, folder) {
  const home = folderOf(m); if (folder === home) return folder;
  const at = typeof folder === "string" && path.isAbsolute(folder) && fs.existsSync(folder) && Trees.where(folder);
  need(at?.repo && at.repo === Trees.where(home).repo, "That folder is not part of this project."); return folder;
}

const goodContext = s => { need(s.length <= 50000, "Context can be up to 50,000 characters.", 413); return s.trim(); };
function goodShared(ids) {
  need(Array.isArray(ids), "Expected files."); ids = [...new Set(ids)]; need(ids.length <= 20, "Context can have up to 20 files.");
  return ids.map(id => ({ ...Files.info(need(goodId(id) && Files.find(SHELF, id), "A file is missing. Add it again.")), shared: true }));
}

function tellBoxes(m) {
  const turns = m.nodes.flatMap(n => n.turns).filter(t => t.box);
  m.boxes = (m.boxes || []).filter(b => turns.some(t => t.box === b.id));
  tell(m, { type: "boxes", boxes: m.boxes, inside: Object.fromEntries(turns.map(t => [t.id, t.box])) });
}

const Guide = openGuide({ folderOf,  dir: path.join(DATA, "guide"), maps, claude: CLAUDE, extra, env: childEnv, readLines, tellBoxes, save, hosts: () => hosts(),
  own: id => { if (!own.has(id)) { own.add(id); fs.appendFile(OWN, id + "\n", () => {}); } },
  tellAll: data => { for (const list of listeners.values()) for (const res of list) write(res, data); },
  tellPage: (page, data) => { const res = [...listeners.values()].flatMap(list => [...list]).filter(res => res.page === page); res.forEach(r => write(r, data)); return res.length > 0; } });
const guideActions = {
  ask(b) {
    const prompt = need(text(b.prompt, 20000), "Write a question first."); need(goodId(b.page), "Bad page id."); need(goodName(b.model), "Unknown model.");
    need(!Guide.busy(), "The guide is still working on your last question.", 409); Guide.ask({ prompt, page: b.page, model: b.model, at: { map: b.map, chat: b.chat } });
  },
  stop() { Guide.stop(); },
  clear() { Guide.clear(); },
  undo(b) { need(!Guide.busy(), "Wait for the guide to finish first.", 409); need(Guide.undo(b.turn), "There is nothing to undo.", 404); },
  go(b) { need(goodId(b.page) && goodId(b.id), "Bad id."); try { Guide.go(b.page, { id: b.id }); } catch { throw new Refused(404, "That chat is gone."); } },
};

const actions = {
  "POST maps"() {
    const m = { id: randomUUID(), title: "New chat", updated: Date.now(), folder: FOLDER, nodes: [] };
    maps.set(m.id, m); save(m); return m;
  },
  // Copies a saved Claude Code chat into a new map, as one card.
  "POST import"(b) {
    need(goodId(b.session), "Bad chat id.");
    const chat = need(Sessions.read(b.session), "That chat no longer exists.", 404);
    need(chat.turns.length, "There is nothing to show in that chat.");
    const m = { id: randomUUID(), title: text(b.title, 60) || chat.turns[0].prompt.replace(/\s+/g, " ").slice(0, 60), updated: Date.now(), folder: chat.folder,
      nodes: [{ id: "n" + randomUUID(), parent: null, from: null, turns: chat.turns.map(t => ({ id: randomUUID(), ...t })) }] };
    fs.writeFileSync(importOf(m), chat.lines.join("\n") + "\n");
    // Agents it started become cards of their own, under the turn or the agent that started them.
    let left = chat.agents.filter(a => a.turns.length && a.tool);
    for (let more = true; more;) {
      more = false;
      for (const a of left) for (const n of [...m.nodes]) {
        const t = n.turns.find(t => t.tools.some(x => x.id === a.tool)); if (!t) continue;
        const node = { id: "n" + randomUUID(), parent: n.id, from: t.id, sub: { task: a.task, tool: a.tool, type: a.type, title: a.title },
          turns: a.turns.map(({ cut, ...x }) => ({ id: randomUUID(), ...x, rewrite: true, by: "claude", agent: a.type === "general-purpose" ? "" : a.type })) };
        const end = node.turns.at(-1); end.file = `sub-${end.id}.jsonl`;
        fs.writeFileSync(path.join(IMPORTS, end.file), a.lines.join("\n") + "\n");
        m.nodes.push(node); left = left.filter(x => x !== a); more = true; break;
      }
    }
    for (const n of m.nodes) for (const t of n.turns) { for (const st of t.tools) keepPictures(m, st); keepShown(m, n, t); }
    maps.set(m.id, m); save(m); return { id: m.id };
  },
  // Adds a turn to `node`. If that node does not exist yet it is created under `parent`, after turn `from`.
  "POST prompt"(m, b) {
    const ids = [...new Set(Array.isArray(b.files) ? b.files : [])]; need(ids.length <= 20, "You can attach up to 20 files at once.");
    const files = ids.map(id => Files.info(need(goodId(id) && Files.find(m.id, id), "An attached file is missing. Add it again.")));
    const what = files.every(f => f.view || f.type.startsWith("image/")) ? "image" : "file";
    const prompt = need(text(b.prompt, 200000) || (files.length && `See the attached ${what}${files.length > 1 ? "s" : ""}.`), "Write a prompt first.");
    need(goodId(b.node), "Bad node id.");
    need(goodName(b.model), "Unknown model."); need(!b.agent || goodName(b.agent), "Unknown agent.");
    need(MODES.includes(b.mode || "default"), "That permission mode is not available."); need(EFFORTS.includes(b.effort || ""), "Unknown effort.");
    need(Object.hasOwn(TOOLS, b.toolset || "full"), "Unknown tool set.");
    let node = m.nodes.find(n => n.id === b.node);
    const isNew = !node;
    if (isNew) {
      if (b.parent) {
        const up = need(m.nodes.find(n => n.id === b.parent), "That chat no longer exists.", 404);
        const t = need(up.turns.find(t => t.id === b.from), "That reply no longer exists.", 404);
        need(t.status !== "running", "Wait for that reply to finish first.", 409);
      }
      node = { id: b.node, parent: b.parent || null, from: b.parent ? b.from : null, turns: [] };
    }
    const now = node.turns.at(-1);
    if (node.sub && now?.status === "running" && running.get(now.id)?.subs.size && [...running.get(now.id).subs.values()].some(s => s.node === node)) {
      need(now.sent !== "waiting", "Your last message is still on its way.", 409);
      running.get(now.id).message(node, prompt, files); return { ok: true };
    }
    need(now?.status !== "running", "Claude is still replying in this chat.", 409);
    // It starts where the turn before it ended, unless another place was chosen.
    const prev = now || m.nodes.flatMap(n => n.turns).find(t => t.id === node.from), before = prev?.place || homeOf(m);
    const began = b.folder ? goodFolder(m, b.folder) : before.folder, place = placeOf(m, began);
    if (!fs.existsSync(began)) throw new Refused(409, `${began} no longer exists. Choose where to carry on.`, { gone: true });
    // `branch` is what the page showed the person. Someone may have switched that folder to another one since.
    if (typeof b.branch === "string" && b.branch !== (place.branch || "")) throw new Refused(409, `This folder is now on ${place.branch || "no branch"}, not ${b.branch || "no branch"}.`, { was: b.branch, now: place });
    let others;
    if (isNew && b.with) {
      need(b.parent, "Choose a chat to carry on from."); need(!prompt.startsWith("/"), "Start the combined chat with a normal message. Commands work after that.");
      others = combined(m, b.from, b.with).list.map(w => ({ ...w, brief: !!b.brief })); need(others.length, "The chat you carry on from already knows all of this.");
    }
    const turn = { id: randomUUID(), began, before: { folder: before.folder, branch: before.branch, tree: before.tree }, place, prompt, quote: text(b.quote, 20000) || null, reply: "", model: b.model,
      mode: b.mode || "default", agent: b.agent || "", effort: b.effort || "", toolset: b.toolset || "full", at: Date.now(), files, with: others };
    if (now) see(m, [now]);                            // replying to it means it was read
    turn.color = now?.color || null; turn.box = (now || m.nodes.flatMap(n => n.turns).find(t => t.id === node.from))?.box || null; node.turns.push(turn);
    if (isNew) { m.nodes.push(node); }
    if (m.nodes.length === 1 && node.turns.length === 1) {
      m.title = prompt.replace(/\s+/g, " ").slice(0, 60); tell(m, { type: "title", title: m.title });
    }
    if (isNew) tell(m, { type: "node", node });
    begin(m, node, turn).catch(console.error);
    return { ok: true };
  },
  // Runs the last prompt of a chat again, for example after an error.
  "POST retry"(m, b) {
    const node = need(m.nodes.find(n => n.id === b.node), "That chat no longer exists.", 404), turn = node.turns.at(-1);
    need(turn.status !== "running", "Claude is still replying in this chat.", 409);
    need(!m.nodes.some(n => n.from === turn.id && !n.sub), "Other chats already branch from this reply.", 409);
    need(!turn.began || fs.existsSync(turn.began), `${turn.began} no longer exists. Send the prompt again from another place.`, 409);
    begin(m, node, turn).catch(console.error); return { ok: true };
  },
  // The person's answer to something Claude is waiting on. Offers are looked up here, never taken from the page.
  "POST answer"(m, b) {
    const node = need(m.nodes.find(n => n.id === b.node), "That chat no longer exists.", 404), turn = node.turns.at(-1);
    const job = running.get(turn.id), ask = job?.asks.get(b.ask);
    need(ask?.at.node === node, "Claude is no longer waiting for that.", 409);
    let out;
    if (b.allow) {
      out = { behavior: "allow", updatedInput: ask.input };
      if (ask.shown.questions) {
        const answers = {};
        for (const q of ask.shown.questions) answers[q.question] = need(text(b.answers?.[q.question], 5000), "Answer every question first.");
        out.updatedInput = { ...ask.input, answers };
      }
      const offer = Number.isInteger(b.offer) ? ask.offers[b.offer] : null;
      if (offer) out.updatedPermissions = [offer];
      if (ask.shown.plan != null) out.updatedPermissions = [{ type: "setMode", mode: b.edits ? "acceptEdits" : "default", destination: "session" }];
      const mode = out.updatedPermissions?.find(p => p.type === "setMode")?.mode;
      if (mode) { turn.mode = mode; tell(m, { type: "mode", node: node.id, turn: turn.id, mode }); }
    } else out = { behavior: "deny", message: text(b.message, 5000) || "The person said no to this." };
    job.send({ type: "control_response", response: { subtype: "success", request_id: b.ask, response: out } });
    job.asks.delete(b.ask); job.showAsks(ask.at); return { ok: true };
  },
  // Chooses where a chat works. Only before it has started.
  "POST folder"(m, b) {
    need(!m.nodes.length, "The folder can only be changed before the first prompt.", 409);
    let dir = need(text(b.folder, 2000), "Write a folder path.");
    if (/^~(?=$|[\\/])/.test(dir)) dir = path.join(require("node:os").homedir(), dir.slice(1));
    need(path.isAbsolute(dir) && fs.existsSync(dir) && fs.statSync(dir).isDirectory(), "That folder does not exist.");
    m.folder = path.resolve(dir); save(m); return { folder: m.folder, home: homeOf(m) };
  },
  // Makes a git worktree for a prompt to work in: a new branch from where the chat is now, or an existing one.
  async "POST worktree"(m, b) {
    const branch = need(text(b.branch, 200), "Write a name for the branch."), from = goodFolder(m, b.from);
    need(!branch.startsWith("-"), "Git does not allow that as a branch name.");
    try { return placeOf(m, await Trees.add({ from, branch, existing: !!b.existing, copy: !!b.copy })); }
    catch (e) { throw new Refused(409, "Could not make the worktree: " + e.message); }
  },
  // Colors turns, and so the cards they are on. No color puts them back to normal.
  "POST color"(m, b) {
    need(!b.color || goodColor(b.color), "Unknown color."); need(Array.isArray(b.turns), "Nothing was selected.");
    const turns = m.nodes.flatMap(n => n.turns).filter(t => b.turns.includes(t.id)), color = b.color || null;
    for (const t of turns) t.color = color;
    save(m); tell(m, { type: "color", turns: turns.map(t => t.id), color }); return { ok: true };
  },
  // Makes a box around turns (`add`), or changes one: puts turns in or takes them `out`, sets its looks, or removes it
  // (`gone`), which leaves the chats alone. A turn is in one box at most, and a box without turns goes away.
  "POST box"(m, b) {
    need(goodId(b.box), "Bad box id."); for (const k of ["color", "ink"]) need(!b[k] || goodColor(b[k]), "Unknown color.");
    const turns = m.nodes.flatMap(n => n.turns), pick = list => turns.filter(t => Array.isArray(list) && list.includes(t.id)), add = pick(b.add);
    const context = typeof b.context === "string" ? goodContext(b.context) : null, files = b.files && goodShared(b.files);
    let box = (m.boxes ||= []).find(x => x.id === b.box);
    if (!box) { need(add.length, "That box no longer exists.", 404); m.boxes.push(box = { id: b.box, title: "", color: null, ink: null, small: false }); }
    if (typeof b.title === "string") box.title = text(b.title, 200);
    for (const k of ["color", "ink"]) if (k in b) box[k] = b[k] || null;
    if (typeof b.small === "boolean") box.small = b.small;
    if (context != null) box.context = context || undefined;
    if (files) box.files = files.length ? files : undefined;
    for (const t of add) t.box = box.id;
    for (const t of b.gone ? turns : pick(b.out)) if (t.box === box.id) t.box = null;
    tellBoxes(m); save(m); return { ok: true };
  },
  // The person has looked at these turns, so they no longer count as newly completed.
  "POST seen"(m, b) {
    need(Array.isArray(b.turns), "Nothing was selected."); see(m, m.nodes.flatMap(n => n.turns).filter(t => b.turns.includes(t.id))); return { ok: true };
  },
  // Highlights part of a prompt or reply, recolors a highlight (`id`), or takes some away (`remove`).
  "POST highlight"(m, b) {
    const turn = need(m.nodes.flatMap(n => n.turns).find(t => t.id === b.turn), "That reply no longer exists.", 404);
    let marks = turn.marks || [];
    if (Array.isArray(b.remove)) marks = marks.filter(h => !b.remove.includes(h.id));
    else {
      need(goodColor(b.color), "Unknown color.");
      if (b.id) need(marks.find(h => h.id === b.id), "That highlight no longer exists.", 404).color = b.color;
      else {
        need(["prompt", "reply"].includes(b.part), "Unknown part."); need(Number.isInteger(b.at) && b.at >= 0, "Bad position.");
        const h = { id: randomUUID(), part: b.part, text: need(text(b.text, 200000), "Nothing was selected."), at: b.at, color: b.color };
        const end = x => x.at + x.text.replace(/\s+/g, "").length;
        marks = [...marks.filter(x => x.part !== h.part || x.at < h.at || end(x) > end(h)), h];   // replaces the ones it covers
      }
    }
    turn.marks = marks; save(m); tell(m, { type: "marks", turn: turn.id, marks }); return { ok: true };
  },
  "POST stop"(m, b) { stop(m.nodes.find(n => n.id === b.node)?.turns.at(-1)?.id); return { ok: true }; },
  // Removes a chat and everything that branches from it. Removing the first chat removes the map.
  "POST delete"(m, b) {
    const gone = new Set([need(m.nodes.find(n => n.id === b.node), "That chat no longer exists.", 404).id]);
    for (let size = 0; size !== gone.size;) { size = gone.size; for (const n of m.nodes) if (gone.has(n.parent)) gone.add(n.id); }
    for (const n of m.nodes) if (gone.has(n.id)) stop(n.turns.at(-1).id);
    for (const n of m.nodes) if (gone.has(n.id)) for (const t of n.turns) {
      if (t.file) fs.rmSync(path.join(IMPORTS, t.file), { force: true });
      for (const f of Files.filesOf(t)) Files.remove(m.id, f.id);
    }
    m.nodes = m.nodes.filter(n => !gone.has(n.id));
    if (m.nodes.length) { tellBoxes(m); save(m); } else { maps.delete(m.id); fs.rmSync(fileOf(m), { force: true }); fs.rmSync(importOf(m), { force: true }); Files.removeAll(m.id); }
    tell(m, { type: "gone", ids: [...gone] }); return { ok: true };
  },
};

async function body(req) {
  need(/^application\/json/.test(req.headers["content-type"] || ""), "Expected JSON.", 415);
  const parts = []; let size = 0;
  for await (const c of req) { size += c.length; need(size < 2e6, "Too long.", 413); parts.push(c); }
  try { return JSON.parse(Buffer.concat(parts).toString() || "{}"); } catch { throw new Refused(400, "Bad JSON."); }
}

const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2" };
// Pages Claude made run in frame.html. The browser treats it as another site, so they cannot reach this app or its data.
const CDN = "https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com";
const FRAME = `sandbox allow-scripts allow-forms allow-modals; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: ${CDN}; style-src 'unsafe-inline' ${CDN} https://fonts.googleapis.com; font-src data: ${CDN} https://fonts.gstatic.com; img-src data: blob:; media-src data: blob:; worker-src blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`;
const hosts = () => { const p = server.address().port; return [`localhost:${p}`, `127.0.0.1:${p}`]; };

const server = http.createServer(async (req, res) => {
  const json = (code, data) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(data)); };
  try {
    // Only pages served from here may talk to this server, so other websites cannot use your plan.
    need(hosts().includes(req.headers.host), "Not allowed.", 403);
    if (req.headers.origin) need(hosts().some(h => req.headers.origin === "http://" + h), "Not allowed.", 403);

    const url = new URL(req.url, "http://localhost"), [, api, kind, id, action, part] = url.pathname.split("/");
    // The guide's tools. Its Claude Code finds the secret address in a file only this user can read.
    if (api === "mcp") { need(req.method === "POST" && !req.headers.origin, "Not found.", 405); const r = await Guide.mcp(kind, await body(req)); res.writeHead(r.status, { "content-type": "application/json" }); return res.end(r.body ? JSON.stringify(r.body) : ""); }
    if (api !== "api") {
      const file = path.join(PUBLIC, path.normalize(decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname)));
      need(file.startsWith(PUBLIC + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile(), "Not found.", 404);
      res.writeHead(200, {
        "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-cache", "x-content-type-options": "nosniff",
        "content-security-policy": file === path.join(PUBLIC, "frame.html") ? FRAME : "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      return fs.createReadStream(file).pipe(res);
    }
    if (kind === "sessions" && req.method === "GET") return json(200, { sessions: Sessions.list(own) });
    if (kind === "context" && req.method === "POST") {
      const b = await body(req); need(typeof b.text === "string", "Expected text.");
      everyChat = { text: goodContext(b.text), files: b.files ? goodShared(b.files) : everyChat.files };
      for (const [file, s] of [[CONTEXT, everyChat.text], [CONTEXT_FILES, everyChat.files.map(f => JSON.stringify(f)).join("\n")]]) { fs.writeFileSync(file + ".tmp", s); fs.renameSync(file + ".tmp", file); }
      for (const list of listeners.values()) for (const res of list) write(res, { type: "context", ...everyChat });
      return json(200, { ok: true });
    }
    if (kind === "guide") { const act = need(req.method === "POST" && Object.hasOwn(guideActions, id || "") && guideActions[id], "Not found.", 404); act(await body(req)); return json(200, { ok: true }); }
    if (kind === "import" && req.method === "POST") return json(200, actions["POST import"](await body(req)));
    need(kind === "maps", "Not found.", 404);
    if (!id) {
      if (req.method === "POST") { await body(req); return json(200, actions["POST maps"]()); }
      return json(200, { folder: FOLDER, modes: MODES, usage,
        maps: [...maps.values()].sort((a, b) => b.updated - a.updated).map(({ id, title }) => ({ id, title })) });
    }
    const m = id === SHELF && action === "files" ? null : need(maps.get(id), "That map no longer exists.", 404);
    if (req.method === "GET" && action === "events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      if (!listeners.has(id)) listeners.set(id, new Set());
      res.page = url.searchParams.get("page");
      listeners.get(id).add(res); write(res, { type: "map", map: m, home: homeOf(m), usage, guide: Guide.state(), context: everyChat.text, contextFiles: everyChat.files, chats: statusList() });
      recall(m).catch(e => console.error("Could not look up usage: " + e.message));
      const beat = setInterval(() => res.write(": hi\n\n"), 25000);
      return req.on("close", () => { clearInterval(beat); listeners.get(id).delete(res); });
    }
    if (action === "files" && req.method === "POST") {
      need(req.headers["content-type"] === "application/octet-stream", "Expected a file.", 415);
      if (!part) return json(200, await Files.add(id, url.searchParams.get("name"), req));
      need(goodId(part) && Files.find(id, part), "That file is gone.", 404); return json(200, await Files.addView(id, part, req));
    }
    if (action === "files" && req.method === "GET") {
      const f = need(goodId(part) && Files.find(id, part), "That file is gone.", 404), small = f.view && url.searchParams.has("view"), drawing = !f.type && /\.svg$/i.test(f.name);
      // Only images and PDFs open in the browser, and an SVG without its scripts. Anything else, such as a web page, is downloaded and never run here.
      res.writeHead(200, { "content-type": small ? "image/jpeg" : drawing ? "image/svg+xml" : f.type || "application/octet-stream",
        "cross-origin-resource-policy": "same-origin", ...(drawing ? { "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:" } : {}), "x-content-type-options": "nosniff", "cache-control": "private, max-age=86400",
        "content-disposition": `${f.type || drawing ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16))}` });
      return fs.createReadStream(small ? Files.viewOf(id, part) : f.file).pipe(res);
    }
    if (req.method === "GET" && action === "combine") {
      const { base, list } = combined(m, url.searchParams.get("from"), (url.searchParams.get("with") || "").split(","));
      return json(200, { chats: list.map(w => ({ from: w.from, title: w.title, turns: w.turns.length, tokens: Combine.guess(w.text) })), tokens: base.tokens, window: base.window });
    }
    if (req.method === "GET" && action === "catalog") return json(200, await catalog(folderOf(m), url.searchParams.has("fresh")));
    // The places this map can work in, and how many changes in the chat's current one are not committed.
    if (req.method === "GET" && action === "places") {
      const home = homeOf(m), from = url.searchParams.get("from"), list = await Trees.list(home.folder);
      const at = list.find(p => p.root === Trees.where(from || "").root);
      return json(200, { home, changes: at ? await Trees.changes(at.root) : 0, places: list.length ? list.map(p => placeOf(m, p.folder)) : [home] });
    }
    const act = need(req.method === "POST" && Object.hasOwn(actions, "POST " + action) && !["maps", "import"].includes(action) && actions["POST " + action], "Not found.", 404);
    json(200, await act(m, await body(req)));
  } catch (e) {
    if (!(e instanceof Refused)) console.error(e);
    if (!res.headersSent) json(e.code >= 400 ? e.code : 500, { error: e instanceof Refused || e.code === 413 || e.code === 400 ? e.message : "Something went wrong in the server.", ...e.more });
  }
});
server.on("error", e => { console.error(e.code === "EADDRINUSE" ? `Port ${PORT} is busy. Try --port ${PORT + 1}` : e.message); process.exit(1); });
server.listen(PORT, "127.0.0.1", () => {
  console.log(`Idea flow is at http://localhost:${server.address().port}`);
  console.log(`Folder: ${FOLDER}`);
});
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => {
  for (const j of running.values()) j.child.kill(); Guide.stop();
  for (const m of maps.values()) if (m.nodes.some(n => n.turns.at(-1)?.status === "running")) save(m);
  process.exit(0);
});
