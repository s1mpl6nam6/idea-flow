{
const $ = id => document.getElementById(id);
const stage = $("stage"), world = $("world"), edges = $("edges"), { esc } = Text;

// Card geometry. CELL_H is the open button in the bottom right corner, HANG the room under a card for its status and
// fold button, SHEET the distance between the lines that show a longer chat as a stack.
const CLOSED_W = 420, CLOSED_H = 150, CELL_H = 36, HANG = 43, SHEET = 5, GRID = 24;
const MINI_W = 168, MINI_H = 30;                            // an archived card
const GAP_X = 90, GAP_Y = 150, BEND = 76;
const TOP = 84, FOOT = 96, SIDE = 28;
const room = () => innerWidth - Guide.width();             // the part of the window that the guide's panel leaves free
const openW = () => Math.max(300, Math.min(640, room() - SIDE * 2));
const openH = () => Math.max(320, Math.min(760, innerHeight - TOP - FOOT - HANG));

const NAMES = { default: "Default model", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", fable: "Fable" };
const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;
const newId = () => "n" + [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, "0")).join("");
// In a pane this page is a frame, and the window around it (panes.js) looks after settings and live updates.
const pane = parent !== window && parent.Panes?.of(window) || null;
const store = pane ? pane.store : openStore();
// What happens in one pane must not take the cursor out of another, where the person may be typing.
if (pane) { const give = HTMLElement.prototype.focus; HTMLElement.prototype.focus = function (how) { if (pane.active()) give.call(this, how); }; }

// A node is one chat: { id, parent, from, turns }, plus what is needed to draw it.
let nodes = [], step = 0, picked = null, live = false, mapId = null, folder = "", catalog = null, codex = null, modes = ["default"], usageText = "";   // catalog and codex = what Claude Code and Codex offer in this folder
let view = "read", focus = null;                           // focus = the chat being read from top to bottom
// Normally a card is one chat. The person can split a card or join a line of them. `links` holds only those choices:
// turn id -> false (starts a card of its own) or true (a branch that carries on in the card it came from).
let links = new Map(), raw = [], where = new Map(), grouped = false;   // grouped = this map has such choices
let extra = [], extraFor = null;                           // cards selected along with `picked`
// Archived cards shrink to a small button that also stands for everything under them. Only this page knows about it:
// the first turns of those cards are kept in the browser, and nothing changes for the chats themselves.
let archive = new Set();
const archived = n => archive.has(n.turns?.[0]?.id);
// Named boxes around cards: { id, title, color, ink, small }, drawn like cards. Turns know which box they are in, so a
// card is in the box of its first turn, and a draft in the box of the turn it follows from. The guide also makes boxes
// for single prompts (turnsOnly). Such a box holds a card when every turn of the card is in it. New turns stay out of it.
let boxes = [];
const PAD = 32, HEAD = 64, LID_W = 300, LID_H = 60, TAG = 56;         // room around the cards in a box, its title bar, a minimized box, room for the name of a worktree area
const promptBox = t => t?.box && boxes.find(b => b.id === t.box && b.turnsOnly);
const boxFor = n => {
  const turns = n.turns.length ? n.turns : [n.up?.turns.find(t => t.id === n.from)], first = turns.find(t => t && !promptBox(t));
  if (first) return first.box && boxes.find(b => b.id === first.box) || null;
  return n.turns.length && n.turns.every(t => t.box === n.turns[0].box) ? promptBox(n.turns[0]) : null;
};
// Where a prompt works: { folder, branch, tree }. tree = the top folder of its git worktree, unless that is where the map
// itself is. A card shows one place only, so a chat that moves goes on in a new card.
let homePlace = { folder: "", branch: null, git: false };
const treeOf = t => t?.place?.tree || "";
const apart = (id, at = where) => { const x = at.get(id), prev = at.get(x?.prev); return !!prev && treeOf(x.t) !== treeOf(prev.t); };
const cam = { x: 0, y: 0, k: 1 };
const byId = id => nodes.find(n => n.id === id);
const last = n => n.turns.at(-1);
const busy = n => last(n)?.status === "running";
// Split, every card of an agent's chat keeps `sub`; the agent itself starts at the first one.
const starts = n => !!n.sub && !n.seq;
const agentsOf = (n, t) => n.kids.filter(k => starts(k) && k.from === t.id);
const asking = n => busy(n) && last(n).asks?.length ? last(n).asks : null;
const byTurn = id => nodes.find(n => n.turns.some(t => t.id === id));
const chatOf = (n, t) => (grouped && t && where.get(t.id)?.c.id) || n.id;
const realId = n => chatOf(n, last(n));                     // the chat on the server that a card ends in

const before = n => last(n) || (n.up && !starts(n) ? n.up.turns.find(t => t.id === n.from) : null);      // the turn a new prompt here follows
const placeOf = n => n.place || before(n)?.place || homePlace;
const cardTree = n => n.turns.length ? treeOf(n.turns[0]) : placeOf(n).tree || "";
const placeName = p => p.branch || p.folder.split(/[\\/]/).filter(Boolean).at(-1) || p.folder;
const MODES = { default: "Ask first", acceptEdits: "Accept edits", plan: "Plan first", auto: "Auto", bypassPermissions: "Skip all checks" };
const OLD_COLORS = { yellow: "#f2cf5b", orange: "#ff9f5a", green: "#6fd39a", blue: "#6db8ff", pink: "#ff8fc7" };   // maps used to save names
const toHex = c => OLD_COLORS[c] || c;
const SETTINGS = ["model", "mode", "agent", "effort", "toolset"];
// A model from elsewhere than the Claude plan has who runs it in front: claude-api:opus, codex:gpt-6-sol, openai:gpt-6-sol, ollama:gemma4:12b.
const parts = m => { const x = /^(claude-api|codex|openai|ollama):(.*)$/.exec(m || ""); return x ? { via: x[1], id: x[2] } : { via: "claude", id: m || "" }; };
const isLocal = m => parts(m).via === "ollama";
const isGPT = m => ["codex", "openai", "ollama"].includes(parts(m).via);      // runs through Codex, which local models do too
const inCodex = m => (isLocal(m) ? codex?.ollama?.models : codex?.models)?.find(x => x.id === parts(m).id);
const familyOf = m => isGPT(m) ? parts(m).via : "claude";     // chats of one family can carry on each other's full history
const bareName = m => { const { id } = parts(m); return isGPT(m) ? inCodex(m)?.name || (isLocal(m) ? id.replace(/:latest$/, "").split("/").pop() : id.replace(/^gpt/, "GPT").replace(/-([a-z])/g, (_, c) => "-" + c.toUpperCase())) : catalog?.models.find(x => x.value === id)?.displayName || NAMES[id] || id; };
const modelName = m => bareName(m) + (/^(claude-api|openai)$/.test(parts(m).via) ? ", API key" : "");
const whoIs = t => isGPT(t?.model) ? bareName(t.model) : "Claude";
const effortsOf = m => (isGPT(m) ? inCodex(m)?.efforts : catalog?.models.find(x => x.value === parts(m).id)?.supportedEffortLevels) || ["low", "medium", "high", "xhigh", "max"];
// Whether chats get shared context is remembered for each model, so it can stay off for small ones.
const noContext = () => { try { return JSON.parse(store.get("no-context")) || []; } catch { return []; } };
const usesContext = model => !noContext().includes(model);
function settings(n) {
  if (n.set) return n.set;
  let kept = {}; try { kept = JSON.parse(store.get("settings")) || {}; } catch {}
  const from = last(n) || (n.up && settings(n.up)) || kept;
  const model = from.model || "default", context = last(n) ? !last(n).noContext : n.up ? from.context : usesContext(model);
  return n.set = { model, context, mode: from.mode || "default", agent: from.agent || "", effort: from.effort || "", toolset: from.toolset || "full" };
}
function change(n, key, value) {
  const set = settings(n); set[key] = value;
  if (key === "context") store.set("no-context", JSON.stringify([...noContext().filter(m => m !== set.model), ...(value ? [] : [set.model])]));
  if (key === "model") { set.context = usesContext(value); if (isGPT(value)) set.agent = ""; if (isLocal(value) && set.mode === "auto") set.mode = "default"; if (set.effort && !effortsOf(value).includes(set.effort)) set.effort = ""; }
  if (key !== "agent") store.set("settings", JSON.stringify({ ...settings(n), agent: "" }));
  fillForms(n);
}

/* ---------- cards ---------- */

const outline = (w, h) => `M0 0H${w}V${h}H0Z`;
const quoteLine = q => `<button class="quote" title="Show where this came from">&gt; “${Text.line(q)}”</button>`;

function addNode(data, extra = {}) {
  const n = { ...data, up: byId(data.parent) || null, kids: [], opened: false, folded: false,
    x: 0, y: 0, w: CLOSED_W, h: CLOSED_H, o: 0, e: 0, to: null, ...extra };      // o and e = how visible the card and the line to it are
  n.up?.kids.push(n);
  nodes.push(n);
  const el = n.el = document.createElement("div");
  el.className = "node"; el.dataset.id = n.id;
  el.innerHTML = `<div class="look">
      <button class="open"><svg viewBox="0 0 16 10"><path d="M2 1.5 8 8.5 14 1.5"/></svg><span></span></button>
      <svg class="frame"><path class="sheets"/><path class="edge"/></svg>
      <div class="clip"><div class="brief"></div></div><span class="state" hidden></span>
    </div><button class="fold"></button><button class="mini"><i></i><b></b><span></span></button>`;
  world.append(el);
  const f = s => el.querySelector(s);
  Object.assign(n, { path: f(".edge"), sheets: f(".sheets"), brief: f(".brief"), openBtn: f(".open"), foldBtn: f(".fold"), mini: f(".mini"), clip: f(".clip") });
  n.edge = document.createElementNS("http://www.w3.org/2000/svg", "path");
  if (n.up) edges.append(n.edge);
  return n;
}
function dropNode(n) {
  n.el.remove(); n.edge.remove(); n.ties?.forEach(e => e.remove());
  if (n.up) n.up.kids = n.up.kids.filter(k => k !== n);
  nodes = nodes.filter(x => x !== n);
  if (picked === n) picked = null;
}

// What a prompt goes by: the name the person gave it, or its text. A card goes by its first prompt.
const promptTitle = t => t.name || t.prompt.replace(/\s+/g, " ");
const cardTitle = n => n.turns[0]?.name || (starts(n) && n.sub.title) || (n.turns[0] ? promptTitle(n.turns[0]) : "");
const agentName = n => !n.sub.type || n.sub.type === "general-purpose" ? "Agent" : `${n.sub.type} agent`;
const doing = n => { const t = last(n), s = t?.tools?.at(-1); return !busy(n) ? { done: "Done", failed: "Failed", stopped: "Stopped" }[t?.status] || "" : asking(n) ? "Waiting for you" : s && s.out == null ? `${toolName(s.name)} ${s.about}` : "Working"; };
// Closed: the first prompt, then as much of the latest reply as fits.
function fillBrief(n) {
  const first = n.turns[0], t = last(n);
  n.brief.innerHTML = `${n.sub ? `<div class="tag">${esc(agentName(n))}</div>` : ""}${n.quote ?? first?.quote ? quoteLine(n.quote ?? first.quote) : ""}<button class="ask">${first?.name ? "" : "&gt; "}${esc(cardTitle(n) || (n.with && !first && "Combined chat") || (first ? "" : "New branch"))}</button>${t && t !== first ? `<div class="latest">${t.name ? "" : "&gt; "}${esc(promptTitle(t))}</div>` : ""}<div class="answer"></div>`;
  const box = n.brief.querySelector(".answer");
  n.el.classList.toggle("failed", t?.status === "failed");
  if (!t) return;
  const wants = asking(n)?.[0];
  const parts = wants ? [esc(whoIs(t) + (wants.questions ? " has a question for you" : wants.plan != null ? " has a plan for you to check" : ` needs your OK: ${toolName(wants.name)} ${wants.about}`))] : t.status === "failed" ? [esc(t.error)] : t.reply ? Text.chunks(t.reply) : [t.status !== "running" ? "Stopped" : n.sub ? esc(doing(n)) : "Thinking"];
  const top = box.offsetTop, clear = Math.max(0, CLOSED_H - CELL_H - 8 - top);
  const notch = `<i class="notch" style="height:${CLOSED_H - top}px;shape-outside:inset(${clear}px 0 0 0)"></i>`;
  const more = t.status === "running" && !wants;
  const show = c => {
    const s = parts.slice(0, c).join("").trim();
    box.innerHTML = `${notch}<p>&lt; ${c < parts.length || more ? s.replace(/[.,:;]+$/, "") + "…" : s} <span class="end">&lt;</span></p>`;
    const end = box.querySelector(".end");
    return end.offsetTop + end.offsetHeight <= CLOSED_H - 14;
  };
  let lo = 1, hi = Math.min(parts.length, 140);
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; show(mid) ? lo = mid : hi = mid - 1; }
  show(lo);
}

/* splitting and joining cards */

// turn id -> its chat, its place there, and the turn before it, which for a branch is in another chat
function indexOf(list) {
  const out = new Map();
  for (const c of list) c.turns.forEach((t, i) => out.set(t.id, { c, i, t, prev: i ? c.turns[i - 1].id : c.from }));
  return out;
}
// Cards to draw for the chats the server keeps, parents first, otherwise by time so replay follows the talk.
function cards(list) {
  if (!grouped) return list;
  const next = new Map(), heads = [], owner = new Map(), key = new Map(), out = [];
  // Only one turn can follow in the same card: a branch joined by hand goes before the chat's own next turn.
  for (const [id, { i, prev }] of where) if (!apart(id) && (i ? links.get(id) !== false && !next.has(prev) : links.get(id) && where.has(prev))) next.set(prev, id);
  for (const c of list) {
    if (!c.turns.length) heads.push({ c });
    for (const t of c.turns) if (next.get(where.get(t.id).prev) !== t.id) heads.push({ c, t });
  }
  for (const h of heads) {
    if (!h.t) { h.id = h.c.id; continue; }
    h.id = where.get(h.t.id).i ? `${h.c.id}:${h.t.id}` : h.c.id; h.turns = [];
    for (let id = h.t.id; id; id = next.get(id)) { h.turns.push(where.get(id).t); owner.set(id, h.id); }
  }
  for (const { c, t, id, turns = [] } of heads) {
    const at = t && where.get(t.id), end = t && where.get(turns.at(-1).id), from = t ? at.prev : c.from, parent = owner.get(from) ?? c.parent;
    const piece = t && end.c === c && turns.length < c.turns.length;
    key.set(id, Math.max(t ? t.at ?? -Infinity : Infinity, key.get(parent) ?? -Infinity));
    out.push({ id, parent, from, turns, sub: c.sub, seq: at?.i || 0, more: !!end && end.i < end.c.turns.length - 1,
      part: piece ? `${turns.length > 1 ? `turns ${at.i + 1} to ${end.i + 1}` : `turn ${at.i + 1}`} of ${c.turns.length}` : "" });
  }
  return out.sort((a, b) => key.get(a.id) === key.get(b.id) ? 0 : key.get(a.id) - key.get(b.id));
}
// The chats behind the cards, as the server has them. Client-only drafts are left out.
const chats = () => grouped ? raw : nodes.filter(n => n.turns.length || n.known).map(n => ({ id: n.id, parent: n.parent, from: n.from, sub: n.sub, turns: [...n.turns] }));

const selected = () => picked ? [picked, ...extra.filter(n => n !== picked && nodes.includes(n))].filter(n => n.turns.length) : [];
// The turns from the first selected card down to the last, if the cards are in one line. Agents have a context of
// their own, so a line never crosses into or out of one.
function lineOf(cards, at) {
  for (const end of cards) {
    const path = []; let left = new Set(cards.map(n => n.turns[0].id));
    for (let id = last(end).id; id && at.has(id);) {
      const { c, i, prev } = at.get(id); path.unshift(id); left.delete(id);
      if (!left.size) return path;
      if ((!i && (c.sub || at.get(prev)?.c.sub)) || apart(id, at)) break;
      id = prev;
    }
  }
  return null;
}
// Choices that shape the chats in these cards, including branches joined onto them.
function choices(cards, at) {
  const own = new Set(cards.flatMap(n => n.turns.map(t => at.get(t.id)?.c)));
  return [...links.keys()].filter(id => { const x = at.get(id); return x && (own.has(x.c) || own.has(at.get(x.prev)?.c)); });
}
function reshape(edit) {
  const list = chats(), at = indexOf(list), ids = selected().flatMap(n => n.turns.map(t => t.id));
  edit(at);
  for (const id of links.keys()) if (!at.has(id)) links.delete(id);
  store.set("cards:" + mapId, JSON.stringify([...links]));
  load({ id: mapId, nodes: list, folder }, true);
  const now = [...new Set(ids.map(byTurn))].filter(n => n && shown(n));
  if (now.length) { picked = extraFor = now[0]; extra = now.slice(1); }      // the pieces stay selected, so Join undoes Split
  paint();
  const camera = now.length ? frameOn(now) : null;
  untouched = false; animate(camera?.k >= 0.42 ? { camera, pin: null } : { camera: null, pin: picked });
}
const splitCards = list => reshape(at => {
  const ids = new Set(list.flatMap(n => n.turns.map(t => t.id))), first = new Set(list.map(n => n.turns[0].id));
  for (const [id, x] of at) if (x.i ? ids.has(x.prev) || (ids.has(id) && !first.has(id)) : false) links.set(id, false);
    else if (!x.i && ids.has(id) && !first.has(id)) links.delete(id);
});
const joinCards = list => reshape(at => {
  const path = lineOf(list, at); if (!path) return;
  for (let i = 1; i < path.length; i++) {
    for (const [id, x] of at) if (!x.i && x.prev === path[i - 1]) links.delete(id);
    at.get(path[i]).i ? links.delete(path[i]) : links.set(path[i], true);
  }
});
function splitAt(turnId) { reshape(at => at.get(turnId).i ? links.set(turnId, false) : links.delete(turnId)); }
const colorsOf = list => [...new Set(list.map(n => toHex(n.turns[0]?.color) || null))];
// The Color button shows the color the selected cards have.
function showSwatch(list) {
  const all = colorsOf(list), dot = $("color").firstChild, c = all.length === 1 && all[0];
  dot.toggleAttribute("data-mixed", all.length > 1); dot.toggleAttribute("data-color", !!c); dot.style.setProperty("--tone", c || "");
  $("color").setAttribute("aria-label", `Color: ${all.length > 1 ? "several" : c ? colorNames.get(c) || c : "none"}`);
}
function showShape() {
  const list = view === "map" ? selected() : [], at = list.length ? indexOf(chats()) : null;
  const canSplit = list.some(n => n.turns.length > 1), line = list.length > 1 && lineOf(list, at), canReset = !!list.length && choices(list, at).length > 0;
  $("shape").hidden = $("archive").hidden = !list.length; $("color").hidden = $("box").hidden = !live; $("name").hidden = !live || list.length !== 1 || !list[0].turns.length; $("unbox").hidden = !live || !list.some(boxFor);
  const ends = live ? endsOf(list, at) : [], working = ends.filter(busy).length;
  const why = !live || list.length < 2 ? "" : ends.length < 2 ? "Nothing to combine: the last one already knows the others" : working ? `Combine when ${working > 1 ? `${working} of them have` : "the one still working has"} finished` : "";
  $("shape-info").classList.toggle("hint-only", list.length === 1);
  $("shape-info").textContent = !list.length ? "" : list.length > 1 ? `${list.length} cards selected${why && ". " + why}` : nodes.length > 1 ? "Shift-click to select more cards" : "";
  $("combine").hidden = !live || list.length < 2; $("combine").disabled = !!why;
  showSwatch(list);
  $("split").hidden = !canSplit; $("join").hidden = !line; $("reset").hidden = !canReset;
}

/* combining chats: a draft with `with` = the turns the other chats are taken at, `sums` = summarize them first, and
   `adds` = what the server says that comes to. The chat it carries on from is its parent, like for any branch. */

// The selected cards that no other selected card follows from, since a chat already knows what came before it.
function endsOf(list, at) {
  const past = new Set();
  for (const n of list) for (let x = at?.get(last(n).id); x;) { if (!x.i && x.c.sub) break; past.add(x.prev); x = at.get(x.prev); }
  return list.filter(n => !past.has(last(n).id));
}
const joined = n => n.turns.length ? n.turns.flatMap(t => t.with || []).map(w => w.from) : n.with || [];
function combine(ends, base, sums = false, text = "") {
  const up = byTurn(base), others = ends.filter(id => id !== base); if (!up) return;
  const old = nodes.find(d => !d.turns.length && d.up === up && !d.text && !d.files?.length); if (old) dropNode(old);
  const d = addNode({ id: newId(), parent: up.id, from: base, quote: null, turns: [], with: others }, { sums, text });
  up.folded = false; setOpen(d, view === "map"); if (!d.opened) refresh(d);
  picked = d; layout(); paint();
  if (view === "read") { animate({ instant: true }); setFocus(d); } else { untouched = false; animate({ camera: frameOn([d]), pin: null }); d.input.focus({ preventScroll: true }); }
  api(`maps/${mapId}/combine?from=${base}&with=${others}`).then(r => { d.adds = r; showCombine(d); }, e => { d.adds = { error: e.message }; showCombine(d); });
}
// A chat goes by what its card says, so it can be found on the map.
const cardName = (id, or = "A deleted chat") => { const c = byTurn(id); return c ? cardTitle(c).slice(0, 70) : or; };
function combineBox(n) {
  const a = n.adds;
  const sum = a?.chats?.reduce((s, c) => s + c.tokens, 0) || 0, size = n.sums ? Math.min(sum, a?.chats?.length * 800) : sum, full = a?.window && a.tokens + size > a.window * 0.8;
  return `<div class="combine" data-node="${esc(n.id)}"><label>Carries on from <select>${options([n.from, ...n.with].map(id => [id, cardName(id)]), n.from)}</select></label>
    <p>That chat's model keeps everything in it, also the files it read. From the others it gets ${n.sums ? "a summary" : "the prompts and replies"}:</p>
    ${a?.error ? `<p class="bad">${esc(a.error)}</p>` : a ? `<ul>${a.chats.map(c => `<li><span>${esc(cardName(c.from, c.title))}</span> <small>${plural(c.turns, "turn")}, about ${short(c.tokens)} tokens</small></li>`).join("")}</ul>${a.chats.length ? "" : "<p>Nothing. That chat already knows all of this.</p>"}` : "<p>Looking…</p>"}
    <label><input type="checkbox"${n.sums ? " checked" : ""}> Summarize them first <small>(shorter, one extra call to Claude for each)</small></label>
    ${sum ? `<p>Adds ${n.sums ? "at most" : "about"} ${short(size)} tokens${a.tokens ? ` to the ${short(a.tokens)} already there` : ""}.${full ? " <b>That is close to the most it can take.</b>" : ""}</p>` : ""}</div>`;
}
function showCombine(n) {
  for (const el of document.querySelectorAll(`.combine[data-node="${n.id}"]`)) el.outerHTML = combineBox(n);
  if (n.opened) { const was = n.fh; measure(n); if (was !== n.fh) { layout(); animate(); } }
}
document.addEventListener("change", e => {
  const n = byId(e.target.closest(".combine")?.dataset.node); if (!n || n.turns.length) return;
  if (e.target.matches("input")) { n.sums = e.target.checked; showCombine(n); document.querySelector(`.combine[data-node="${n.id}"] input`)?.focus({ preventScroll: true }); return; }
  const { from, with: others, sums, text, files, set } = n, base = e.target.value; dropNode(n);
  combine([from, ...others], base, sums, text); if (files?.length || set) { const d = nodes.at(-1); d.files = files; d.set = set; showChips(d); fillForms(d); }
});
$("combine").onclick = () => {
  const ends = endsOf(selected(), indexOf(chats())), base = ends.reduce((a, n) => (last(n).tokens || 0) > (last(a).tokens || 0) ? n : a);   // the largest loses most as text
  combine(ends.map(n => last(n).id), last(base).id);
};
// The bar stands in the middle of the right side, always upright. If the usage card reaches that far up it moves above it.
// In a low pane the card first gets shorter and scrolls, then the buttons get lower, then the card moves beside the bar and
// the buttons get lower still. What does not fit even so goes into another column.
const TOOL = 40, LOW_TOOL = 28, LEAST_TOOL = 22;
function placeShape() {
  const bar = $("shape"), body = $("score-body"), corner = $("corner"), set = (k, v) => bar.style.setProperty(k, v);
  if (bar.hidden) return;
  const min = $("zoom").getBoundingClientRect().bottom + 10, many = [...bar.children].filter(b => !b.hidden).length, edge = 2;
  body.style.maxHeight = ""; corner.classList.remove("aside"); corner.style.removeProperty("--aside");
  const limit = high => { const over = min + high - corner.getBoundingClientRect().top; if (over > 0 && !body.hidden) body.style.maxHeight = Math.max(32, body.offsetHeight - over) + "px"; };
  limit(many * TOOL + edge + 12);
  let end = corner.getBoundingClientRect().top - 12, each = (end - min - edge) / many, rows = many;
  if (each < LOW_TOOL) {
    const replay = $("timeline").getBoundingClientRect(); end = replay.height && replay.right > innerWidth - 100 ? replay.top - 8 : innerHeight - 9;
    rows = Math.max(1, Math.min(many, Math.floor((end - min - edge) / LEAST_TOOL))); each = (end - min - edge) / rows;
  }
  set("--rows", rows); set("--tool", Math.max(LEAST_TOOL, Math.min(TOOL, Math.floor(each))) + "px");
  if (end > corner.getBoundingClientRect().top) { corner.classList.add("aside"); corner.style.setProperty("--aside", bar.offsetWidth + 8 + "px"); body.style.maxHeight = ""; limit(0); }
  const h = bar.offsetHeight; bar.style.top = Math.max(min, Math.min((innerHeight - h) / 2, end - h)) + "px";
}
const shapeSizes = new ResizeObserver(placeShape); shapeSizes.observe($("shape")); shapeSizes.observe($("corner"));
addEventListener("resize", placeShape);
$("split").onclick = () => splitCards(selected());
$("join").onclick = () => joinCards(selected());
$("archive").onclick = e => { const list = selected(); archiveCards(list, true); if (!e.detail && list.length) list[0].mini.focus({ preventScroll: true }); };
$("reset").onclick = () => { const list = selected(); reshape(at => { for (const id of choices(list, at)) links.delete(id); }); };

// Split or joined cards are rebuilt from the chats on every change, keeping what is open, typed and focused.
function regroup(apply) {
  if (apply(raw) === false) return;
  if (!raw.length) return listMaps();
  const a = document.activeElement, box = a?.matches?.(".compose textarea") ? { id: a.closest(".compose").dataset.node, dock: !!a.closest("#dock"), s: a.selectionStart, e: a.selectionEnd } : null;
  const scrolls = nodes.filter(n => n.chat).map(n => [n.id, n.chat.scrollTop, atEnd(n.chat)]);
  load({ id: mapId, nodes: raw, folder }, true);
  for (const [id, y, end] of scrolls) { const n = byId(id); if (n?.chat) n.chat.scrollTop = end ? 1e9 : y; }
  const f = box && [...document.querySelectorAll(`.compose[data-node="${box.id}"]`)].find(f => !!f.closest("#dock") === box.dock)?.querySelector("textarea");
  if (f) { f.focus({ preventScroll: true }); f.setSelectionRange(box.s, box.e); }
  showWaiting();
}
// A chat moved to another worktree, so it needs another card from there on.
function regroupNow(apply = () => {}) { if (!grouped) raw = chats(); regroup(apply); }
/* prompt box, used in open cards and under the full-page chat */

const forms = n => document.querySelectorAll(`.compose[data-node="${n.id}"]`);
const options = (list, value) => (list.some(([v]) => v === value) ? list : [...list, [value, value]])
  .map(([v, t]) => `<option value="${esc(v)}"${v === value ? " selected" : ""}>${esc(t)}</option>`).join("");

function composer(n) {
  const f = document.createElement("form");
  f.className = "compose"; f.dataset.node = n.id;
  f.innerHTML = `<p class="handoff" role="status" hidden></p><ul class="chips" aria-label="Attached files" hidden></ul><textarea rows="2" aria-label="Your prompt"></textarea>
    <div><button type="button" class="more attach" aria-label="Attach files or images" title="Attach files or images"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 7.2 7.9 12.8a3.4 3.4 0 0 1-4.8-4.8l5.9-5.9a2.3 2.3 0 0 1 3.2 3.2l-5.8 5.8a1.1 1.1 0 0 1-1.6-1.6l5.2-5.2"/></svg></button><input type="file" multiple hidden><button type="button" class="more opts">Options</button><button type="button" class="more place" hidden><span>Works in</span> <b></b><i hidden></i></button><button class="send"></button><button type="button" class="plain halt" hidden>Stop agent</button></div>`;
  f.querySelector(".halt").onclick = () => post("stop", { node: realId(n) });
  const box = f.querySelector("textarea");
  box.value = n.text || "";
  box.oninput = () => { n.text = box.value; for (const o of forms(n)) if (o !== f) o.querySelector("textarea").value = n.text; suggest(box); };
  box.onblur = () => setTimeout(() => $("slash").hidden = true, 150);
  box.onkeydown = e => {
    if (e.isComposing || pickSuggestion(e, box)) return;
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); if (!busy(n) || n.sub) submit(n); }
  };
  f.querySelector(".place").onclick = () => showPlaces(n);
  f.querySelector(".opts").onclick = () => showOptions(n);
  const pickFiles = f.querySelector("[type=file]");
  f.querySelector(".attach").onclick = () => pickFiles.click();
  pickFiles.onchange = () => { attach(n, pickFiles.files); pickFiles.value = ""; };
  box.onpaste = e => {
    const list = [...e.clipboardData.files];
    if (!list.length || onlyLooks(e, list)) return;
    e.preventDefault(); attach(n, list);
  };
  f.querySelector(".chips").onclick = e => { const b = e.target.closest("button"); if (b) { n.files = n.files.filter(x => x.key !== b.dataset.key); showChips(n); } };
  fillChips(f, n);
  f.onsubmit = e => { e.preventDefault(); busy(n) && !n.sub ? post("stop", { node: realId(n) }) : submit(n); };
  return f;
}
// What the next message will use, and where the chat stands.
const about = n => {
  const set = settings(n), t = last(n), size = n.turns.findLast(t => t.tokens)?.tokens;
  const uses = [set.agent, modelName(set.model), MODES[set.mode] || set.mode, !set.context && "no shared context"];
  return !t ? [n.with ? "Combined chat" : n.up ? "New branch, knows everything up to here" : "New chat", ...uses].filter(Boolean).join(", ")
    : [...uses, n.part || plural(n.turns.length, "turn"), size && `${size < 1000 ? size : Math.round(size / 1000) + "k"} tokens of context`].filter(Boolean).join(", ");
};
const modelList = () => catalog?.models.length ? catalog.models.map(m => [m.value, m.displayName]) : Object.entries(NAMES);
function modelGroups() {
  const gpt = (via, list) => list.map(x => [`${via}:${x.id}`, x.name]), all = codex?.models || [];
  return [["Claude, your plan", modelList()], [codex?.plan === false ? "Codex, as you signed in there" : "Codex, your ChatGPT plan", codex?.signedIn ? gpt("codex", all) : []],
    ["Claude, API key", codex?.keys.anthropic ? modelList().map(([v, t]) => ["claude-api:" + v, t]) : []], ["OpenAI, API key", codex?.keys.openai ? gpt("openai", all.filter(x => codex.billed.includes(x.id))) : []],
    ["Ollama", codex && !codex.error ? gpt("ollama", codex.ollama?.models || []) : []]].filter(g => g[1].length);
}
// Said before sending when the next prompt goes to another family of models, which cannot carry on the full history.
function handoff(n) {
  const from = before(n), to = settings(n).model; if (!from || (n.sub && busy(n)) || familyOf(from.model) === familyOf(to)) return "";
  const past = [...(n.up && !starts(n) ? trail(n.up).slice(0, trail(n.up).findIndex(x => x.t.id === n.from) + 1) : []).map(x => x.t), ...n.turns], back = past.some(t => familyOf(t.model) === familyOf(to) && t.status === "done");
  return `${modelName(to)} ${back ? "keeps what it knew here and gets the prompts and replies since then as text" : "gets the prompts and replies so far as text"}, without ${whoIs(from)}'s steps and the files it read.`;
}
function fillForms(n) {
  for (const f of forms(n)) {
    const q = s => f.querySelector(s);
    q("textarea").placeholder = !live ? "This is a sample. Run the server on your computer to chat."
      : n.more ? "Reply here to branch off from this turn" : n.sub && busy(n) ? "Message this agent while it works" : n.sub ? "Carry on with this agent" : last(n) ? "Reply in this chat" : n.up ? "Ask something new from here" : "Ask something, or type / for commands";
    for (const c of f.elements) c.disabled = !live;
    q(".send").textContent = busy(n) && !n.sub ? "Stop" : "Send";
    f.classList.toggle("relay", !!n.sub && busy(n)); q(".halt").hidden = !n.sub || !busy(n);
    const said = handoff(n); q(".handoff").textContent = said; q(".handoff").hidden = !said;
    showPlace(f, n);
  }
  if (n.panel) n.panel.querySelector(".bar span").textContent = about(n);
  if (n === focus && $("info")) $("info").textContent = [about(n), placeOf(n).folder || folder].filter(Boolean).join(" · ");
  if ($("plans")) $("plans").textContent = usageText;
}

/* where a prompt works */

// Other chats at work in the same place, which could be changing the same files.
const alsoIn = (p, n) => nodes.filter(k => k !== n && !k.sub && busy(k) && realId(k) !== realId(n) && treeOf(last(k)) === (p.tree || "")).length;
function showPlace(f, n) {
  const b = f.querySelector(".place"), p = placeOf(n), others = alsoIn(p, n), i = b.querySelector("i");
  b.hidden = !live || !homePlace.git || (n.sub && busy(n)); b.disabled = !live || busy(n);
  b.classList.toggle("tree", !!p.tree); b.querySelector("b").textContent = placeName(p);
  i.hidden = !others; i.textContent = `+${others}`;
  b.title = `${p.folder}${others ? `\n${plural(others, "other chat")} working here now, which may change the same files` : ""}\nClick to work somewhere else`;
}
const showAllPlaces = () => { for (const f of document.querySelectorAll(".compose")) { const n = byId(f.dataset.node); if (n) showPlace(f, n); } };

let placing = null;                                        // { n, resend, at }: the card the dialog is about
const placeCard = () => nodes.includes(placing.n) ? placing.n : byTurn(placing.turn) || byId(placing.n.id);
function setPlace(p) {
  const n = placeCard(), again = placing.resend; $("places").close(); if (!n) return;
  n.place = p; fillForms(n); draw(); if (again) submit(n);
}
async function showPlaces(n, why = null) {
  placing = { n, turn: last(n)?.id, resend: !!why }; const mine = placing, now = placeOf(n);
  let info; try { info = await api(`maps/${mapId}/places?from=${encodeURIComponent(now.folder)}`); } catch (e) { return notice(e instanceof TypeError ? "Cannot reach the server. Is it still running?" : e.message); }
  if (placing !== mine) return;
  homePlace = info.home; showAllPlaces();
  const list = info.places, here = p => (p.tree || "") === (now.tree || ""), known = list.some(here);
  placing.from = known ? now.folder : homePlace.folder;
  $("places-why").textContent = why?.error || "The next prompt in this chat works here:"; $("places-why").classList.toggle("bad", !!why);
  const row = (p, label, note, on) => { const li = document.createElement("li"), b = document.createElement("button");
    b.innerHTML = `<b>${esc(label)}</b><span>${esc(note)}</span>`; b.title = p?.folder || ""; if (on) b.setAttribute("aria-current", "true"); li.append(b); return [li, b]; };
  const rows = list.map(p => {
    const others = alsoIn(p, n), on = here(p) && !why;
    const [li, b] = row(p, why?.now && here(p) ? `Continue on ${placeName(p)}` : placeName(p), [p.tree ? p.folder.replace(homePlace.folder + "/", "") : "Main folder", others && `${plural(others, "other chat")} working here now`].filter(Boolean).join(", "), on);
    b.onclick = () => setPlace(p); return li;
  });
  if (why?.was && !list.some(p => p.branch === why.was)) {
    const [li, b] = row(null, `Open a worktree for ${why.was}`, "The chat goes on with the branch it was on");
    b.onclick = () => makeTree({ branch: why.was, existing: true }); rows.unshift(li);
  }
  $("place-list").replaceChildren(...rows);
  $("tree-name").value = ""; $("tree-copy").checked = false; $("tree-dirty").hidden = !info.changes;
  $("tree-dirty").querySelector("span").textContent = `Copy ${plural(info.changes, "file")} with changes that are not committed. Otherwise the worktree starts without them.`;
  if (!$("places").open) $("places").showModal();
}
async function makeTree(data) {
  const buttons = $("places").querySelectorAll("button"); for (const b of buttons) b.disabled = true;
  const mine = placing;
  try { const p = await api(`maps/${mapId}/worktree`, { from: placing.from, ...data }); if (placing === mine) setPlace(p); }
  catch (e) { $("places-why").textContent = e instanceof TypeError ? "Cannot reach the server. Is it still running?" : e.message; $("places-why").classList.add("bad"); }
  for (const b of buttons) b.disabled = false;
}
$("places").querySelector("form").onsubmit = e => {
  e.preventDefault(); const branch = $("tree-name").value.trim().replace(/\s+/g, "-"); if (!branch) return $("tree-name").focus();
  makeTree({ branch, copy: !$("tree-dirty").hidden && $("tree-copy").checked });
};
$("places-close").onclick = () => $("places").close();
$("places").onclose = () => { placing = null; };

/* attachments */

// n.files = what is attached to the prompt being written: { key, name, size, done } and, once saved, what the server says about it
const bytes = b => b < 1000 ? `${b} B` : b < 1e6 ? `${Math.round(b / 1000)} kB` : `${(b / 1e6).toFixed(1)} MB`;
const isImage = f => !!f.view || !!f.type?.startsWith("image/") || /\.svg$/i.test(f.name);
const fileUrl = (f, view) => `/api/maps/${f.shared ? "shared" : mapId}/files/${f.id}${view ? "?view" : ""}`;
const picture = f => `<img src="${esc(fileUrl(f, true))}" alt="${esc(f.name)}" draggable="false">`;
function fillChips(form, n) {
  drawChips(form.querySelector(".chips"), n.files || []);
}
function drawChips(box, list) {
  box.hidden = !list.length;
  box.innerHTML = list.map(f => `<li>${f.id && isImage(f) ? picture(f) : ""}${f.id && f.shared ? `<a href="${esc(fileUrl(f))}" target="_blank" rel="noreferrer" title="${esc(f.name)}">${esc(f.name)}</a>` : `<b>${esc(f.name)}</b>`}<span>${f.id ? bytes(f.size) : "Adding…"}</span><button type="button" data-key="${esc(f.key || f.id)}" aria-label="Remove ${esc(f.name)}">×</button></li>`).join("");
}
function showChips(n) {
  for (const f of forms(n)) fillChips(f, n);
  if (n.opened) { const was = n.fh; measure(n); if (was !== n.fh) { layout(); animate(); } }
}
const fileLinks = list => list.map(x => `<a href="${esc(fileUrl(x))}" target="_blank" rel="noreferrer" title="${esc(x.name)}"${isImage(x) ? ">" + picture(x) : `><b>${esc(x.name)}</b> <span>${bytes(x.size)}</span>`}</a>`).join("");
// Text copied from office apps comes with a picture of itself. Then the text is what is wanted.
const onlyLooks = (e, list) => list.length === 1 && list[0].name === "image.png" && !!e.clipboardData.getData("text/plain").trim();
const looked = s => s.name === "Read" && !!s.pics?.length;
async function upload(url, data) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: data }), out = await res.json();
  if (!res.ok) throw new Error(out.error); return out;
}
// Claude takes images up to a certain size and only of common types, so others get a copy it can see.
async function smaller(file) {
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml") return null;
  let img; try { img = await createImageBitmap(file); } catch { return null; }
  const k = Math.min(1, 2000 / Math.max(img.width, img.height)), known = /^image\/(png|jpeg|gif|webp)$/.test(file.type);
  if (known && k === 1 && file.size < 3.5e6) return null;
  const c = document.createElement("canvas"); c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
  const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
  return new Promise(r => c.toBlob(r, "image/jpeg", 0.9));
}
async function storeFile(file, map) {
  if (file.size > 50e6) throw new Error("Files can be up to 50 MB.");
  const base = `/api/maps/${map}/files`, saved = await upload(`${base}?name=${encodeURIComponent(file.name)}`, file), view = await smaller(file);
  return view ? upload(`${base}/${saved.id}`, view) : saved;
}
const whyNot = (file, e) => `Could not attach ${file.name}. ${e instanceof TypeError ? "Folders cannot be attached, and the server has to be running." : e.message}`;
function attach(n, list) {
  if (!live || !list.length) return;
  n.files ||= [];
  const room = 20 - n.files.length; if (list.length > room) notice("You can attach up to 20 files at once.");
  const map = mapId;
  for (const file of [...list].slice(0, room)) {
    const f = { key: newId(), name: file.name, size: file.size }; n.files.push(f);
    // The card may be rebuilt while this runs, so look up who has the file now.
    const holders = () => nodes.filter(x => x.files?.includes(f));
    f.done = (async () => {
      try {
        Object.assign(f, await storeFile(file, map)); holders().forEach(showChips); return true;
      } catch (e) {
        notice(whyNot(file, e));
        for (const x of holders()) { x.files = x.files.filter(y => y !== f); showChips(x); }
        return false;
      }
    })();
  }
  showChips(n);
}
// Files can be dropped on a card, or anywhere on the full page.
const hasFiles = e => live && [...e.dataTransfer?.types || []].includes("Files");
const dropOn = e => view === "read" ? focus : byId(e.target.closest?.(".node")?.dataset.id);
let dropMark = null;
function markDrop(el) { if (el === dropMark) return; dropMark?.classList.remove("dropping"); dropMark = el; el?.classList.add("dropping"); }
addEventListener("dragover", e => {
  if (!hasFiles(e)) return; e.preventDefault();
  if ($("context").open) { e.dataTransfer.dropEffect = "copy"; return markDrop($("context")); }
  const n = document.querySelector("dialog[open]") ? null : dropOn(e); e.dataTransfer.dropEffect = n ? "copy" : "none";
  markDrop(n ? (view === "read" ? $("dock") : n.el) : null);
});
addEventListener("dragleave", e => { if (!e.relatedTarget) markDrop(null); });
addEventListener("drop", e => {
  if (!hasFiles(e)) return; e.preventDefault(); markDrop(null);
  if ($("context").open) return attachContext(e.dataTransfer.files);
  const n = document.querySelector("dialog[open]") ? null : dropOn(e); if (!n) return;
  const list = [...e.dataTransfer.files]; if (view === "map" && !n.opened) toggleOpen(n);
  attach(n, list);
});

/* slash commands */

let hits = [], hit0 = 0, slashBox = null;
function suggest(box) {
  const m = /^\/([\w:.-]*)$/.exec(box.value), list = $("slash");
  const n = byId(box.closest(".compose")?.dataset.node), from = n && isGPT(settings(n).model) ? codex : catalog;
  hits = m && from?.commands ? from.commands.filter(c => c.name.toLowerCase().includes(m[1].toLowerCase()))
    .sort((a, b) => b.name.startsWith(m[1]) - a.name.startsWith(m[1])).slice(0, 8) : [];
  hit0 = 0; slashBox = box; list.hidden = !hits.length; if (hits.length) drawHits();
}
function drawHits() {
  const list = $("slash"), r = slashBox.getBoundingClientRect();
  list.innerHTML = hits.map((c, i) => `<li role="option" data-i="${i}" aria-selected="${i === hit0}"><b>/${esc(c.name)}</b> ${esc(c.description || "")}</li>`).join("");
  const width = Math.min(560, room() - 24);
  list.style.width = width + "px";
  list.style.left = Math.max(12, Math.min(room() - width - 12, r.left)) + "px";
  const above = r.top >= innerHeight - r.bottom;
  list.style.bottom = above ? innerHeight - r.top + 8 + "px" : "auto";
  list.style.top = above ? "auto" : r.bottom + 8 + "px";
  list.style.maxHeight = Math.max(0, (above ? r.top : innerHeight - r.bottom) - 20) + "px";
  list.children[hit0].scrollIntoView({ block: "nearest" });
}
function take(i) { slashBox.value = `/${hits[i].name} `; $("slash").hidden = true; slashBox.dispatchEvent(new Event("input")); slashBox.focus({ preventScroll: true }); }
function pickSuggestion(e) {
  if ($("slash").hidden) return false;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") { hit0 = (hit0 + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length; drawHits(); }
  else if (e.key === "Tab" || (e.key === "Enter" && slashBox.value !== "/" + hits[hit0].name)) take(hit0);
  else if (e.key === "Escape") { $("slash").hidden = true; e.stopPropagation(); }
  else return false;
  e.preventDefault(); return true;
}
$("slash").onpointerdown = e => { e.preventDefault(); const li = e.target.closest("li"); if (li) take(+li.dataset.i); };

/* open cards */

function openPanel(n) {
  const p = n.panel = document.createElement("div");
  p.className = "panel";
  p.innerHTML = `<div class="bar"><span></span><button class="link full">Full page</button>${live ? `<button class="link delete">Delete</button>` : ""}</div>
    <div class="chat" tabindex="0" aria-label="Chat"></div>`;
  n.chat = p.querySelector(".chat");
  p.append(composer(n)); n.input = p.querySelector("textarea");
  n.clip.append(p);
  for (const t of n.turns) drawTurn(n, t);
  if (n.quote && !n.turns.length) n.chat.innerHTML = quoteLine(n.quote);
  if (n.with && !n.turns.length) n.chat.innerHTML = combineBox(n);
  fillForms(n);
}
function closePanel(n) { n.panel?.remove(); n.panel = n.chat = n.input = null; }

/* one prompt and its reply */

const diff = st => (st.old ? `<pre class="old">${esc(st.old)}</pre>` : "") + (st.new != null ? `<pre class="new">${esc(st.new)}</pre>` : "") + (st.text ? `<pre>${esc(st.text)}</pre>` : "");
const toolName = s => s.replace(/^mcp__(.+?)__(.+)$/, "$1: $2");

// An agent gets its instructions from Claude. Older maps do not say who wrote a prompt, but the first is always from Claude.
const byClaude = (n, t) => !!n.sub && (t.by === "claude" || (starts(n) && t === n.turns[0]));
function makeTurn(n, t) {
  const el = document.createElement("div");
  el.className = "turn"; el.dataset.turn = t.id; el.dataset.node = n.id; el.keys = {};
  const own = !byClaude(n, t);
  el.innerHTML = `<div class="${own ? "said" : "said given"}"><div class="who">${own ? "You" : "Claude to this agent"}</div><button class="prompt-name" hidden></button><div class="prompt-box-name" hidden></div><div class="moved" hidden></div><details class="told" hidden><summary></summary><div></div></details><details class="joined" hidden><summary></summary><div></div></details><div class="words">${t.quote ? quoteLine(t.quote) : ""}<div class="you"></div></div><div class="files sent-files"></div></div>
    <div class="who">${n.sub ? esc(agentName(n)) : esc(whoIs(t))}</div><details class="steps" hidden><summary></summary><div></div></details>
    <div class="made"></div><div class="reply"></div><div class="agents"></div><div class="asks"></div><div class="wait"></div><div class="oops"></div><div class="after"></div>`;
  return el;
}
// Prompts used to be shown with a ">" in front, and saved highlights still count it.
const inPrompt = h => ({ ...h, text: h.at ? h.text : h.text.replace(/^>\s*/, ""), at: h.at - 1 });
// Redraws only the parts that changed, so open details, selections and half-typed answers survive streaming.
function fillTurn(el, n, t) {
  const f = s => el.querySelector(s), part = (name, key, draw) => { if (el.keys[name] !== key) { if (draw(f("." + name)) !== false) el.keys[name] = key; } };
  const box = promptBox(t), said = f(".said"), label = f(".prompt-box-name");
  said.classList.toggle("in-prompt-box", !!box);
  label.hidden = !box;
  label.textContent = box ? box.title || "Unnamed box" : "";
  said.style.setProperty("--prompt-box-color", box?.color ? toHex(box.color) : "");
  const crew = agentsOf(n, t), kids = n.kids.filter(k => !starts(k) && k.from === t.id && k.turns.length), next = n.turns[n.turns.indexOf(t) + 1], tools = t.tools || [];

  const lit = where => (t.marks || []).filter(h => h.part === where), highlight = (box, list) => { for (const h of list) Text.mark(box, h.text, { h: h.id, color: h.color }, h.at); for (const m of box.querySelectorAll("mark[data-h]")) m.style.setProperty("--tone", toHex(m.dataset.color)); };
  part("prompt-name", JSON.stringify(t.name || ""), b => {
    b.hidden = !live && !t.name; b.disabled = !live; b.classList.toggle("none", !t.name); b.textContent = t.name || "Name";
    if (live) b.title = b.ariaLabel = t.name ? `Rename “${t.name}”` : "Name this prompt";
  });
  part("you", JSON.stringify(lit("prompt")), box => { box.textContent = t.prompt; highlight(box, lit("prompt").map(inPrompt)); });
  const from = t.before, to = t.place, went = from && to && (from.folder !== to.folder || from.branch !== to.branch);
  part("moved", went ? placeName(from) + "\u0000" + placeName(to) : "-", box => { box.hidden = !went; box.textContent = went ? `${placeName(from)} → ${placeName(to)}` : ""; box.title = went ? `From ${from.folder}\nto ${to.folder}` : ""; });
  part("told", t.told ? JSON.stringify(t.told) : "-", box => {
    box.hidden = !t.told; if (!t.told) return; const { every, everyFiles = [], map: onMap, mapFiles = [], box: inside, boxFiles = [], title } = t.told;
    box.querySelector("summary").textContent = every || onMap || inside || everyFiles.length || mapFiles.length || boxFiles.length ? "Sent with your shared context" : "Told that the shared context is gone";
    box.querySelector("div").innerHTML = [["Every map", every, everyFiles], ["This map", onMap, mapFiles], [title ? `Box “${title}”` : "Its box", inside, boxFiles]].filter(x => x[1] || x[2].length).map(([who, s, files]) => `<b>${esc(who)}</b>${s ? `<pre>${esc(s)}</pre>` : ""}<div class="files">${fileLinks(files)}</div>`).join("");
  });
  part("joined", (t.with || []).map(w => w.from + !!w.done + !!byTurn(w.from)).join() || "-", box => {
    box.hidden = !t.with?.length; if (box.hidden) return;
    box.querySelector("summary").textContent = `Combined with ${plural(t.with.length, "other chat")}`;
    box.querySelector("div").innerHTML = t.with.map(w => { const c = byTurn(w.from); return `<b>${esc(cardName(w.from, w.title))}</b>${w.done ? " (summary)" : ""}${c ? ` <button class="link goto" data-to="${esc(c.id)}">Go to it</button>` : ""}<pre>${esc(w.text)}</pre>`; }).join("");
  });
  part("sent-files", (t.files || []).map(x => x.id).join() || "-", box => {
    box.innerHTML = fileLinks(t.files || []);
  });
  part("steps", tools.map(s => s.name + (s.out?.length ?? "") + (s.error ? "!" : "") + (s.pics?.length || "")).join() + t.status, box => {
    box.hidden = !tools.length; if (!tools.length) return;
    const open = new Set([...box.querySelectorAll("div>details[open]")].map(d => d.dataset.i)), now = tools.at(-1);
    box.querySelector("summary").textContent = t.status === "running" ? `${toolName(now.name)} ${now.about}` : plural(tools.length, "step");
    box.querySelector("div").innerHTML = tools.map((s, i) => `<details data-i="${i}"${open.has(String(i)) ? " open" : ""}><summary class="${s.error ? "bad" : ""}"><b>${esc(toolName(s.name))}</b> ${esc(s.about)}</summary>${diff(s)}${s.out ? `<pre class="out">${esc(s.out)}</pre>` : ""}${looked(s) ? `<div class="files">${fileLinks(s.pics)}</div>` : ""}</details>`).join("");
  });
  // What tools made, such as screenshots, is in plain sight. Pictures Claude only opened are with the step. Of an artifact published again, the last one counts.
  const made = tools.filter((s, i) => s.pics?.length && !looked(s) && !(s.name === "Artifact" && tools.slice(i + 1).some(x => x.name === s.name && x.about === s.about && x.pics))).flatMap(s => s.pics);
  part("made", made.map(f => f.id).join() || "-", box => {
    box.innerHTML = `<div class="files">${fileLinks(made.filter(isImage))}</div>`;
    for (const f of made) if (!isImage(f)) box.append(Show.make({ kind: "file", href: f.name }, { files: { [f.name]: f }, url: fileUrl }));
  });
  part("reply", t.reply + "\u0000" + kids.map(k => k.id).join() + (next?.quote || "") + JSON.stringify(lit("reply")) + Object.values(t.shown || {}).map(f => f.id).join() + (t.status === "running"), box => {
    const sel = getSelection(); if (!sel.isCollapsed && box.contains(sel.anchorNode)) return false;
    Text.render(box, t.reply, { files: t.shown || {}, url: fileUrl, busy: t.status === "running" });
    for (const k of kids) if (k.turns[0].quote) Text.mark(box, k.turns[0].quote, { q: k.id });
    if (next?.quote) Text.mark(box, next.quote, { q: "" });       // followed up inside the same chat
    highlight(box, lit("reply"));
  });
  part("asks", (t.asks || []).map(a => a.id).join(), box => box.replaceChildren(...(t.asks || []).map(a => askCard(n, a))));
  part("agents", crew.map(k => k.id + doing(k) + last(k)?.status + (k.turns[0]?.name || "")).join() || "-", box => {
    box.innerHTML = crew.map(k => `<button class="goto ${busy(k) ? "on" : ""}" data-to="${esc(k.id)}"><i></i><b>${esc(k.turns[0]?.name || k.sub.title || agentName(k))}</b> <span>${esc(doing(k))}</span></button>`).join("");
  });
  const team = crew.filter(busy).length;
  const waiting = t.sent === "failed" ? "This did not reach the agent before it finished. Send it again to carry on with it." : t.sent === "waiting" && t.status === "running" ? "Passing your message on…"
    : team && !t.asks?.length ? `Waiting for ${plural(team, "agent")}…` : t.status === "stopped" ? "Stopped" : t.status === "running" && !t.asks?.length ? (t.reply ? "Working…" : t.with?.some(w => w.brief && !w.done) ? "Summarizing the other chats…" : "Thinking…") : "";
  part("wait", waiting || "-", box => { box.innerHTML = `<span>${esc(waiting)}</span>`; box.hidden = !waiting; box.classList.toggle("on", waiting.endsWith("…")); });   // on = still going, shown moving
  part("oops", t.status === "failed" ? t.error : "-", box => { box.textContent = t.error || ""; box.hidden = t.status !== "failed"; });

  // Where else the conversation went from here. On the full page, the way you are following is left out.
  const reading = !!el.closest("#reader"), line = reading ? trail(focus) : [], here = line.findIndex(x => x.t === t), then = line[here + 1]?.n || focus;
  const ways = kids.filter(k => !reading || k !== then).map(k => [k, promptTitle(k.turns[0])]);
  if (reading && next && then !== n) ways.push([n, promptTitle(next)]);
  const again = live && (t.status === "failed" || t.status === "stopped") && t === last(n) && !n.more && !kids.length;
  const cut = !reading && n.turns.indexOf(t) > 0;
  part("after", [again, cut, t.status, reading, ...ways.map(([k, p]) => k.id + p)].join(), box => box.innerHTML = (again ? `<button class="link again">Try again</button>` : "")
    + (live && t.status !== "running" ? `<button class="link branch">Branch from here</button>` : "")
    + (cut ? `<button class="link cut" title="Show this turn and the ones after it as a separate card">Split card here</button>` : "")
    + ways.map(([k, p]) => `<button class="link goto" data-to="${esc(k.id)}">↳ ${esc(p.replace(/\s+/g, " ").slice(0, 80))}</button>`).join(""));
}
function drawTurn(n, t) {
  if (!t) return;
  if (n.chat && !n.chat.querySelector(`[data-turn="${t.id}"]`)) n.chat.append(makeTurn(n, t));
  for (const el of document.querySelectorAll(`.turn[data-turn="${t.id}"]`)) fillTurn(el, n, t);
}

/* things Claude is waiting for */

function askCard(n, a) {
  const who = esc(whoIs(last(n))), el = document.createElement("form"), node = realId(n); el.className = "need"; el.id = "ask-" + a.id;
  const reply = data => { el.querySelectorAll("button").forEach(b => b.disabled = true);
    post("answer", { node, ask: a.id, ...data }).then(ok => { if (!ok) el.querySelectorAll("button").forEach(b => b.disabled = false); }); };
  const button = (label, data, main) => { const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.className = main ? "send" : "plain"; b.onclick = () => reply(typeof data === "function" ? data() : data); return b; };
  const row = document.createElement("div"); row.className = "row";
  if (a.questions) {
    el.innerHTML = a.questions.map((q, i) => `<fieldset><legend>${esc(q.question)}</legend>${q.options.map(o =>
      `<label><input type="${q.multiSelect ? "checkbox" : "radio"}" name="q${i}" value="${esc(o.label)}"><span><b>${esc(o.label)}</b> ${esc(o.description || "")}</span></label>`).join("")}
      <input class="other" name="o${i}" placeholder="Or write your own answer" aria-label="Your own answer"></fieldset>`).join("");
    const send = document.createElement("button"); send.className = "send"; send.textContent = "Answer"; row.append(send);
    el.onsubmit = e => {
      e.preventDefault(); const answers = {};
      a.questions.forEach((q, i) => answers[q.question] = [...[...el.querySelectorAll(`[name=q${i}]:checked`)].map(x => x.value), el.elements["o" + i].value.trim()].filter(Boolean).join(", "));
      reply({ allow: true, answers });
    };
    el.append(row); return el;
  }
  if (a.plan != null) {
    el.innerHTML = `<b>${who}'s plan</b><div class="reply"></div>`; Text.render(el.querySelector(".reply"), a.plan);
    row.append(button("Go ahead", { allow: true }, true), button("Go ahead, accept edits", { allow: true, edits: true }));
  } else {
    el.innerHTML = `<b>${who} wants to use ${esc(toolName(a.name))}</b>${a.about ? `<p>${esc(a.about)}</p>` : ""}${diff(a)}${a.why ? `<p>${esc(a.why)}</p>` : ""}`;
    row.append(button("Allow", { allow: true }, true));
    a.offers.forEach((o, i) => { const b = button(o.mode ? "Allow all edits" : `Always allow ${o.rules.join(", ")}`, { allow: true, offer: i });
      if (o.where) b.title = o.where === "session" ? "For this reply" : o.where === "codex" ? "Saved in your Codex rules" : "Saved in this folder's Claude Code settings"; row.append(b); });
  }
  const no = document.createElement("input"); no.placeholder = a.plan != null ? "What should change?" : `What should ${whoIs(last(n))} do instead? (optional)`; no.setAttribute("aria-label", no.placeholder); no.className = "other";
  row.append(button(a.plan != null ? "Keep planning" : "Don't allow", () => ({ allow: false, message: no.value })));
  el.onsubmit = e => { e.preventDefault(); if (no.value.trim()) reply({ allow: false, message: no.value }); };
  el.append(no, row); return el;
}
function showWaiting() {
  const list = nodes.filter(n => asking(n) && !(view === "read" && n === focus));
  $("waiting").hidden = !list.length; $("waiting").textContent = `${plural(list.length, "chat")} waiting for you`;
  $("waiting").onclick = () => goTo(list[0]);
  showAllPlaces();
}

/* ---------- the full page: one conversation from its first prompt to the chat in focus ---------- */

function trail(n) {
  const out = [];
  for (let stop = n?.turns.length; n; n = starts(n) ? null : n.up) {
    out.unshift(...n.turns.slice(0, stop).map(t => ({ n, t })));
    stop = n.up && !starts(n) ? n.up.turns.findIndex(t => t.id === n.from) + 1 : 0;
  }
  return out;
}
const flowEnd = () => { const f = $("flow"); return f.scrollHeight - f.scrollTop - f.clientHeight < 60; };
function drawReader() {
  const col = $("column"), list = trail(focus), have = [...col.querySelectorAll(":scope>.turn")];
  if (have.some((el, i) => el.dataset.turn !== list[i]?.t.id)) { col.replaceChildren(); have.length = 0; }
  col.querySelectorAll(":scope>:not(.turn)").forEach(e => e.remove());
  for (const { n, t } of list.slice(have.length)) col.append(makeTurn(n, t));
  list.forEach(({ n, t }, i) => { const el = col.children[i]; el.dataset.node = n.id; el.classList.toggle("fork", i > 0 && chatOf(list[i - 1].n, list[i - 1].t) !== chatOf(n, t)); fillTurn(el, n, t); });
  const top = list[0]?.n;
  if (top?.sub) {
    col.insertAdjacentHTML("beforeend", `<div class="origin"><b>${esc(agentName(top))}</b> started by <button class="link up" data-to="${esc(top.parent)}">${esc(top.up?.sub?.title || (last(top.up) && promptTitle(last(top.up)).slice(0, 80)) || "the main chat")}</button><p>It has its own context and cannot see the chat that started it.</p></div>`);
  }
  if (focus && !focus.turns.length) col.insertAdjacentHTML("beforeend", focus.up
    ? `<div class="fresh">${focus.quote ? quoteLine(focus.quote) : ""}${focus.with ? combineBox(focus) : ""}<p>${focus.with ? "The chats you combine stay as they are." : "New branch from here. The other chat stays as it is."} <button class="link cancel">Cancel</button></p></div>`
    : `<div class="fresh hello"><h1>What are you working on?</h1></div>`);
}
let lookingOn = false;                                     // the person looks through maps from the list beside the panes, which keeps the keyboard
function setFocus(n, to = "last") {
  focus = n; picked = n; store.set("focus", n.id); store.set("focus-turn", last(n)?.id || "");
  const dock = $("dock");
  dock.innerHTML = `<svg class="frame"><path/></svg><button class="open" id="to-map"><svg viewBox="0 0 20 16" aria-hidden="true"><path d="M10 1v5M3 14V9h14v5M10 6v8"/></svg><span>Map</span></button><p id="plans"></p><p id="info"></p>`;
  dock.append(composer(n));
  $("to-map").onclick = () => setView("map");
  drawReader(); fillForms(n); frameDock(); showWaiting(); paint();
  const f = $("flow"), end = $("column").lastElementChild;
  if (to === "last" && end) f.scrollTop = n.turns.length > 0 ? end.offsetTop - 90 : 1e9;
  look();
  if (live && !lookingOn && view === "read" && matchMedia("(hover:hover)").matches) dock.querySelector("textarea").focus({ preventScroll: true });
}
function frameDock() {
  const d = $("dock"), p = d.querySelector(".frame path"); if (!p || !d.offsetWidth) return;
  p.setAttribute("d", outline(d.offsetWidth, d.offsetHeight));
  const flow = $("flow"), stick = flowEnd();
  // Include the footer below the composer and the fade above it.
  flow.style.paddingBottom = flow.clientHeight - d.getBoundingClientRect().top + 36 + "px";
  if (stick) flow.scrollTop = flow.scrollHeight;
}
new ResizeObserver(frameDock).observe($("dock"));
function setView(v) {
  view = v; document.body.dataset.view = v; if (pane) store.set("view", v); hideSelection(); $("slash").hidden = true;
  if (v === "read") { setFocus(picked || focus || nodes[0]); return; }
  unhide(focus); const at = standIn(focus); picked = !at.turns || archived(at) ? null : at; layout(); paint(); showWaiting(); untouched = true;
  animate({ camera: home(at), pin: null, instant: true });
}
$("read").onclick = () => setView("read");

function refresh(n) {
  n.el.classList.toggle("archived", archived(n));
  n.el.classList.toggle("opened", n.opened);                  // first, since the preview is measured and is hidden while open
  fillBrief(n); fillForms(n); n.el.classList.toggle("sub", !!n.sub);
  n.el.classList.toggle("busy", busy(n) && !asking(n));
  n.el.classList.toggle("needs", !!asking(n)); showColor(n); showState(n);
  n.openBtn.querySelector("span").textContent = asking(n) ? "Answer" : n.turns.length > 1 ? plural(n.turns.length, "turn") : "";
  n.openBtn.setAttribute("aria-label", `${n.opened ? "Close" : "Open"} chat, ${plural(n.turns.length, "turn")}`);
  n.openBtn.setAttribute("aria-expanded", n.opened);
  measure(n);
}
// Colors belong to turns, so they stay put when cards are split or joined. A card shows the color of its first one.
function showColor(n) {
  const c = n.turns[0]?.color; if (c) { n.el.dataset.color = c; n.el.style.setProperty("--tone", toHex(c)); } else delete n.el.dataset.color;
}
// Under the card. A card without one is normal: nothing is running and the person has seen how it ended.
const isNew = n => !busy(n) && !!last(n)?.unseen;
const stateOf = n => asking(n) ? ["needs", "Waiting for you"] : busy(n) ? ["working", "Working"] : !isNew(n) ? ["", ""] : last(n).status === "failed" ? ["failed", "Failed"] : ["done", "Completed"];
function showState(n) {
  const [kind, label] = stateOf(n), el = n.el.querySelector(".state"); el.hidden = !kind; el.dataset.state = kind;
  if (el.textContent !== label) el.innerHTML = `<span>${label}</span>`;       // left alone while the same, so its animation runs on
  for (let a = n; a; a = a.up) if (archived(a)) showMini(a);
  const b = boxFor(n); if (b?.small) showLid(b);
}
// The small button of an archived card. Its dot shows the most pressing state among the cards it stands for.
function showMini(n) {
  const all = [n]; for (const x of all) all.push(...x.kids);
  const states = all.map(stateOf), [kind, label] = ["needs", "working", "failed", "done"].map(k => states.find(s => s[0] === k)).find(Boolean) || ["", ""];
  const title = cardTitle(n), more = under(n);
  n.mini.dataset.state = kind; n.mini.querySelector("b").textContent = title; n.mini.querySelector("span").textContent = more ? `+${more}` : "";
  n.mini.title = `Archived: ${title.slice(0, 200)}${label ? ` (${label})` : ""}\nClick to bring it back`;
  n.mini.setAttribute("aria-label", `Restore ${title.slice(0, 80)}${more ? ` and ${more} below it` : ""}${label ? `, ${label}` : ""}`);
}
function see(list) {
  const turns = live ? list.filter(isNew).map(last) : []; if (!turns.length) return;
  for (const t of turns) t.unseen = false;
  list.forEach(showState); post("seen", { turns: turns.map(t => t.id) });
}
// What is in front of the person right now: the conversation on the full page, or the open card they are in on the map.
function look() {
  if (document.visibilityState !== "visible" || (pane && !pane.shown())) return;
  if (view === "map") return see(picked?.opened ? [picked] : []);
  const line = new Set(trail(focus).map(x => x.t)); see(nodes.filter(n => line.has(last(n))));
}
document.addEventListener("visibilitychange", look);
function measure(n) {
  if (archived(n)) { n.fw = MINI_W; n.fh = MINI_H; return; }
  if (!n.opened) { n.fw = CLOSED_W; n.fh = CLOSED_H; return; }
  n.fw = openW();
  n.panel.style.width = n.fw + "px"; n.panel.style.height = "auto"; n.chat.style.flex = "none";
  n.fh = Math.min(openH(), Math.max(n.turns.length ? 320 : 190, n.panel.offsetHeight));
  n.chat.style.flex = ""; n.panel.style.height = n.fh + "px";
}
const atEnd = c => c.scrollHeight - c.scrollTop - c.clientHeight < 40;

/* ---------- layout ---------- */

const order = n => nodes.indexOf(n) + 1;
const inStep = n => !n.turns.length || order(n) <= step;
const reached = n => inStep(n) && (!n.up || (!n.up.folded && !archived(n.up) && reached(n.up)));   // not folded or archived away
const shown = n => reached(n) && !boxFor(n)?.small;
// The card itself, or what it is tucked into: another card or a minimized box.
const standIn = n => { while (n.up && !reached(n)) n = n.up; const b = boxFor(n); return b?.small && reached(n) ? b : n; };
const kidsNow = n => n.folded || archived(n) ? [] : n.kids.filter(inStep);
const under = n => n.kids.filter(inStep).reduce((s, k) => s + 1 + under(k), 0);

// Places trees side by side, each parent centered over what follows from it. Sets `at` on each item, and returns the
// size of the whole. Items are cards or boxes.
function arrange(roots, kids) {
  let left = 0, bottom = 0;
  const width = n => {
    const ks = kids(n);
    return n.span = Math.max(n.fw, ks.reduce((s, k) => s + width(k), 0) + GAP_X * Math.max(0, ks.length - 1));
  };
  const place = (n, left, y) => {
    const ks = kids(n), sum = ks.reduce((s, k) => s + k.span, 0) + GAP_X * Math.max(0, ks.length - 1);
    let at = left + (n.span - sum) / 2;
    for (const k of ks) { place(k, at, y + n.fh + GAP_Y); at += k.span + GAP_X; }
    const mid = k => k.at.x + k.fw / 2;
    const x = ks.length ? (mid(ks[0]) + mid(ks.at(-1))) / 2 - n.fw / 2 : left + (n.span - n.fw) / 2;
    n.at = { x: Math.min(Math.max(x, left), left + n.span - n.fw), y }; bottom = Math.max(bottom, y + n.fh);
  };
  for (const root of roots) { width(root); place(root, left, 0); left += root.span + GAP_X; }
  return { w: left - GAP_X, h: bottom };
}
// Each box is arranged by itself first and then takes part in the whole as if it were one big card. So nothing that is
// not in a box ever lies inside it: what follows from its cards but is not in it hangs below the box.
function layout() {
  const list = nodes.filter(reached), home = new Map(list.map(n => [n, boxFor(n)])), inside = new Map(boxes.map(b => [b, list.filter(n => home.get(n) === b)]));
  for (const [b, cards] of inside) {
    if (b.small || !cards.length) { b.fw = LID_W; b.fh = LID_H; continue; }
    const size = arrange(cards.filter(n => home.get(n.up) !== b), n => kidsNow(n).filter(k => home.get(k) === b));
    b.fw = Math.max(LID_W, size.w + PAD * 2); b.top = HEAD + (cards.some(n => !n.at.y && cardTree(n)) ? TAG : 0); b.fh = b.top + size.h + HANG + PAD; b.pad = (b.fw - size.w) / 2;
  }
  // Cards come after the ones they follow from, so going by the first card of each box never leads in a circle.
  const roots = [], follow = new Map(), from = new Map();
  for (const n of list) {
    const u = home.get(n) || n; if (follow.has(u)) continue;
    follow.set(u, []); from.set(u, n.up);
    n.up ? follow.get(home.get(n.up) || n.up).push(u) : roots.push(u);
  }
  for (const b of boxes) if (!b.small) follow.get(b)?.sort((p, q) => from.get(p).at.x - from.get(q).at.x);
  arrange(roots, u => follow.get(u));
  for (const u of follow.keys()) u.to = { ...u.at, w: u.fw, h: u.fh, o: 1, e: from.get(u) ? 1 : 0 };
  for (const [b, cards] of inside) {
    if (!cards.length) b.to = { x: b.x, y: b.y, w: b.w, h: b.h, o: 0, e: 0 };
    for (const n of cards) n.to = b.small ? { ...b.to, o: 0, e: n.up && home.get(n.up) !== b ? 1 : 0 }     // its lines now lead to the box
      : { x: b.to.x + b.pad + n.at.x, y: b.to.y + b.top + n.at.y, w: n.fw, h: n.fh, o: 1, e: n.up ? 1 : 0 };
  }
  for (const n of nodes) {
    n.boxed = !!home.get(n)?.small;
    if (home.has(n)) continue;
    const a = standIn(n);                                  // tuck away into what it is folded into
    n.to = a !== n ? { x: a.to.x, y: a.to.y + (a.turns ? a.to.h : 0), w: n.fw, h: n.fh, o: 0, e: 0 } : { x: n.x, y: n.y, w: n.fw, h: n.fh, o: 0, e: 0 };
  }
}

/* ---------- drawing ---------- */

function draw() {
  let cell = GRID * cam.k; while (cell < 14) cell *= 5;       // zoomed out, only every fifth line is left
  stage.style.setProperty("--cell", cell + "px"); stage.style.setProperty("--at", `${cam.x}px ${cam.y}px`);
  world.style.transform = `translate(${cam.x}px,${cam.y}px) scale(${cam.k})`;
  world.style.setProperty("--inv", Math.min(3, Math.max(1, 0.6 / cam.k))); world.classList.toggle("far", cam.k < 0.6);
  for (const n of nodes) {
    const s = n.el.style;
    s.visibility = n.o < 0.01 ? "hidden" : "";
    drawEdge(n);
    if (n.o < 0.01) continue;
    s.transform = `translate(${n.x}px,${n.y}px)`;
    s.width = n.w + "px"; s.height = n.h + "px"; s.opacity = n.o;
    s.pointerEvents = n.to.o ? "" : "none";
    n.clip.style.width = n.w + "px"; n.clip.style.height = n.h + "px";
    n.path.setAttribute("d", outline(n.w, n.h));
    // Longer chats look like a stack of sheets.
    n.sheets.setAttribute("d", n.turns.slice(1, 4).map((_, i) => { const d = (i + 1) * SHEET; return `M${d} ${-d}H${n.w - d}`; }).join(""));
    n.foldBtn.style.left = n.w / 2 + "px"; n.foldBtn.style.top = n.h + 20 + "px";
  }
  for (const b of boxes) {
    const s = b.el.style; s.visibility = b.o < 0.01 ? "hidden" : ""; if (b.o < 0.01) continue;
    s.transform = `translate(${b.x}px,${b.y}px)`; s.width = b.w + "px"; s.height = b.h + "px"; s.opacity = b.o;
  }
  drawAreas(); Notes.draw();
}
// The line from a card to the one that follows from it. Cards in a minimized box lie where the box is, so theirs lead
// from and to the box.
function drawEdge(n) {
  drawTies(n);
  const s = n.edge.style, p = n.up; s.display = !p || n.e < 0.01 ? "none" : ""; if (!p || n.e < 0.01) return;
  n.route = [];
  const x1 = p.x + p.w / 2, y1 = p.y + p.h, x2 = n.x + n.w / 2, y2 = n.y - 9 - (archived(n) || n.boxed ? 0 : SHEET * Math.min(3, Math.max(0, n.turns.length - 1)));
  const b = boxFor(p), bend = Math.min(y1 + BEND, y2); let mid = [[x1, bend], [x2, bend]];
  if (y2 < y1) { const side = Math.max(p.x + p.w, n.x + n.w) + GAP_X / 2; mid = [[x1, y1 + 24], [side, y1 + 24], [side, y2 - 24], [x2, y2 - 24]]; }   // back up, into a box higher on the map
  else if (b && !b.small && boxFor(n) !== b && nodes.some(m => m !== p && m.o > 0.5 && boxFor(m) === b && m.x < x2 && m.x + m.w > x2 && m.y + m.h > bend)) {
    // Another card in the box is in the way: go down along the side of the box.
    const side = x2 - b.x < b.x + b.w - x2 ? b.x + PAD / 2 : b.x + b.w - PAD / 2, low = b.y + b.h + 40; mid = [[x1, bend], [side, bend], [side, low], [x2, low]];
  }
  n.route = [[x1, y1], ...mid, [x2, y2]];
  n.edge.setAttribute("d", `M${n.route.map(p => p.join(" ")).join("L")}m-6 -6 6 6 6 -6`); s.opacity = n.e;
}

// Dotted lines to a combined chat from the others in it. They leave a card at the side, to pass between the cards.
function drawTies(n) {
  const list = joined(n); if (!list.length && !n.ties?.length) return; n.ties ||= [];
  while (n.ties.length < list.length) { const e = document.createElementNS("http://www.w3.org/2000/svg", "path"); edges.prepend(e); n.ties.push(e); }
  n.ties.forEach((e, i) => {
    const p = list[i] && byTurn(list[i]), o = p && p !== n ? Math.min(p.o, n.o) : 0; e.style.display = o < 0.01 ? "none" : ""; if (o < 0.01) return;
    const right = n.x + n.w / 2 >= p.x + p.w / 2, x1 = right ? p.x + p.w : p.x, y1 = p.y + p.h / 2, side = x1 + (right ? 1 : -1) * (GAP_X / 2 - 8 * (i % 4));
    const x2 = n.x + n.w / 2 + (right ? -1 : 1) * 18 * (i + 1), y2 = n.y - 9 - (archived(n) || n.boxed ? 0 : SHEET * Math.min(3, Math.max(0, n.turns.length - 1))), bend = y2 - 26 - 8 * (i % 4);
    e.setAttribute("d", `M${x1} ${y1}H${side}V${bend}H${x2}V${y2 + 7}`); e.style.opacity = o;
    e.setAttribute("class", "tie" + (n.el.classList.contains("picked") ? " lit" : n.el.classList.contains("dim") ? " dim" : ""));
  });
}

/* worktree areas: the ground under cards that work in the same git worktree. They follow the cards and the lines
   between them, and nobody edits them. */

const AREA = 28, ROUND = 30;                               // room around the cards, and how round the corners are
const grounds = [];                                        // { path, tag }, reused from one frame to the next
function drawAreas() {
  const runs = new Map(), on = n => n.o > 0.01 && cardTree(n);
  for (const n of nodes) {
    if (!on(n)) continue;
    let top = n; while (top.up && top.e > 0.01 && on(top.up) === on(n)) top = top.up;
    runs.has(top) ? runs.get(top).push(n) : runs.set(top, [n]);
  }
  let i = 0;
  for (const [top, list] of runs) {
    const g = grounds[i++] ||= newGround(), rects = [];
    for (const n of list) {
      const k = n.o, w = (n.w + AREA * 2) * k, x = n.x + n.w / 2 - w / 2, y = n.y - AREA;      // shrinks away as the card does
      rects.push([x, y, x + w, y + (n.h + AREA + HANG + 6) * k]);
      // Along the line, reaching up to the card above so that no gap is left under it.
      if (n !== top) for (let j = 1; j < n.route.length; j++) {
        const [a, b] = [n.route[j - 1], n.route[j]], r = AREA * Math.min(k, n.e);
        rects.push([Math.min(a[0], b[0]) - r, Math.min(a[1], b[1]) - r, Math.max(a[0], b[0]) + r, Math.max(a[1], b[1]) + (a[1] === b[1] ? r / 2 : 0)]);
      }
    }
    // Where a line runs across the top of a card, the ground reaches from the card up to it.
    for (const n of list) if (n !== top && n.route.length === 4) {
      const mid = list.filter(k => k !== top && k.up === n.up && k.route.length === 4).map(k => k.x + k.w / 2).concat(n.up.x + n.up.w / 2), r = AREA * Math.min(n.o, n.e);
      rects.push([Math.max(n.x - r, Math.min(...mid) - r), n.route[1][1], Math.min(n.x + n.w + r, Math.max(...mid) + r), n.y]);
    }
    const p = placeOf(top), name = placeName(top.turns[0]?.place || p), s = g.tag.style;
    g.path.setAttribute("d", rounded(rects)); g.path.style.display = s.display = ""; g.path.style.opacity = s.opacity = Math.max(...list.map(n => n.o));
    if (g.name !== name) g.tag.textContent = g.name = name;
    g.tag.title = `Worktree: ${cardTree(top)}`;
    s.left = top.x - AREA + "px"; s.top = top.y - AREA + "px"; s.setProperty("--room", top.w + AREA * 2 + "px");
    const b = boxFor(top); s.setProperty("--grow", b && !b.small && top.y - b.y < b.top + 1 ? 1.6 : 3);       // stays clear of the title of the box
  }
  for (; i < grounds.length; i++) grounds[i].path.style.display = grounds[i].tag.style.display = "none";
}
function newGround() {
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path"), tag = document.createElement("div");
  $("areas").append(path); $("tags").append(tag); return { path, tag, name: null };
}
// The outline around all the rectangles together, with round corners. They are laid on a grid made of their own edges;
// where a covered cell meets an empty one is outline, always with the covered side on its right.
function rounded(rects) {
  rects = rects.map(r => r.map(Math.round)).filter(r => r[2] > r[0] && r[3] > r[1]);
  const lines = i => [...new Set(rects.flatMap(r => [r[i], r[i + 2]]))].sort((a, b) => a - b), xs = lines(0), ys = lines(1);
  const W = xs.length, X = new Map(xs.map((x, i) => [x, i])), Y = new Map(ys.map((y, i) => [y, i])), full = new Uint8Array(W * ys.length);
  for (const [x0, y0, x1, y1] of rects) for (let y = Y.get(y0); y < Y.get(y1); y++) full.fill(1, y * W + X.get(x0), y * W + X.get(x1));
  const at = (x, y) => x >= 0 && y >= 0 && x < W && y < ys.length && full[y * W + x], next = new Map();
  const side = (x0, y0, x1, y1) => { const k = y0 * W + x0; next.has(k) ? next.get(k).push([x1, y1]) : next.set(k, [[x1, y1]]); };
  for (let y = 0; y < ys.length - 1; y++) for (let x = 0; x < W - 1; x++) if (at(x, y)) {
    if (!at(x, y - 1)) side(x, y, x + 1, y);
    if (!at(x + 1, y)) side(x + 1, y, x + 1, y + 1);
    if (!at(x, y + 1)) side(x + 1, y + 1, x, y + 1);
    if (!at(x - 1, y)) side(x, y + 1, x, y);
  }
  let d = "";
  for (const [k, out] of next) while (out.length) {
    const loop = [];
    for (let p = [k % W, Math.floor(k / W)], to; (to = next.get(p[1] * W + p[0])?.pop()); p = to) loop.push([xs[p[0]], ys[p[1]]]);
    const turns = loop.filter((p, i) => { const a = loop.at(i - 1), b = loop[(i + 1) % loop.length]; return (a[0] === p[0]) !== (p[0] === b[0]); });
    // A narrow gap that is closed in on all sides is not worth an outline of its own.
    const hole = turns.reduce((sum, p, i) => { const q = turns[(i + 1) % turns.length]; return sum + p[0] * q[1] - q[0] * p[1]; }, 0) < 0, span = i => Math.max(...turns.map(p => p[i])) - Math.min(...turns.map(p => p[i]));
    if (hole && Math.min(span(0), span(1)) < ROUND * 2) continue;
    d += turns.map((p, i) => {
      const step = q => { const l = Math.hypot(q[0] - p[0], q[1] - p[1]), r = Math.min(ROUND, l / 2) / l; return [p[0] + (q[0] - p[0]) * r, p[1] + (q[1] - p[1]) * r]; };
      return `${i ? "L" : "M"}${step(turns.at(i - 1))}Q${p} ${step(turns[(i + 1) % turns.length])}`;
    }).join("") + "Z";
  }
  return d;
}

// One tween moves cards and camera together. A new call picks up from wherever things are,
// and keeps heading for the last camera target unless it is given another.
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const PARTS = ["x", "y", "w", "h", "o", "e"];
let frame = 0, camTo = null, holding = null, untouched = true;
function animate({ camera = camTo, pin = holding, instant = false } = {}) {
  const list = [...nodes, ...boxes.filter(b => !b.held)];
  cancelAnimationFrame(frame); if (!choice?.below && $("mixer").hidden) hideSelection();
  const start = performance.now(), ms = instant || calm.matches ? 0 : 480;
  const from = list.map(n => {
    // Cards drop in from above. Those coming out of a minimized box start from the box, and boxes appear in place.
    if (n.o < 0.01 && n.to.o && !n.wasIn) { n.x = n.to.x; n.y = n.to.y - (n.turns ? 40 : 0); n.w = n.to.w; n.h = n.to.h; }
    n.wasIn = n.boxed;
    return Object.fromEntries(PARTS.map(p => [p, n[p]]));
  });
  const camFrom = { ...cam }; camTo = camera; holding = pin;
  const tick = now => {
    const t = ms ? Math.min(1, Math.max(0, (now - start) / ms)) : 1, e = 1 - (1 - t) ** 3;
    const px = pin && pin.x + pin.w / 2, py = pin?.y;
    list.forEach((n, i) => { for (const p of PARTS) n[p] = from[i][p] + (n.to[p] - from[i][p]) * e; });
    if (camTo) for (const p of ["x", "y", "k"]) cam[p] = camFrom[p] + (camTo[p] - camFrom[p]) * e;
    else if (pin) { cam.x -= (pin.x + pin.w / 2 - px) * cam.k; cam.y -= (pin.y - py) * cam.k; }
    draw();
    if (t < 1) frame = requestAnimationFrame(tick); else camTo = holding = null;
  };
  ms ? frame = requestAnimationFrame(tick) : tick(start);
}

/* ---------- camera ---------- */

const clampK = k => Math.min(2, Math.max(0.12, k));
function frameOn(list, max = 1) {
  if (!list.length) return { ...cam };
  const x0 = Math.min(...list.map(n => n.to.x)), x1 = Math.max(...list.map(n => n.to.x + n.to.w));
  const y0 = Math.min(...list.map(n => n.to.y)), y1 = Math.max(...list.map(n => n.to.y + n.to.h + HANG));
  const top = Math.max(TOP, $("zoom").getBoundingClientRect().bottom + 10);
  const w = room() - SIDE * 2, h = innerHeight - top - FOOT;
  const k = clampK(Math.min(max, w / (x1 - x0), h / (y1 - y0)));
  return { k, x: SIDE + (w - (x1 - x0) * k) / 2 - x0 * k, y: top + (h - (y1 - y0) * k) / 2 - y0 * k };
}
const visible = () => [...nodes.filter(shown), ...boxes.filter(b => b.to?.o), ...Notes.targets()];
// Whole tree if it stays readable, otherwise the given card at a comfortable size.
function home(n) {
  const all = frameOn(visible());
  if (all.k >= 0.42 || !n) return all;
  const one = frameOn([n], n.opened ? 1 : 0.8);
  if (!n.up && !n.opened) one.y = 100;
  return one;
}
// Leaves the view alone if the card will be fully readable where it is, so chats can sit side by side.
function reveal(n) {
  const x = n.x + (n.w - n.to.w) / 2, y = n.y, X = cam.x + x * cam.k, Y = cam.y + y * cam.k;
  const fits = cam.k > 0.74 && n.o > 0.5 && X > 0 && Y > $("zoom").getBoundingClientRect().bottom && X + n.to.w * cam.k < room() && Y + n.to.h * cam.k < innerHeight - FOOT + 10;
  untouched = false;
  animate(fits ? { camera: null, pin: n } : { camera: frameOn([n]), pin: null });
}
function moved() { camTo = holding = null; untouched = false; hideSelection(); }
function zoomAt(k, x, y) {
  k = clampK(k); moved();
  cam.x = x - (x - cam.x) * k / cam.k; cam.y = y - (y - cam.y) * k / cam.k; cam.k = k; draw();
}
function zoomBy(f) {
  const k = clampK(cam.k * f), x = room() / 2, y = innerHeight / 2; untouched = false;
  animate({ camera: { k, x: x - (x - cam.x) * k / cam.k, y: y - (y - cam.y) * k / cam.k } });
}

/* ---------- state changes ---------- */

const steps = () => nodes.filter(n => n.turns.length).length;
function paint() {
  if (extraFor !== picked) { extra = []; extraFor = picked; }
  const also = new Set(selected()), line = new Set(also); for (let n = picked; n; n = n.up) line.add(n);
  for (const n of nodes) {
    const lit = line.has(n), dim = !!picked && !lit;
    n.el.classList.toggle("lit", lit); n.el.classList.toggle("dim", dim); n.el.classList.toggle("picked", n === picked || also.has(n));
    n.edge.setAttribute("class", (lit ? "lit" : dim ? "dim" : "") + (n.sub ? " sub" : ""));
    if (lit && n.up && n.edge !== edges.lastChild) edges.append(n.edge);   // lit lines go on top of shared stretches
    n.brief.querySelector(".ask")?.setAttribute("aria-pressed", n === picked);
    const c = under(n);
    n.foldBtn.hidden = !c; if (archived(n)) showMini(n);
    n.foldBtn.textContent = n.folded ? `+${c}` : "−";
    n.foldBtn.setAttribute("aria-label", n.folded ? `Show ${c} hidden` : "Hide what follows");
    n.chat?.querySelectorAll("mark").forEach(m => m.classList.toggle("on", line.has(byId(m.dataset.q))));
  }
  const total = steps();
  $("timeline").hidden = total < 2;
  $("step").max = total; $("step").value = step;
  $("count").textContent = `${grouped ? "Card" : "Chat"} ${step} of ${total}`;
  showShape(); showScore();
}

/* the score card: what the selected cards used, and with everything under them */

const short = n => n < 1000 ? String(n) : n < 99950 ? (n / 1000).toFixed(1).replace(".0", "") + "k" : n < 999500 ? Math.round(n / 1000) + "k" : (n / 1e6).toFixed(2).replace(/\.?0+$/, "") + "M";
function addUp(cards) {
  const all = { calls: 0, fresh: 0, read: 0, write: 0, out: 0, think: 0, cost: null, turns: 0, unknown: 0, unpriced: 0 };
  for (const n of cards) for (const t of n.turns) {
    const s = t.spent; all.turns++;
    if (!s) { if (t.status !== "running") all.unknown++; continue; }
    for (const k of ["calls", "fresh", "read", "write", "out", "think"]) all[k] += s[k] || 0;
    if (s.cost != null) all.cost += s.cost;
    else if (t.status !== "running" && !(n.sub && t.rewrite)) all.unpriced++;      // agents are priced with the chat that started them
  }
  return all;
}
// Keep the compact layout independent of the preference for a wide map.
const compactScore = () => room() < 1180 || innerHeight < 660;
const scoreKey = () => compactScore() ? "score-compact" : "score";
const scoreOpen = () => (store.get(scoreKey()) || (compactScore() ? "closed" : "open")) === "open";
function showScore() {
  const list = view === "map" ? selected() : [], box = $("score"); box.hidden = !list.length; if (!list.length) return;
  const more = [...new Set(list.flatMap(n => [n, ...below(n)]))].filter(n => n.turns.length), one = addUp(list), all = more.length > list.length && addUp(more);
  $("corner").classList.toggle("compact", compactScore());
  const open = scoreOpen(), total = s => s.fresh + s.read + s.write;
  $("score-top").setAttribute("aria-expanded", open); $("score-body").hidden = !open;
  $("score-top").querySelector("span").textContent = open ? `${list.length > 1 ? `${list.length} cards, ` : ""}${plural(one.turns, "turn")}` : `${short(total(one))} in, ${short(one.out)} out`;
  if (!open) return;
  // Contexts do not add up, since branches share their history. Of several cards the largest is shown.
  const end = list.map(n => n.turns.findLast(t => t.tokens)).filter(Boolean).sort((a, b) => b.tokens - a.tokens)[0], first = list.length === 1 && list[0].turns[0].spent?.first;
  const full = end?.window && Math.min(100, end.tokens / end.window * 100);
  const price = s => s.cost == null ? "–" : !s.cost && !s.unpriced && !s.unknown ? "$0" : (s.unpriced || s.unknown ? "over " : "") + (s.cost < 0.01 ? (s.unpriced || s.unknown ? "$0" : "under $0.01") : "$" + s.cost.toFixed(2));
  const row = (name, tip, value, sub) => `<tr${sub ? ' class="sub"' : ""} title="${esc(tip)}"><th scope="row">${name}</th><td>${value(one)}</td>${all ? `<td>${value(all)}</td>` : ""}</tr>`;
  const missing = (all || one).unknown;
  $("score-body").innerHTML = (end ? `<div class="context" title="How much the model had in front of it at the end of the last turn"><p><span>${list.length > 1 ? "Largest context" : "Context now"}</span><b>${short(end.tokens)}${end.window ? ` <small>of ${short(end.window)}</small>` : ""}</b></p>${full ? `<div class="meter"><i style="width:${full}%"></i></div>` : ""}${first ? `<p title="What the first turn on this card was given: instructions, tools, and everything said before it"><span>Fed in at the start</span><b>${short(first)}</b></p>` : ""}</div>` : "")
    + `<table>${all ? `<thead><tr><td></td><th scope="col">Selected</th><th scope="col" title="The selected cards and every branch and agent that follows from them">With ${more.length - list.length} under</th></tr></thead>` : ""}<tbody>`
    + row("Tokens in", "Everything sent to the model. Each call sends the whole context again, so this grows much faster than the context.", s => short(total(s)))
    + row("New", "Read for the first time", s => short(s.fresh + s.write), true) + row("From cache", "Sent before and remembered, which counts for about a tenth", s => short(s.read), true)
    + row("Tokens out", "Everything the model wrote: replies, tool calls and thinking", s => short(s.out)) + row("Thinking", "The part of it that was thinking", s => short(s.think), true)
    + row("Calls", "How often the model was called. Every round of tool use is another call.", s => s.calls.toLocaleString("en-US"))
    + row("At API prices", "What this costs with an API key. With a plan it is covered. Agents are counted with the chat that started them.", price)
    + `</tbody></table>${missing ? `<p class="gap">${plural(missing, "turn")} without a record, not counted</p>` : ""}`;
}
$("score-top").onclick = () => { store.set(scoreKey(), scoreOpen() ? "closed" : "open"); showScore(); };

function pick(n) { picked = n; paint(); }
function setOpen(n, on) {
  if (n.opened === on) return;
  n.opened = on;
  on ? openPanel(n) : closePanel(n);
  refresh(n);
  if (on) n.fresh = true;
}
// Scroll an opened chat to its latest exchange. Needs the panel at its final size.
function toLatest(n) {
  if (!n.fresh || !n.chat) return; n.fresh = false;
  const t = n.chat.lastElementChild; if (n.turns.length > 1 && t) n.chat.scrollTop = t.offsetTop - n.chat.offsetTop - 8;
}
function toggleOpen(n) {
  if (n.opened && !n.turns.length) return discard(n);
  setOpen(n, !n.opened);
  if (n.opened) picked = n;
  layout(); paint();
  if (n.opened) { reveal(n); toLatest(n); if (live && view === "map" && matchMedia("(hover:hover)").matches) n.input.focus({ preventScroll: true }); }
  else animate({ camera: null, pin: n });
}
// What Ctrl+Z takes back on each map. An entry is a function (redo) => whether it changed anything, or a promise of that.
// It changes only what is still as the edit left it, so later changes stay. One that no longer applies is dropped.
const mapHistory = new Map();
function rememberMapEdit(apply, map = mapId) {
  if (!mapHistory.has(map)) mapHistory.set(map, { undo: [], redo: [], edits: 0 });
  const history = mapHistory.get(map); history.edits++;
  history.undo.push(apply);
  if (history.undo.length > 100) history.undo.shift();
  history.redo.length = 0;
}
let replaying = Promise.resolve();                         // one at a time, in the order the keys were pressed
function replayMapEdit(redo) { const map = mapId; replaying = replaying.then(() => replayNext(map, redo)); }
async function replayNext(map, redo) {
  const history = mapHistory.get(map); if (!history) return;
  const from = redo ? history.redo : history.undo, to = redo ? history.undo : history.redo;
  while (from.length && map === mapId) {
    const apply = from.pop(), { edits } = history;
    try { if (await apply(redo)) { if (redo || edits === history.edits) to.push(apply); return; } }      // a new edit meanwhile leaves nothing to redo
    catch (e) {
      const lost = e instanceof TypeError; if (lost) from.push(apply);
      return notice(lost ? "Cannot reach the server. Is it still running?" : e.message);
    }
  }
}
// Changes boxes, as one step for Ctrl+Z. The server says what changed, and takes that back.
function editBox(...list) {
  const map = mapId, sent = Promise.all(list.map(data => api(`maps/${map}/box`, data)));
  let change = sent.then(all => all.map(r => r.change).filter(Boolean).reduce((a, c) => ({ turns: { ...a?.turns, ...c.turns }, boxes: { ...a?.boxes, ...c.boxes } }), null), () => null);
  rememberMapEdit(async () => {
    const last = await change; if (!last) return false;
    const { change: next } = await api(`maps/${map}/undo-box`, { change: last }); if (!next) return false;
    change = next; return true;
  });
  return sent.then(() => true, e => { notice(e instanceof TypeError ? "Cannot reach the server. Is it still running?" : e.message); return false; });
}
const cardStartingAt = id => nodes.find(n => n.turns[0]?.id === id);
function toggleFold(n) {
  const id = n.turns[0]?.id, folded = !n.folded;
  setFolded(n, folded);
  if (id) rememberMapEdit(redo => {
    const card = cardStartingAt(id), value = redo ? folded : !folded;
    if (!card || Boolean(card.folded) === value) return false;
    setFolded(card, value);
    return true;
  });
}
function setFolded(n, folded) {
  n.folded = folded;
  if (picked && !shown(picked)) picked = n;
  layout(); paint(); animate({ camera: null, pin: n });
}
function putAway(list, on) {
  for (const n of list) on ? archive.add(n.turns[0].id) : archive.delete(n.turns[0].id);
  store.set("archived:" + mapId, JSON.stringify([...archive]));
  list.forEach(refresh); picked = on ? null : list[0]; stop = on ? list[0] : null;
  layout(); paint(); untouched = false; animate({ camera: null, pin: standIn(list[0]) });
}
function archiveCards(list, on) {
  const changed = list.filter(n => n.turns.length && archived(n) !== on);
  if (!changed.length) return;
  const ids = changed.map(n => n.turns[0].id);
  putAway(changed, on);
  rememberMapEdit(redo => {
    const cards = ids.map(cardStartingAt), value = redo ? on : !on;
    if (cards.some(n => !n || archived(n) === value)) return false;
    putAway(cards, value);
    return true;
  });
}
function setStep(s) {
  step = Math.min(steps(), Math.max(1, s));
  const n = nodes[step - 1];
  for (let a = n?.up; a; a = a.up) a.folded = false;
  if (picked && !shown(picked)) picked = null;
  layout(); paint(); animate({ camera: home(n && standIn(n)), pin: null }); untouched = true;
}
function unhide(n) { for (let a = n.up; a; a = a.up) a.folded = false; if (order(n) > step) step = order(n); }
function goTo(n) {
  if (view === "read") return setFocus(n);
  const away = []; for (let a = n; a; a = a.up) if (archived(a)) away.push(a);
  if (away.length) putAway(away, false);                    // going to a chat brings it back
  if (boxFor(n)?.small) minimize(boxFor(n), false);
  unhide(n); setOpen(n, true); picked = n; layout(); paint(); reveal(n); toLatest(n); look();
}
// Open the chat a quote came from, scrolled to the passage, with both cards in view.
function showSource(n, turnId) {
  const inside = turnId && n.turns[0]?.id !== turnId;       // quote of an earlier reply in the same chat
  const src = inside ? n : n.up; if (!src) return;
  if (view === "read") {
    const m = inside ? $("column").querySelector(`[data-turn="${n.turns[n.turns.findIndex(t => t.id === turnId) - 1].id}"] mark[data-q=""]`) : $("column").querySelector(`mark[data-q="${n.id}"]`);
    (m || $("column").querySelector(`[data-turn="${n.from}"]`))?.scrollIntoView({ block: "center", behavior: calm.matches ? "auto" : "smooth" }); return;
  }
  if (boxFor(src)?.small) minimize(boxFor(src), false);
  setOpen(src, true); picked = n; layout(); paint(); untouched = false;
  if (!inside) { const both = frameOn([src, n]); animate({ camera: both.k > 0.6 ? both : frameOn([src]), pin: null }); }
  src.fresh = false;
  const next = inside && src.turns[src.turns.findIndex(t => t.id === turnId) - 1]?.id;
  const box = src.chat.querySelector(`[data-turn="${inside ? next : n.from}"]`);
  const m = inside ? box?.querySelector('mark[data-q=""]') : src.chat.querySelector(`mark[data-q="${n.id}"]`);
  (m || box)?.scrollIntoView({ block: "center", inline: "nearest" }); stage.scrollTo(0, 0);
}

// Takes the person to a turn, or a box, that the guide found. It may be on another map, which has to load first.
let going = null;
function goToNote(id) {
  const x = Notes.find(id), a = x && Notes.anchor(x); if (!x) return;
  if (view === "read") setView("map");
  if (a?.turns) {                                            // what hides the chat it lies next to hides the note too
    const away = []; for (let n = a; n; n = n.up) if (archived(n)) away.push(n);
    if (away.length) putAway(away, false);
    unhide(a); if (boxFor(a)?.small) minimize(boxFor(a), false);
  }
  layout(); paint(); untouched = false; animate({ camera: frameOn([Notes.target(x)]), pin: null }); Notes.call(x);
}
function arrive() {
  const to = going; if (!to || to.map !== mapId) return; going = null;
  if (Guide.covers()) Guide.open(false);
  const at = document.activeElement, back = () => { if (Guide.holds(at)) at.focus({ preventScroll: true }); };
  if (to.box) {
    const b = boxes.find(b => b.id === to.box);
    if (b?.turnsOnly && !inBox(b).length) to.turn = nodes.flatMap(n => n.turns).find(t => t.box === b.id)?.id;
    else { if (b) goToBox(b); return back(); }
  }
  if (to.note) { goToNote(to.note); return back(); }
  const n = to.turn && byTurn(to.turn); if (!n) return back();
  goTo(n); n.fresh = false; back();
  if (to.plain && to.turn === last(n).id) {
    const scroller = view === "read" ? $("flow") : n.chat;
    if (scroller) {
      scroller.scrollTop = scroller.scrollHeight;
      // Branch links can fill the space below a running reply in short windows.
      const activity = scroller.querySelector(`[data-turn="${to.turn}"] .wait.on`);
      if (activity) {
        const top = view === "read" ? $("top").getBoundingClientRect().bottom + 8 : scroller.getBoundingClientRect().top;
        const scale = view === "read" ? 1 : scroller.getBoundingClientRect().height / scroller.offsetHeight;
        if (scale > 0) scroller.scrollTop += Math.min(0, activity.getBoundingClientRect().top - top) / scale;
      }
    }
    return;
  }
  const el = (view === "read" ? $("column") : n.chat)?.querySelector(`[data-turn="${to.turn}"]`); if (!el) return;
  for (const box of to.quote ? [el.querySelector(".reply"), el.querySelector(".you")] : []) if (!el.querySelector("mark[data-found]")) Text.mark(box, to.quote.replace(/\*\*|`/g, ""), { found: "" });
  const marks = [...el.querySelectorAll("mark[data-found]")];
  (marks[0] || el).scrollIntoView({ block: marks.length ? "center" : "start" }); stage.scrollTo(0, 0); el.classList.toggle("found", !marks.length);
  setTimeout(() => { el.classList.remove("found"); for (const m of marks) { const up = m.parentNode; m.replaceWith(...m.childNodes); up?.normalize(); } }, 6000);
}

/* ---------- chats at work and not looked at yet, on every map ---------- */

let chatsNow = [];
const GROUPS = [["needs", "Waiting for you", ["needs"]], ["working", "Running", ["working"]], ["done", "Finished, not viewed", ["done", "failed"]]];
const inGroup = states => chatsNow.filter(c => states.includes(c.state));
function showChats(list) {
  chatsNow = list; $("status").hidden = false;
  const [needs, working, ended] = GROUPS.map(g => inGroup(g[2]).length);
  const html = (needs ? `<span data-state="needs"><i></i>${needs} waiting</span>` : "") + `<span data-state="${working ? "working" : ""}"><i></i>${working} running</span><span data-state="${ended ? "done" : ""}"><i></i>${ended} unviewed</span>`;
  if ($("status-top").dataset.now !== html) { $("status-top").innerHTML = html; $("status-top").dataset.now = html; }
  document.body.style.setProperty("--status", $("status-top").offsetWidth + "px");
  if (!$("status-list").hidden) listChats();
}
function listChats() {
  const box = $("status-list"), at = box.contains(document.activeElement) ? document.activeElement.dataset.turn || "" : null, y = box.scrollTop;
  box.innerHTML = GROUPS.map(([kind, label, states]) => {
    const list = inGroup(states); if (!list.length) return "";
    return `<section><div><h2>${label}</h2>${kind === "done" ? `<button class="link" data-all>Mark all as viewed</button>` : ""}</div>` + list.map(c => {
      const more = [c.state === "failed" && "Failed", c.map !== mapId && c.on, c.latest].filter(Boolean).join(" · ");
      return `<button class="to" data-turn="${esc(c.turn)}" data-state="${c.state}"><i></i><b>${esc(c.title)}</b>${more ? `<span>${esc(more)}</span>` : ""}</button>`;
    }).join("") + "</section>";
  }).join("") || "<p>No chat is running, and you have seen every reply.</p>";
  if (live) {
    const phone = document.createElement("button");
    phone.className = "link";
    phone.textContent = location.protocol === "https:" ? "Phone notifications" : "Use on phone…";
    phone.onclick = () => { openStatus(false); window.openPhonePanel(api); };
    box.append(phone);
  }
  box.scrollTop = y;
  if (at !== null) ([...box.querySelectorAll(".to")].find(b => b.dataset.turn === at) || box.querySelector(".to") || $("status-top")).focus({ preventScroll: true });
}
function openStatus(on) { $("status-list").hidden = !on; $("status-top").setAttribute("aria-expanded", on); if (on) { hideSelection(); listChats(); } }
const viewed = list => { for (const map of new Set(list.map(c => c.map))) api(`maps/${map}/seen`, { turns: list.filter(c => c.map === map).map(c => c.turn) }).catch(e => notice(e instanceof TypeError ? "Cannot reach the server. Is it still running?" : e.message)); };
$("status-top").onclick = () => openStatus($("status-list").hidden);
$("status-list").onclick = e => {
  if (e.target.closest("[data-all]")) return viewed(inGroup(["done", "failed"]));
  const c = chatsNow.find(c => c.turn === e.target.closest(".to")?.dataset.turn); if (!c) return;
  openStatus(false); if (c.state === "done" || c.state === "failed") viewed([c]);
  onEvent.guideGo({ map: c.map, turn: c.turn, plain: true });
};
addEventListener("pointerdown", e => { if (!$("status-list").hidden && !$("status").contains(e.target)) openStatus(false); }, true);

/* ---------- talking to the server ---------- */

let noticeTimer = 0;
function notice(text) {
  $("notice").textContent = text; $("notice").hidden = false;
  clearTimeout(noticeTimer); noticeTimer = setTimeout(() => $("notice").hidden = true, 6000);
}
async function api(url, data) {
  const res = await fetch("/api/" + url, data ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) } : {});
  const out = await res.json();
  if (!res.ok) throw Object.assign(new Error(out.error), out);
  return out;
}
const post = (action, data) => api(`maps/${mapId}/${action}`, data).then(() => true, e => {
  notice(e instanceof TypeError ? "Cannot reach the server. Is it still running?" : e.message); return false;
});

async function submit(n) {
  const prompt = (n.text || "").trim(), files = n.files || []; if ((!prompt && !files.length) || n.sending) return;
  n.sending = true;
  let stray = null;                                        // the folder is gone or on another branch, so the person has to choose
  const added = await Promise.all(files.map(f => f.done));
  if (!nodes.includes(n)) { n.sending = false; n = byTurn(last(n)?.id) || byId(n.id); if (!n) return; n.sending = true; }
  if (added.includes(false)) { n.sending = false; return; }      // the person was told, and may want to try again first
  // A card for an earlier turn of a split chat cannot carry the chat on, so replying there starts a branch.
  const where = n.more ? { node: newId(), parent: realId(n), from: last(n).id, quote: null }
    : { node: realId(n), parent: n.up ? realId(n.up) : null, from: n.from, quote: n.turns.length ? null : n.quote, ...(n.with && !n.turns.length ? { with: n.with, brief: !!n.sums } : {}) };
  const place = placeOf(n), said = homePlace.git && !busy(n) ? { branch: place.branch || "" } : {};
  const ok = await api(`maps/${mapId}/prompt`, { ...where, prompt, files: files.map(f => f.id), ...settings(n), ...said, ...(n.place ? { folder: n.place.folder } : {}) }).then(() => true, e => {
    if (e.gone || e.now) stray = e; else notice(e instanceof TypeError ? "Cannot reach the server. Is it still running?" : e.message);
    return false;
  });
  n.sending = false;
  if (!nodes.includes(n)) n = byTurn(last(n)?.id) || byId(n.id) || n;   // split cards are rebuilt while the prompt is sent
  if (stray && nodes.includes(n)) { n.place = null; return showPlaces(n, stray); }
  if (ok && n.place) { n.place = null; fillForms(n); }
  if (ok && files.length) { n.files = (n.files || []).filter(f => !files.includes(f)); showChips(n); }
  if (ok && (n.text || "").trim() === prompt) { n.text = ""; for (const f of forms(n)) f.querySelector("textarea").value = ""; }
}

function branch(n, turnId, quote = null) {
  if (n.turns.find(t => t.id === turnId)?.status === "running") return notice("Wait for that reply to finish first.");
  const old = nodes.find(d => !d.turns.length && d.up === n && !d.text && !d.files?.length);
  if (old) dropNode(old);
  const d = addNode({ id: newId(), parent: n.id, from: turnId, quote, turns: [] });
  n.folded = false;
  setOpen(d, view === "map"); if (!d.opened) refresh(d);
  picked = d; layout(); paint();
  if (view === "read") { animate({ instant: true }); return setFocus(d); }
  const both = frameOn([n, d]);
  untouched = false; animate({ camera: both.k > 0.74 ? both : frameOn([d]), pin: null });
  d.input.focus({ preventScroll: true });
}
function discard(n) {
  const up = n.up; dropNode(n); if (!up) return listMaps();
  if (focus === n) focus = up;
  picked = up; layout(); paint(); animate({ camera: null, pin: up });
  if (view === "read") setFocus(up);
}

// A picture or page got its size after it was drawn, so the card it is on may need to grow.
document.addEventListener("grown", e => {
  const n = byId(e.target.closest(".node")?.dataset.id); if (!n?.opened) return;
  const was = n.fh, at = n.chat.scrollTop; measure(n); n.chat.scrollTop = at; if (was !== n.fh) { layout(); animate(); }
});

let dirty = new Map(), dirtyTimer = 0;
const inTrail = n => { for (let a = focus; a; a = starts(a) ? null : a.up) if (a === n) return true; return false; };
// Streamed text arrives faster than it is worth redrawing.
function touch(n, t) {
  dirty.set(n, t);
  dirtyTimer ||= setTimeout(() => {
    dirtyTimer = 0; let resized = false;
    for (const [n, old] of dirty) {
      const t = n.turns.find(t => t.id === old.id); if (!nodes.includes(n) || !t) continue;   // it may have been replaced since
      const stick = n.chat && atEnd(n.chat), at = n.chat?.scrollTop, was = n.fh, low = flowEnd();
      drawTurn(n, t); refresh(n); if (starts(n) && n.up) drawTurn(n.up, n.up.turns.find(t => t.id === n.from));
      if (n.chat) n.chat.scrollTop = stick ? 1e9 : at;
      if (low && n === focus) $("flow").scrollTop = 1e9;
      resized ||= was !== n.fh;
    }
    dirty = new Map();
    if (resized) { layout(); animate(); }
  }, 100);
}

const cardOf = (node, turn) => grouped ? byTurn(turn) : byId(node);
const onEvent = {
  map(e) { mapRenamed(e.map.id, e.map.title); homePlace = e.home || homePlace; load({ ...e.map, boxes: e.map.boxes || [], notes: e.map.notes || [] }); showUsage(e.usage); Guide.on.guide({ turns: e.guide || [] }); everyChat = { text: e.context || "", files: e.contextFiles || [] }; mapChat = { text: e.map.context || "", files: e.map.contextFiles || [] }; showContext(); showChats(e.chats || []); arrive(); },
  chats(e) { showChats(e.chats); },
  context({ text, files }) { everyChat = { text, files }; showContext(); },
  mapContext({ text, files }) { mapChat = { text, files }; showContext(); },
  ...Guide.on, ...Notes.on,
  guideGo(e) {
    going = e; if (e.map === mapId) return arrive();
    if ([...$("maps").options].some(o => o.value === e.map)) openMap(e.map); else listMaps(e.map).catch(() => {});      // made in another window
  },
  boxes({ boxes: list, inside }) {
    for (const n of nodes) for (const t of n.turns) t.box = inside[t.id] || null;
    fillBoxes(list);
    for (const el of document.querySelectorAll(".turn[data-turn]")) {
      const n = byTurn(el.dataset.turn), t = n?.turns.find(t => t.id === el.dataset.turn);
      if (t) fillTurn(el, n, t);
    }
    if (picked && !shown(picked)) picked = null;
    layout(); paint(); animate();
    const b = boxes.find(b => b.id === naming); if (b) { naming = null; b.name.focus({ preventScroll: true }); }
  },
  usage(e) { showUsage(e.usage); },
  title(e) { mapRenamed(mapId, e.title); },
  mapRenamed(e) { mapRenamed(e.map, e.title); },
  mapGone(e) { mapGone(e.map); },
  node({ node }) {
    if (grouped) return regroup(raw => { const i = raw.findIndex(c => c.id === node.id); if (i >= 0) raw.splice(i, 1); raw.push({ ...node, turns: [] }); });
    let n = byId(node.id);
    const end = step >= steps();
    if (n) { nodes = nodes.filter(x => x !== n); nodes.push(n); Object.assign(n, { turns: [], quote: null, with: null }); if (n.chat) n.chat.innerHTML = ""; if (n === focus) $("column").querySelector(".fresh")?.remove(); }
    else n = addNode({ ...node, turns: [] });
    n.isNew = end; n.known = true; if (!n.opened) refresh(n);
  },
  turn({ node, turn }) {
    if (grouped) return regroup(raw => { const c = raw.find(c => c.id === node); if (!c) return false; const i = c.turns.findIndex(t => t.id === turn.id); if (i < 0) c.turns.push(turn); else c.turns[i] = turn; });
    const n = byId(node); if (!n) return;
    const i = n.turns.findIndex(t => t.id === turn.id), added = i < 0;
    if (added) n.turns.push(turn); else n.turns[i] = turn;
    if (n.turns.length > 1 && treeOf(turn) !== treeOf(n.turns.at(-2))) return regroupNow();
    if (n.isNew) { n.isNew = false; step = steps(); if (n.up?.chat) { const y = n.up.chat.scrollTop; drawTurn(n.up, n.up.turns.find(t => t.id === n.from)); n.up.chat.scrollTop = y; } }
    const low = flowEnd();
    const stick = n.chat && (added || atEnd(n.chat)), y = n.chat?.scrollTop;
    if (added && n.turns.length > 1) drawTurn(n, n.turns.at(-2));
    drawTurn(n, turn); refresh(n); layout(); paint(); animate();
    if (n.chat) n.chat.scrollTop = stick ? 1e9 : y;
    if (starts(n) && n.up) drawTurn(n.up, n.up.turns.find(t => t.id === n.from));
    if (inTrail(n)) drawReader();
    if (n === focus && (added || low)) $("flow").scrollTop = 1e9;
    showWaiting(); look();
  },
  place({ node, turn, place }) {
    const t = byTurn(turn)?.turns.find(t => t.id === turn); if (!t) return;
    const moved = treeOf(t) !== treeOf({ place }); t.place = place;
    if (moved) return regroupNow();
    const n = byTurn(turn); drawTurn(n, t); for (const k of nodes) fillForms(k); draw();
  },
  delta({ node, turn, text }) { const n = cardOf(node, turn), t = n?.turns.find(t => t.id === turn); if (t) { t.reply += text; touch(n, t); } },
  tool({ node, turn, tool }) {
    const n = cardOf(node, turn), t = n?.turns.find(t => t.id === turn); if (!t) return;
    const i = t.tools.findIndex(x => x.id === tool.id); i < 0 ? t.tools.push(tool) : t.tools[i] = tool; touch(n, t);
  },
  spent({ turn, tokens, window, spent }) {
    const n = byTurn(turn), t = n?.turns.find(t => t.id === turn); if (!t) return;
    Object.assign(t, { tokens, window, spent }); fillForms(n); showScore();
  },
  spents({ spent }) { for (const n of nodes) for (const t of n.turns) if (spent[t.id]) t.spent = spent[t.id]; showScore(); },
  shown({ node, turn, shown }) { const n = cardOf(node, turn), t = n?.turns.find(t => t.id === turn); if (t) { t.shown = shown; touch(n, t); } },
  asks({ node, turn, asks }) { const n = cardOf(node, turn), t = n?.turns.find(t => t.id === turn); if (t) { t.asks = asks; touch(n, t); showWaiting(); } },
  color({ turns, color }) { for (const n of nodes) { for (const t of n.turns) if (turns.includes(t.id)) t.color = color; showColor(n); } showSwatch(selected()); },
  name({ turn, name }) { nameIs(turn, name); },
  seen({ turns }) { for (const n of nodes) { for (const t of n.turns) if (turns.includes(t.id)) t.unseen = false; showState(n); } },
  marks({ turn, marks }) { const n = byTurn(turn), t = n?.turns.find(t => t.id === turn); if (t) { t.marks = marks; drawTurn(n, t); paint(); } },
  mode({ node, mode }) { for (const n of nodes) if (realId(n) === node) { settings(n).mode = mode; fillForms(n); } },
  gone({ ids }) {
    if (grouped) return regroup(raw => { const g = new Set(ids); raw.splice(0, raw.length, ...raw.filter(c => !g.has(c.id))); });
    const gone = new Set(ids), up = byId(ids[0])?.up, from = byId(ids[0])?.from;
    for (const n of [...nodes]) if (gone.has(n.id) || (!n.turns.length && gone.has(n.parent))) dropNode(n);
    if (!nodes.length) return listMaps();
    step = Math.min(step, steps());
    if (up?.chat) drawTurn(up, up.turns.find(t => t.id === from));
    if (!nodes.includes(focus)) focus = up || nodes[0];
    layout(); paint(); animate({ camera: null, pin: up }); drawReader(); showWaiting();
  },
};
function showUsage(u) {
  const line = (name, x) => { const list = x ? [["5 hours", x.hours], ["week", x.week]].filter(([, v]) => v != null).map(([of, v]) => `${Math.round(v * 100)}% of ${of}`) : []; return list.length ? `${name} ${list.join(", ")}` : ""; };
  const list = [line("Claude plan", u?.claude), line("ChatGPT plan", u?.codex)].filter(Boolean); if (!list.length) return; usageText = list.join(" ·\n");   // the line break only counts in a narrow window
  $("usage").hidden = false; $("usage").innerHTML = list.map(s => `<span>${esc(s)}</span>`).join("");
  if (focus) fillForms(focus);
}

// Draw a map from scratch. After a reconnect or a regroup, keep what the person had open and typed. Cards are
// matched by the latest turn they show, so this also carries over when cards are split or joined.
// `smooth` starts cards where they were and moves them to their new places.
// What was typed on other maps and not sent waits in `away` until the person comes back to them.
const away = new Map(), gone = new Set();                  // map id -> { kept, drafts }, and the maps that were deleted
function load(map, smooth = false) {
  const same = mapId === map.id && nodes.length; let drafts = [];
  let kept = nodes.length ? nodes.map(n => ({ id: n.id, turn: last(n)?.id, opened: n.opened, folded: n.folded, text: n.text, files: n.files, set: n.set, place: n.place, at: { x: n.x, y: n.y, w: n.w, h: n.h, o: n.o, e: n.e, wasIn: n.wasIn } })) : [];
  for (const n of nodes) if (!n.turns.length && !n.known) drafts.push({ id: n.id, parent: n.parent, from: n.from, quote: n.quote, turns: [], with: n.with, sums: n.sums, adds: n.adds });
  if (!same) {
    if (live && mapId && !gone.has(mapId) && kept.some(k => k.text?.trim() || k.files?.length)) away.set(mapId, { kept, drafts });
    ({ kept, drafts } = away.get(map.id) || { kept: [], drafts: [] }); away.delete(map.id);
  }
  const mark = n => n && { id: n.id, turn: last(n)?.id };
  const pickedWas = same ? mark(picked) : null, extraWas = same ? selected().map(mark) : [], focusWas = same ? mark(focus) : { id: store.get("focus"), turn: store.get("focus-turn") }, flowAt = $("flow").scrollTop;
  for (const n of [...nodes]) dropNode(n);
  if (mapId !== map.id) { try { links = new Map(JSON.parse(store.get("cards:" + map.id)) || []); } catch { links = new Map(); }
    try { archive = new Set(JSON.parse(store.get("archived:" + map.id)) || []); } catch { archive = new Set(); } }
  if (map.boxes || !same) fillBoxes(map.boxes || []);
  mapId = map.id; if (live && map.notes) Notes.fill(map.notes); picked = null; folder = map.folder || "";
  raw = map.nodes; where = indexOf(raw); grouped = [...links.keys()].some(id => where.has(id)) || raw.some(c => c.turns.some((t, i) => i && apart(t.id)));
  for (const n of cards(map.nodes)) addNode(n, { known: true });
  for (const d of drafts) { if (d.from) d.parent = byTurn(d.from)?.id ?? d.parent; if (!byId(d.id) && (!d.parent || byId(d.parent))) addNode(d); }
  if (!nodes.length) { addNode({ id: newId(), parent: null, from: null, turns: [] }); }
  const find = k => k && ((k.turn && byTurn(k.turn)) || byId(k.id));
  step = steps();
  for (const n of nodes) n.text = "";
  for (const k of kept) {
    const n = find(k), spot = byId(k.id) || n;
    if (n) { n.text ||= k.text || ""; if (k.files?.length) n.files = [...n.files || [], ...k.files]; n.set ||= k.set; n.place ||= k.place; n.folded ||= k.folded; n.reopen ||= k.opened; }
    if (smooth && spot && !spot.placed) { spot.placed = true; Object.assign(spot, k.at); }
  }
  for (const n of nodes) { const o = n.reopen; delete n.reopen; delete n.placed; if (o) setOpen(n, true); else refresh(n); }
  picked = extraFor = find(pickedWas) || null; extra = [...new Set(extraWas.map(find))].filter(n => n && n !== picked);
  layout(); paint(); animate({ camera: same ? null : home(nodes[0]), pin: null, instant: !smooth });
  for (const n of nodes) toLatest(n);
  untouched = !same || untouched;
  const latest = nodes.filter(n => !n.sub).reduce((a, n) => (last(n)?.at || 0) >= (last(a)?.at || 0) ? n : a);
  const sel = [picked, extra];
  setFocus((going?.map === map.id && going.turn && byTurn(going.turn)) || find(focusWas) || latest);   // on the way to a chat, no other counts as seen
  if (same && view === "map") { [picked, extra] = sel; extraFor = picked; }   // reading focus and map selection differ
  if (same) $("flow").scrollTop = flowAt; else loadCatalog();
  if (startsOnMap) { startsOnMap = false; setView("map"); } else if (view === "map") paint();
}

let stream = null, startsOnMap = false;                    // startsOnMap = a pane that opens on the map, at the chat it was on
const PAGE_ID = newId();                                    // so the guide moves the window that asked, and no other
function openMap(id) {
  stream?.close(); store.set("map", id); catalog = codex = null;
  $("maps").value = id; $("manage-maps").disabled = !$("maps").value; namePane();
  const take = d => onEvent[d.type]?.(d);
  if (pane) { stream = pane.listen(PAGE_ID, { map: id }, take, () => listMaps().catch(e => notice(e.message))); return; }
  stream = new EventSource(`/api/maps/${id}/events?page=${PAGE_ID}`);
  stream.onmessage = e => take(JSON.parse(e.data));
}
const namePane = () => pane?.named($("maps").selectedOptions[0]?.textContent || "");
/* agents, commands, models and MCP servers that Claude Code and Codex have in this folder */

async function loadCatalog(fresh) {
  if (!live) return; const id = mapId;
  const show = () => { Guide.refreshModels(); for (const n of nodes) fillForms(n); if ($("options").open) fillOptions(); };
  const load = async (query, take) => {
    try { const c = await api(`maps/${id}/catalog?${query}${fresh ? "&fresh" : ""}`); if (id === mapId) { take(c); show(); } }
    catch (e) { if (id === mapId) notice(e instanceof TypeError ? "Cannot reach the server. Is it still running?" : e.message); }
  };
  await Promise.all([load("", c => catalog = c), load("engine=codex", c => { if (c.models && c.keys) codex = c; })]);
}
let optionsFor = null;
const STATUS = { connected: "Connected", failed: "Could not connect", "needs-auth": "Needs you to sign in: run claude, then /mcp", pending: "Still connecting", disabled: "Turned off" };
function fillOptions() {
  const set = settings(optionsFor), efforts = effortsOf(set.model), gpt = isGPT(set.model), local = isLocal(set.model), from = gpt ? codex : catalog, groups = modelGroups();
  const known = groups.some(g => g[1].some(([v]) => v === set.model));
  $("o-model").innerHTML = (known ? "" : options([[set.model, modelName(set.model)]], set.model)) + groups.map(([name, list]) => `<optgroup label="${esc(name)}">${list.map(([v, t]) => `<option value="${esc(v)}"${v === set.model ? " selected" : ""}>${esc(t)}</option>`).join("")}</optgroup>`).join("");
  $("o-note").textContent = [codex?.error || (codex && !codex.signedIn && !local ? "To use your ChatGPT plan, run \"codex login\" in a terminal, then press Refresh." : ""), /^(claude-api|openai)$/.test(parts(set.model).via) ? "This chat is billed to your API key and not to a plan." : "", local ? localNote(set.model) : "", gpt ? (local && LOCAL_MODES[set.mode]) || CODEX_MODES[set.mode] : "", set.effort === "persistent" ? "Persistent can work for hours on one prompt and uses much more of your plan." : ""].filter(Boolean).join(" "); $("o-note").hidden = !$("o-note").textContent; $("o-mode").innerHTML = options(modes.filter(m => !local || m !== "auto").map(m => [m, MODES[m]]), set.mode);
  $("o-agent").disabled = gpt; $("o-agent").innerHTML = options([["", gpt ? "Codex" : "Claude"], ...(!gpt && catalog?.agents || []).filter(a => a.name !== "claude").map(a => [a.name, a.name])], set.agent);
  $("o-agent").title = catalog?.agents.find(a => a.name === set.agent)?.description || "";
  $("o-effort").innerHTML = options([["", "Default"], ...efforts.map(e => [e, e])], set.effort);
  $("o-toolset").options[0].textContent = `Everything set up in ${gpt ? "Codex" : "Claude Code"}`; $("o-toolset").value = set.toolset; showKeys();
  $("o-context").checked = set.context;
  $("o-context-why").textContent = `${set.context ? "This chat gets what you wrote under Context." : `This chat gets nothing new from Context.${before(optionsFor)?.knows ? " What it already got stays in its history." : ""}`} Also used for new chats with ${bareName(set.model)}.`;
  $("servers-of").textContent = `MCP servers in ${gpt ? "Codex" : "Claude Code"}`; $("servers-why").hidden = gpt; $("servers-why-codex").hidden = !gpt;
  const started = nodes.some(n => n.turns.length); $("o-folder").disabled = $("o-set").disabled = document.querySelector("[data-for=o-folder]").disabled = started;
  if (document.activeElement !== $("o-folder")) $("o-folder").value = folder;
  $("o-folder").title = started ? "The folder is fixed once a chat has started" : "";
  $("servers").innerHTML = !from ? "<li>Checking…</li>" : from.servers.filter(x => !local || x.name !== "ChatGPT apps").sort((a, b) => (b.status === "connected") - (a.status === "connected")).map(x => `<li><b>${esc(x.name)}</b> <span class="${["connected", "disabled"].includes(x.status) ? "" : "bad"}">${esc(x.status === "connected" ? plural(x.tools, "tool") : (gpt && x.status === "needs-auth" ? `Needs you to sign in: codex mcp login ${x.name}` : STATUS[x.status]) || x.status)}</span></li>`).join("") || "<li>None set up for this folder.</li>";
}
const CODEX_MODES = { default: "Codex looks around freely. It asks before it edits files, runs a command that changes something, or goes online.", acceptEdits: "Codex edits files and runs commands in this folder without asking. It asks before it goes outside the folder or online.",
  plan: "Codex looks around and writes a plan. To carry it out, change this and tell it to go ahead.", auto: "As with Accept edits, but a second OpenAI model answers most requests in your place.", bypassPermissions: "Codex can run anything on this computer without asking." };
const LOCAL_MODES = { default: "It asks before each command, except those that only read, such as ls and cat." };
function localNote(m) {
  if (!codex?.ollama) return "";
  const { running, without } = codex.ollama, x = inCodex(m), out = without.length ? `Not listed, because they cannot use tools: ${without.join(", ")}.` : "";
  return [!running ? "Ollama is not running. Open the Ollama app, then press Refresh." : !x ? "Ollama does not have this model any more." : x.cloud ? "This model runs on Ollama's servers." : "This model runs in Ollama. It costs nothing and uses none of your plans.", out].filter(Boolean).join(" ");
}
const KEYS = { anthropic: "Anthropic", openai: "OpenAI" };
function showKeys() {
  const box = $("keys"), now = JSON.stringify([codex?.keys, codex?.canKeep]); if (box.dataset.now === now) return; box.dataset.now = now;      // redrawn only on a change, so a half-typed key stays
  box.innerHTML = !codex ? "" : !codex.canKeep ? "<p>API keys need the Mac's keychain, so they only work on a Mac.</p>" : Object.entries(KEYS).map(([k, name]) => codex.keys[k]
    ? `<div><b>${name}</b><span>Ends in ${esc(codex.keys[k].ends)}</span><button class="plain" data-remove="${k}">Remove</button></div>`
    : `<form data-key="${k}"><label for="key-${k}">${name}</label><input id="key-${k}" class="other" type="password" autocomplete="off" spellcheck="false" placeholder="Paste a key"><button class="plain">Add</button></form>`).join("");
}
async function setKey(service, data, button) {
  button.disabled = true;
  try { codex.keys = (await api("keys", { service, ...data })).keys; notice(data.remove ? `Removed the ${KEYS[service]} key.` : `Saved. ${KEYS[service]} models with this key are now in the model list.`); fillOptions(); loadCatalog(); }
  catch (e) { notice(e instanceof TypeError ? "Cannot reach the server. Is it still running?" : e.message); button.disabled = false; }
}
$("keys").addEventListener("submit", e => { e.preventDefault(); const key = e.target.querySelector("input").value.trim(); if (key) setKey(e.target.dataset.key, { key }, e.target.querySelector("button")); });
$("keys").onclick = e => { const b = e.target.closest("[data-remove]"); if (b) setKey(b.dataset.remove, { remove: true }, b); };
function showOptions(n) { optionsFor = n; fillOptions(); $("options").showModal(); }
$("options").querySelector("form").onsubmit = async e => {
  e.preventDefault(); if ($("o-set").disabled || $("o-folder").value === folder) return;
  try { const r = await api(`maps/${mapId}/folder`, { folder: $("o-folder").value }); folder = r.folder; homePlace = r.home; for (const n of nodes) n.place = null; catalog = codex = null; fillOptions(); fillForms(optionsFor); loadCatalog(); } catch (err) { notice(err.message); }
};
// The desktop app can open the system's own window for choosing a folder.
for (const b of document.querySelectorAll(".choose[data-for]")) b.onclick = async () => {
  const field = $(b.dataset.for);
  try { const { folder: to } = await api("pick", { from: field.value }); if (to) { field.value = to; if (field.id === "o-folder") $("options").querySelector("form").requestSubmit(); } } catch (e) { notice(e.message); }
};
$("o-context").onchange = e => { change(optionsFor, "context", e.target.checked); fillOptions(); };
for (const k of SETTINGS) $("o-" + k).onchange = e => { change(optionsFor, k, e.target.value); fillOptions(); };
$("options-close").onclick = () => $("options").close();
$("o-fresh").onclick = () => { catalog = codex = null; fillOptions(); loadCatalog(true); };

async function newMap(onlyIfEmpty = false) {
  try { const m = await api("maps", { onlyIfEmpty }); await listMaps(m.id); } catch { notice("Cannot reach the server. Is it still running?"); }
}
function fillMaps({ maps, folders = [] }) {
  const now = $("maps").value, options = list => list.map(m => `<option value="${esc(m.id)}">${esc(m.title)}</option>`).join("");
  const parts = [["Starred", maps.filter(m => m.star)], ...folders.map(f => [f.name, maps.filter(m => !m.star && m.group === f.id)]), ["Maps", maps.filter(m => !m.star && !m.group)]].filter(([, list]) => list.length);
  $("maps").innerHTML = parts.length < 2 ? options(maps) : parts.map(([name, list]) => `<optgroup label="${esc(name)}">${options(list)}</optgroup>`).join(""); $("maps").value = now;
}
async function listMaps(want) {
  const info = await api("maps");
  if (!info.maps.length) return newMap(true);
  fillMaps(info); pane?.tell("maps", info);          // another pane may not have heard of a new map yet
  const id = [want, store.get("map")].find(i => info.maps.some(m => m.id === i)) || info.maps[0].id;
  modes = info.modes; showUsage(info.usage); for (const b of document.querySelectorAll(".choose")) b.hidden = !info.picks; $("bring").hidden = !info.picks; openMap(id);
}
$("maps").onchange = e => openMap(e.target.value);
$("new").onclick = () => newMap();

const mapSettings = $("map-settings");
let editingMap = null, mapSettingsBusy = false;
const mapOption = id => [...$("maps").options].find(o => o.value === id);
function mapRenamed(id, title) {
  const option = mapOption(id);
  if (option) option.textContent = title;
  namePane();
}
function mapGone(id) {
  away.delete(id); gone.add(id);
  const option = mapOption(id);
  if (!option && mapId !== id) return;
  const open = $("maps").value === id || mapId === id;
  option?.remove();
  if (mapSettings.open && editingMap === id) mapSettings.close();
  if (!open) return;
  stream?.close();
  $("manage-maps").disabled = true;
  listMaps().catch(e => notice(e.message));
}
function showMapDelete(show) {
  $("map-rename").hidden = $("map-delete").hidden = show;
  $("map-delete-check").hidden = !show;
  $("map-settings-error").hidden = true;
}
$("manage-maps").onclick = () => {
  editingMap = $("maps").value;
  const option = mapOption(editingMap);
  if (!option || mapSettingsBusy) return;
  $("map-name").value = option.textContent;
  showMapDelete(false);
  mapSettings.showModal();
  $("map-name").select();
};
$("map-settings-close").onclick = () => mapSettings.close();
$("map-delete").onclick = () => {
  const name = mapOption(editingMap)?.textContent;
  $("map-delete-warning").textContent = `Permanently delete “${name}” and all its chats, boxes, notes, and to-do lists?`;
  showMapDelete(true);
  $("map-delete-cancel").focus();
};
$("map-delete-cancel").onclick = () => {
  showMapDelete(false);
  $("map-delete").focus();
};
async function changeMap(action, data, done) {
  if (mapSettingsBusy) return;
  const id = editingMap;
  mapSettingsBusy = true;
  $("map-settings-error").hidden = true;
  try {
    const result = await api(`maps/${id}/${action}`, data);
    if (mapSettings.open) mapSettings.close();
    done(id, result);
  } catch (e) {
    const error = $("map-settings-error");
    error.textContent = e.message;
    error.hidden = false;
  } finally { mapSettingsBusy = false; }
}
$("map-rename").onsubmit = e => {
  e.preventDefault();
  changeMap("rename", { title: $("map-name").value }, (id, result) => mapRenamed(id, result.title));
};
$("map-delete-now").onclick = () => changeMap("delete-map", {}, mapGone);

/* importing saved Claude Code chats */

let saved = [];
function showSaved() {
  const words = $("find").value.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = saved.filter(s => words.every(w => `${s.title} ${s.folder}`.toLowerCase().includes(w)));
  const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  $("found").innerHTML = hits.map(s => `<li><button data-id="${esc(s.id)}"><b>${esc(s.title)}</b><span>${esc(day.format(s.when))}, ${esc(s.folder)}</span></button></li>`).join("")
    || `<li><p>${saved.length ? "No chat matches that." : "No saved Claude Code chats were found on this computer."}</p></li>`;
}
$("import").onclick = async () => {
  try { saved = (await api("sessions")).sessions; } catch { return notice("Cannot reach the server. Is it still running?"); }
  $("find").value = ""; showSaved(); $("cloud-link").value = ""; $("cloud-folder").value = ""; $("picker").showModal();
};
$("find").oninput = showSaved;
$("bring-go").onclick = async () => {
  const b = $("bring-go"); b.disabled = true;
  try {
    const { folder: from } = await api("pick", { from: "" }); if (!from) return;
    const r = await api("bring", { folder: from }); $("picker").close(); if (r.latest) await listMaps(r.latest);
    notice(r.brought ? `Copied ${plural(r.brought, "map")}${r.context ? " and the shared context" : ""}.${r.here ? ` ${plural(r.here, "map")} ${r.here === 1 ? "was" : "were"} here already and stayed as ${r.here === 1 ? "it is" : "they are"}.` : ""}` : "All of those maps are here already.");
  } catch (e) { $("picker").close(); notice(unreachable(e)); } finally { b.disabled = false; }
};
$("picker-close").onclick = () => $("picker").close();
$("found").onclick = async e => {
  const s = saved.find(s => s.id === e.target.closest("button")?.dataset.id); if (!s) return;
  $("picker").close();
  try { await listMaps((await api("import", { session: s.id, title: s.title })).id); }
  catch (err) { notice(err instanceof TypeError ? "Cannot reach the server. Is it still running?" : err.message); }
};

/* copying a chat from the cloud: Claude Code asks its questions in a terminal, shown here */

let shell = null;                                    // { id, term, stream }
const addTag = (name, props) => new Promise((ok, no) => document.head.append(Object.assign(document.createElement(name), props, { onload: ok, onerror: no })));
let xterm = null;                                    // loaded the first time it is needed
const loadTerminal = () => xterm ||= Promise.all([addTag("link", { rel: "stylesheet", href: "vendor/xterm.css" }), addTag("script", { src: "vendor/xterm.js" })]).catch(e => { xterm = null; throw e; });
const unreachable = e => e instanceof TypeError || !e.message ? "Cannot reach the server. Is it still running?" : e.message;
$("cloud").onsubmit = async e => {
  e.preventDefault(); if ($("cloud-go").disabled) return;
  $("cloud-go").disabled = true; let term = null;
  try {
    await loadTerminal();
    const look = getComputedStyle(document.documentElement), tone = k => look.getPropertyValue(k).trim();
    const cols = Math.max(40, Math.min(100, Math.floor((innerWidth - 100) / 8))), rows = Math.max(12, Math.min(30, Math.floor((innerHeight - 260) / 17)));
    term = new Terminal({ cols, rows, fontSize: 13, fontFamily: 'ui-monospace,"SF Mono",Menlo,Consolas,monospace', theme: { background: tone("--well"), foreground: tone("--text"), cursor: tone("--lit") } });
    const { id } = await api("teleport", { session: $("cloud-link").value, folder: $("cloud-folder").value, tree: $("cloud-tree").checked, cols, rows });
    $("picker").close(); $("teleport-open").disabled = true; $("screen").innerHTML = "";
    $("teleport-say").textContent = "Answer Claude Code's questions above. Bluetree notices when the chat has been copied.";
    $("teleport").showModal(); term.open($("screen")); term.focus();
    let sent = Promise.resolve();                    // one after another, so that keys arrive in order
    term.onData(data => sent = sent.then(() => api(`teleport/${id}/input`, { data })).catch(() => {}));
    const stream = new EventSource(`/api/teleport/${id}/events`), now = shell = { id, term, stream, found: false };
    stream.onmessage = ({ data }) => {
      const d = JSON.parse(data);
      if (d.type === "out") term.write(Uint8Array.from(atob(d.data), c => c.charCodeAt(0)));
      if (d.type === "found") { now.found = true; $("teleport-open").disabled = false; $("teleport-say").textContent = "The chat is on this computer now."; }
      if (d.type === "end") { stream.close(); if (!now.found) $("teleport-say").textContent = "Claude Code has ended without copying a chat."; }
    };
    stream.onerror = () => { if (stream.readyState === EventSource.CLOSED) $("teleport-say").textContent = "The connection to the terminal was lost. Close this and try again."; };
  } catch (err) { term?.dispose(); notice(unreachable(err)); }
  $("cloud-go").disabled = false;
};
$("teleport").oncancel = e => e.preventDefault();    // Esc belongs to Claude Code here
$("teleport").onclose = () => {
  if (!shell) return; const { id, term, stream, gone } = shell; shell = null;
  stream.close(); term.dispose(); if (!gone) api(`teleport/${id}/close`, {}).catch(() => {});
};
$("teleport-close").onclick = () => $("teleport").close();
$("teleport-open").onclick = async () => {
  $("teleport-open").disabled = true; $("teleport-say").textContent = "Opening…";
  try { const { id } = await api(`teleport/${shell.id}/import`, {}); shell.gone = true; $("teleport").close(); await listMaps(id); }
  catch (err) { $("teleport-say").textContent = unreachable(err); $("teleport-open").disabled = false; }
};

/* ---------- the tray: branch from or highlight selected text, and color cards ---------- */

const HUES = ["Red", "Orange", "Yellow", "Lime", "Green", "Teal", "Blue", "Purple", "Pink", "Gray"];
const PALETTE = { Light: "#ff8a8a #ff9f5a #f2cf5b #bfe36b #6fd39a #63d8d0 #6db8ff #b69cff #ff8fc7 #d5d0da", Strong: "#e5484d #ef6c1a #d6a400 #8bb82a #2fa865 #1fa39b #2f7fe0 #8257e5 #e0408f #8f8a96",
  Dark: "#9e2a2f #99440f #856600 #55731a #1c6b41 #136660 #1d4f91 #51339a #8f245a #56515c" };
const colorNames = new Map(Object.entries(PALETTE).flatMap(([shade, list]) => list.split(" ").map((c, i) => [c, `${shade} ${HUES[i].toLowerCase()}`])));
const dots = list => list.map(c => `<button data-color="${c}" style="--tone:${c}" aria-label="${colorNames.get(c) || c}" title="${colorNames.get(c) || c}"></button>`).join("");
$("palette").innerHTML = dots([...colorNames.keys()]);
// The row of quick colors: the last ones used, newest first. It starts out with a few from the palette.
const RECENT = 8;
let recent = []; try { recent = JSON.parse(store.get("colors")).filter(c => /^#[0-9a-f]{6}$/.test(c)); } catch {}
recent = [...new Set([...recent, ...PALETTE.Light.split(" ")])].slice(0, RECENT);
function used(color) { recent = [color, ...recent.filter(c => c !== color)].slice(0, RECENT); store.set("colors", JSON.stringify(recent)); }

/* mixing a color: hue 0 to 360, strength and brightness 0 to 1 */

const mix = { h: 0, s: 1, v: 1 };
const mixed = ({ h, s, v }) => "#" + [5, 3, 1].map(n => { const k = (n + h / 60) % 6; return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1)))).toString(16).padStart(2, "0"); }).join("");
function unmix(hex) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255), v = Math.max(r, g, b), d = v - Math.min(r, g, b);
  if (d) mix.h = 60 * (v === r ? ((g - b) / d + 6) % 6 : v === g ? (b - r) / d + 2 : (r - g) / d + 4);     // grays keep the hue there was
  mix.s = v ? d / v : 0; mix.v = v;
}
function showMix(typing) {
  const c = mixed(mix), m = $("mixer"), dot = $("shade").firstChild;
  m.style.setProperty("--tone", c); m.style.setProperty("--pure", mixed({ h: mix.h, s: 1, v: 1 }));
  dot.style.left = mix.s * 100 + "%"; dot.style.top = (1 - mix.v) * 100 + "%"; $("hue").value = mix.h;
  if (!typing) $("hex").value = c;
}
const typedHex = () => { const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec($("hex").value.trim()); return m && "#" + (m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1]).toLowerCase(); };
const clamp1 = x => Math.max(0, Math.min(1, x));
function shadeAt(e) { const r = $("shade").getBoundingClientRect(); mix.s = clamp1((e.clientX - r.left) / r.width); mix.v = 1 - clamp1((e.clientY - r.top) / r.height); showMix(); }
$("shade").onpointerdown = e => { $("shade").setPointerCapture(e.pointerId); shadeAt(e); };
$("shade").onpointermove = e => { if ($("shade").hasPointerCapture(e.pointerId)) shadeAt(e); };
$("shade").onkeydown = e => {
  const [x, y] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key] || []; if (x == null) return;
  e.preventDefault(); const by = e.shiftKey ? 0.1 : 0.02; mix.s = clamp1(mix.s + x * by); mix.v = clamp1(mix.v + y * by); showMix();
};
$("hue").oninput = () => { mix.h = +$("hue").value; showMix(); };
$("hex").oninput = () => { const c = typedHex(); if (c) { unmix(c); showMix(true); } };
$("own").onsubmit = e => { e.preventDefault(); const c = typedHex(); if (c) applyColor(c); else notice("Write a color code such as #6db8ff."); };
$("mix").onclick = () => {
  const on = $("mixer").hidden; $("mixer").hidden = !on; $("mix").setAttribute("aria-expanded", on);
  if (on) { choice.picked = false; unmix(toHex(choice.now) || recent[0]); showMix(); }       // typing a code would end the text selection
  placeTray();
};

// choice = { color(c), clear, branch, now, back, picked }: what the buttons do. Those it has no use for are hidden.
// picked = it is about selected text, and goes away with the selection
let choice = null;
function hideSelection() { $("tray").hidden = true; choice = null; }
function showTray(r, what) {
  choice = { ...what, at: r }; $("tray").hidden = false; $("mixer").hidden = true; $("mix").setAttribute("aria-expanded", false);
  $("from-selection").hidden = !what.branch; $("swatches").hidden = $("mix").hidden = !what.color; $("uncolor").hidden = !what.clear;
  $("swatches").innerHTML = dots(recent);
  for (const s of $("tray").querySelectorAll(".dots button")) s.setAttribute("aria-pressed", s.dataset.color === toHex(what.now));
  placeTray();
}
function placeTray() {
  const b = $("tray"), r = choice.at; b.style.left = b.style.top = "0";      // its size, not squeezed by where it was
  const h = b.offsetHeight, above = r.top - h - 8;
  if (choice.beside) {
    b.style.left = Math.max(8, r.left - b.offsetWidth - 9) + "px"; b.style.top = Math.max(8, Math.min(innerHeight - h - 8, r.top + r.height / 2 - h / 2)) + "px"; return;
  }
  b.style.left = Math.max(8, Math.min(innerWidth - b.offsetWidth - 8, r.left + r.width / 2 - b.offsetWidth / 2)) + "px";
  b.style.top = (above >= 8 && !choice.below ? above : Math.max(8, Math.min(innerHeight - h - 8, r.bottom + 8))) + "px";
}
function applyColor(color) { const c = choice; closeTray(); if (c) { used(color); c.color(color); } }
function closeTray() { const back = choice?.back; getSelection().removeAllRanges(); hideSelection(); back?.focus({ preventScroll: true }); }

/* names of prompts */

const turnOf = id => byTurn(id)?.turns.find(t => t.id === id);
function nameIs(id, name) {
  const t = turnOf(id); if (!t || (t.name || "") === (name || "")) return; t.name = name || undefined;
  nodes.forEach(n => { if (n.turns.includes(t)) refresh(n); });
  // The turns it is linked from show it too.
  for (const el of document.querySelectorAll(".turn")) { const n = byTurn(el.dataset.turn); if (n) fillTurn(el, n, turnOf(el.dataset.turn)); }
  if (view === "read" && picked?.turns.includes(t)) drawReader();
}
async function sendName(map, turn, name) { const r = await api(`maps/${map}/name`, { turn, name }); if (map === mapId) nameIs(turn, r.name); return r.name || ""; }
let nameFor = null;                                        // the prompt that gets a name, and what had the keyboard
function openNaming(id, r, back) {
  const t = turnOf(id), box = $("naming"), field = $("prompt-name"); if (!t) return;
  nameFor = { id, back }; field.value = t.name || ""; field.placeholder = t.prompt.replace(/\s+/g, " ").slice(0, 80);
  $("unname").hidden = !t.name; box.showPopover();
  box.style.left = Math.max(8, Math.min(r.left, innerWidth - box.offsetWidth - 8)) + "px";
  box.style.top = Math.max(8, Math.min(r.bottom + 6, innerHeight - box.offsetHeight - 8)) + "px";
  field.focus({ preventScroll: true }); field.select();
}
async function giveName(name) {
  const { id, back } = nameFor, map = mapId, was = turnOf(id)?.name || ""; $("naming").hidePopover(); if (back?.isConnected) back.focus({ preventScroll: true });
  if (name.trim() === was) return;
  try {
    const now = await sendName(map, id, name);
    rememberMapEdit(async redo => {
      const t = turnOf(id), [from, to] = redo ? [was, now] : [now, was]; if (!t || (t.name || "") !== from) return false;
      await sendName(map, id, to); return true;
    }, map);
  } catch (e) { notice(e instanceof TypeError ? "Cannot reach the server. Is it still running?" : e.message); }
}
$("naming").onsubmit = e => { e.preventDefault(); giveName($("prompt-name").value); };
$("unname").onclick = () => giveName("");
$("name").onclick = e => { const n = selected()[0]; if (n?.turns.length) openNaming(n.turns[0].id, $("name").getBoundingClientRect(), e.detail ? null : $("name")); };
document.addEventListener("click", e => { const b = e.target.closest?.("button.prompt-name"); if (b && live) openNaming(b.closest(".turn").dataset.turn, b.getBoundingClientRect(), e.detail ? null : b); });
// From the keyboard: the card on the map, or the newest prompt on the full page.
function nameHere() {
  const n = view === "map" ? picked : focus, t = view === "map" ? n?.turns[0] : last(n || { turns: [] }); if (!t) return notice(view === "map" ? "Select a card to name it." : "Send a prompt first, then name it.");
  const el = view === "map" ? n.el : document.querySelector(`#reader .turn[data-turn="${t.id}"] .prompt-name`); el?.scrollIntoView?.({ block: "nearest" });
  openNaming(t.id, (el || document.body).getBoundingClientRect(), null);
}
$("color").onclick = e => {
  const list = selected(), used = colorsOf(list), byKey = !e.detail;
  const set = color => post("color", { turns: list.flatMap(n => n.turns.map(t => t.id)), color });
  showTray($("color").getBoundingClientRect(), { below: true, beside: true, now: used.length === 1 && used[0], color: set, clear: used.some(Boolean) && (() => set(null)), back: byKey ? $("color") : null });
  if (byKey) $("swatches").firstChild.focus({ preventScroll: true });
};
function editHighlight(n, turn, mark) {
  const id = mark.dataset.h, send = data => post("highlight", { turn, ...data });
  showTray(mark.getBoundingClientRect(), { now: mark.dataset.color, color: color => send({ id, color }), clear: () => send({ remove: [id] }) });
}
document.addEventListener("selectionchange", () => { if (choice?.picked && getSelection().isCollapsed) hideSelection(); });
document.addEventListener("pointerdown", e => { if (!e.target.closest("#tray")) hideSelection(); }, true);
document.addEventListener("pointerup", e => !e.target.closest?.("#tray") && setTimeout(() => {
  const sel = getSelection(); if (!live || sel.isCollapsed || !sel.rangeCount) return;
  const range = sel.getRangeAt(0), of = n => (n.nodeType === 1 ? n : n.parentElement)?.closest(".turn :is(.reply,.you)");
  const box = of(range.startContainer); if (!box || of(range.endContainer) !== box) return;
  const quote = Text.selected(range); if (!quote) return;
  const el = box.closest(".turn"), n = byId(el.dataset.node), turn = el.dataset.turn, what = { picked: true };
  if (box.matches(".reply")) what.branch = () => branch(n, turn, quote);
  if (!box.closest(".asks")) {                            // a plan waiting for approval is not part of the saved reply
    const part = box.matches(".you") ? "prompt" : "reply", at = Text.offset(box, range) + (part === "prompt" ? 1 : 0), size = s => s.replace(/\s+/g, "").length;
    const send = data => post("highlight", { turn, ...data });
    const under = (n.turns.find(t => t.id === turn)?.marks || []).filter(h => h.part === part && h.at < at + size(quote) && h.at + size(h.text) > at);
    what.color = color => send({ part, text: quote, at, color });
    if (under.length) what.clear = () => send({ remove: under.map(h => h.id) });
  }
  showTray(range.getBoundingClientRect(), what);
}));
$("tray").onpointerdown = e => { if (!e.target.closest("#shade,#hue,#hex")) e.preventDefault(); };
$("tray").onclick = e => {
  const b = e.target.closest("button"), c = choice; if (!b || !c) return;
  if (b.dataset.color) applyColor(b.dataset.color);
  else if (b.id === "from-selection") { closeTray(); c.branch(); } else if (b.id === "uncolor") { closeTray(); c.clear(); }
};
document.addEventListener("scroll", () => { if ($("mixer").hidden) hideSelection(); }, true);

/* ---------- boxes ---------- */

let naming = null;                                         // a box just made, whose name comes next
const inBox = b => nodes.filter(n => boxFor(n) === b);
const idsOf = list => list.flatMap(n => n.turns.map(t => t.id));
const below = n => n.kids.flatMap(k => [k, ...below(k)]);
// What is folded or archived under a card goes where the card goes.
const withTucked = list => [...new Set(list.flatMap(n => n.folded || archived(n) ? [n, ...below(n)] : [n]))];

function fillBoxes(list) {
  for (const b of boxes) if (!list.some(x => x.id === b.id)) b.el.remove();
  boxes = list.map(({ id, title, color, ink, small, context, files, turnsOnly }) => Object.assign(boxes.find(b => b.id === id) || newBox(id), { title, color, ink, small, context, files, turnsOnly }));
  boxes.forEach(showBox); showContext(); if ($("switcher").open) listBoxes();
}
function newBox(id) {
  const b = { id, x: 0, y: 0, w: LID_W, h: LID_H, o: 0, e: 0 }, el = b.el = document.createElement("div");
  el.className = "box";
  el.innerHTML = `<div class="head"><button data-do="small" aria-label="Minimize this box" title="Minimize">−</button><input maxlength="200" placeholder="Name this box" aria-label="Box name" spellcheck="false" autocomplete="off"></div>
    <div class="boxtools"><button data-do="color" title="Outline color" aria-label="Outline color"><i></i></button><button data-do="ink" title="Name color" aria-label="Name color"><i></i></button><button data-do="gone" title="Removes only the box. The chats stay.">Remove box</button><button data-do="context" title="What every chat in this box should know"><i></i>Context</button></div>
    <button class="lid" data-do="open"><i></i><b></b><span></span></button>${["nw", "ne", "sw", "se"].map(c => `<div class="grip" data-c="${c}" title="Drag to choose which cards are in the box"></div>`).join("")}`;
  b.name = el.querySelector("input"); b.lid = el.querySelector(".lid");
  const send = data => editBox({ box: id, ...data });
  b.name.onkeydown = e => { if (e.key === "Enter" && !e.isComposing) b.name.blur(); };
  b.name.onblur = () => { const title = b.name.value.trim(); if (title !== b.title) { b.title = title; showBox(b); send({ title }); } };
  el.onclick = e => {
    const button = e.target.closest("[data-do]"), what = button?.dataset.do; if (!button) return;
    e.stopPropagation(); if (dragged && e.detail) return;  // the end of a drag
    if (what === "small" || what === "open") { minimize(b, what === "small"); if (!e.detail) (b.small ? b.lid : el.querySelector("[data-do=small]")).focus({ preventScroll: true }); }
    else if (what === "context") openContext(b.id);
    else if (what === "gone") {
      if (!hasContext(b) || button.dataset.sure) return send({ gone: true });
      button.dataset.sure = 1; button.textContent = "Delete its context too?"; setTimeout(() => { delete button.dataset.sure; button.textContent = "Remove box"; }, 4000);
    }
    else {
      showTray(button.getBoundingClientRect(), { below: true, now: b[what], color: c => send({ [what]: c }), clear: b[what] && (() => send({ [what]: null })), back: e.detail ? null : button });
      if (!e.detail) $("swatches").firstChild.focus({ preventScroll: true });
    }
  };
  for (const g of el.querySelectorAll(".grip")) g.onpointerdown = e => { if (e.button || touches.size) return; e.stopPropagation(); e.preventDefault(); dragged = false; startDrag(e, b, g.dataset.c); };
  $("boxes").append(el); return b;
}
function showBox(b) {
  const set = (key, name, c) => { if (c) { b.el.dataset[key] = c; b.el.style.setProperty(name, toHex(c)); } else delete b.el.dataset[key]; };
  set("color", "--tone", b.color); set("ink", "--ink-tone", b.ink);
  b.el.querySelector("[data-do=context]").hidden = !!b.turnsOnly;
  b.el.classList.toggle("small", !!b.small); b.el.classList.toggle("knows", hasContext(b)); if (document.activeElement !== b.name) b.name.value = b.title;
  showLid(b);
}
function boxFacts(b) {
  const list = inBox(b), states = list.map(stateOf), [kind, label] = ["needs", "working", "failed", "done"].map(k => states.find(s => s[0] === k)).find(Boolean) || ["", ""];
  return { title: b.title || "Unnamed box", count: (b.turnsOnly ? plural(nodes.flatMap(n => n.turns).filter(t => t.box === b.id).length, "prompt") : plural(list.length, "card")) + (hasContext(b) ? " + context" : ""), kind, label };
}
function showLid(b) {
  const { title, count, kind, label } = boxFacts(b);
  b.lid.dataset.state = kind; b.lid.querySelector("b").textContent = title; b.lid.querySelector("span").textContent = count;
  b.lid.title = label ? `${title} (${label})` : title; b.lid.setAttribute("aria-label", `Open box ${title}, ${count}${label ? `, ${label}` : ""}`);
}
function minimize(b, on) {
  b.small = on; showBox(b); if (picked && !shown(picked)) { picked = null; stop = b; }
  layout(); paint(); untouched = false; animate({ camera: null, pin: b }); editBox({ box: b.id, small: on });
}
function boxUp(list) {
  if (!list.length) return notice("There were no cards in there. Drag over the middle of each card you want in the box.");
  naming = newId(); editBox({ box: naming, add: idsOf(withTucked(list)) }).then(ok => { if (!ok) naming = null; });
}
$("box").onclick = () => boxUp(selected());
$("unbox").onclick = () => { const list = [...new Set(selected().map(boxFor).filter(Boolean))]; if (list.length) editBox(...list.map(b => ({ box: b.id, out: idsOf(withTucked(selected().filter(n => boxFor(n) === b))) }))); };
$("draw-box").onclick = () => setDrawing($("draw-box").getAttribute("aria-pressed") !== "true");
let drawing = false;
// Hides the buttons of the top bar and the map, for more room and less to look at. The choice counts for every pane.
const bare = () => store.get("bare") === "1";
function showBare() {
  const on = bare(), name = on ? "Show buttons" : "Hide buttons";
  document.body.classList.toggle("bare", on); if (on && drawing) setDrawing(false);
  $("less").setAttribute("aria-label", name); $("less").querySelector(".tip span").textContent = name;
  placeShape();
}
function toggleBare() { store.set("bare", bare() ? "" : "1"); showBare(); }
$("less").onclick = toggleBare;
function setDrawing(on) { drawing = on; $("draw-box").setAttribute("aria-pressed", on); stage.classList.toggle("drawing", on); }

/* ---------- shared context: what every chat, those on this map, or those in a box should know ---------- */

let everyChat = { text: "", files: [] }, mapChat = { text: "", files: [] };      // on every map, and on this one
const forMap = () => "map:" + mapId;
const unsaved = new Map();                                 // "" for every map, "map:" and its id for one, or a box id -> { text, files } not saved yet, kept when the window is closed
const hasContext = b => !!(b.context || b.files?.length);
const savedContext = id => { if (!id) return everyChat; if (id === forMap()) return mapChat; const b = boxes.find(b => b.id === id); return { text: b?.context || "", files: b?.files || [] }; };
const nowContext = id => unsaved.get(id) || savedContext(id);
function editContext(id, change) {
  const d = { ...nowContext(id), ...change }, was = savedContext(id), ids = list => list.map(f => f.id || f.key).join();
  d.text === was.text && ids(d.files) === ids(was.files) ? unsaved.delete(id) : unsaved.set(id, d);
  if ($("context").open) fillContext($("context-for").value);
}
const sayContext = s => $("context-said").textContent = s;
function openContext(id = forMap()) { fillContext(id); sayContext(""); if (!$("context").open) $("context").showModal(); $("context-text").focus(); }
function fillContext(id) {
  if (id && !boxes.some(b => b.id === id && !b.turnsOnly)) id = forMap();     // new prompts never start in a prompt box, so its context would reach nobody
  const filled = x => { const c = savedContext(x); return c.text || c.files.length; };
  const name = (x, s) => `<option value="${esc(x)}">${esc(s)}${unsaved.has(x) ? " (not saved)" : filled(x) ? " ✓" : ""}</option>`;
  $("context-for").innerHTML = name("", "Every chat, on all maps") + name(forMap(), `This map: ${$("maps").selectedOptions[0]?.textContent || "Untitled"}`) + boxes.filter(b => !b.turnsOnly).map(b => name(b.id, `Box: ${b.title || "Unnamed box"}`)).join("");
  $("context-for").value = id; const { text, files } = nowContext(id); if ($("context-text").value !== text) $("context-text").value = text;
  drawChips($("context-files"), files);
  const onMap = id === forMap();
  $("context-text").placeholder = !id ? "What should all your chats know? About you, how you like answers…" : onMap ? "What should the chats on this map know? The project, facts, decisions…" : "What should the chats in this box know?";
  $("context-why").textContent = `${!id ? "Chats on all your maps get this." : onMap ? "Only chats on this map get this, on top of what all maps get." : "Chats in this box get this on top of what all maps and this map get."} They see a change with their next prompt. Turn it off for a chat under Options.`;
  $("context-undo").hidden = !unsaved.has(id); $("context").querySelector(".send").disabled = !unsaved.has(id) || savingContext;
}
function showContext() {
  $("to-context").classList.toggle("knows", !!everyChat.text || !!everyChat.files.length || !!mapChat.text || !!mapChat.files.length || boxes.some(hasContext));
  for (const id of unsaved.keys()) if (id && !id.startsWith("map:") && !boxes.some(b => b.id === id)) unsaved.delete(id);
  if ($("context").open) fillContext($("context-for").value);
}
function attachContext(list) {
  const id = $("context-for").value, room = 20 - nowContext(id).files.length; list = [...list]; sayContext(list.length > room ? "Context can have up to 20 files." : "");
  for (const file of list.slice(0, Math.max(0, room))) {
    const f = { key: newId(), name: file.name, size: file.size }, holders = () => [...unsaved].filter(([, d]) => d.files.includes(f)).map(([id]) => id);
    f.done = storeFile(file, "shared").then(saved => { Object.assign(f, saved, { shared: true }); holders().forEach(id => editContext(id, {})); return true; },
      e => { sayContext(whyNot(file, e)); holders().forEach(id => editContext(id, { files: nowContext(id).files.filter(x => x !== f) })); return false; });
    editContext(id, { files: [...nowContext(id).files, f] });
  }
}
$("to-context").onclick = () => openContext(view === "map" && picked && boxFor(picked)?.id || undefined);
$("context-close").onclick = () => $("context").close();
$("context-for").onchange = e => { sayContext(""); fillContext(e.target.value); };
$("context-text").oninput = e => { sayContext(""); editContext($("context-for").value, { text: e.target.value }); };
$("context-text").onkeydown = e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $("context").querySelector("form").requestSubmit(); } };
$("context").addEventListener("paste", e => { const list = [...e.clipboardData.files]; if (!list.length || onlyLooks(e, list)) return; e.preventDefault(); attachContext(list); });
$("context-add").onclick = () => $("context-pick").click();
$("context-pick").onchange = e => { attachContext(e.target.files); e.target.value = ""; };
$("context-files").onclick = e => { const key = e.target.closest("button")?.dataset.key, id = $("context-for").value; if (key) { sayContext(""); editContext(id, { files: nowContext(id).files.filter(f => (f.key || f.id) !== key) }); $("context-add").focus(); } };
$("context-undo").onclick = () => { const id = $("context-for").value; unsaved.delete(id); sayContext(""); fillContext(id); $("context-text").focus(); };
let savingContext = false;
$("context").querySelector("form").onsubmit = async e => {
  e.preventDefault(); const id = $("context-for").value, map = mapId; if (!unsaved.has(id) || savingContext) return;
  savingContext = true; sayContext("Saving…"); fillContext(id);
  try {
    if (!(await Promise.all(unsaved.get(id).files.map(f => f.done ?? true))).every(Boolean)) return;       // it says which one failed
    const d = unsaved.get(id); if (!d || (id && map !== mapId)) return sayContext("");
    if (d.files.some(f => !f.id)) return sayContext("A file is still being added. Save again in a moment.");
    const files = d.files.map(f => f.id), text = d.text;
    const onMap = id === "map:" + map;
    await (!id ? api("context", { text, files }) : onMap ? api(`maps/${map}/context`, { text, files }) : api(`maps/${map}/box`, { box: id, context: text, files }));
    const saved = { text: text.trim(), files: d.files.map(({ key, done, ...f }) => f) };
    if (onMap) { if (map === mapId) mapChat = saved; } else if (id) { const b = boxes.find(b => b.id === id); if (b) { b.context = saved.text; b.files = saved.files; showBox(b); } } else everyChat = saved;
    if (unsaved.get(id) === d) unsaved.delete(id);
    const n = nodes.filter(n => busy(n) && settings(n).context && (!id || onMap || boxFor(n)?.id === id)).length;
    sayContext(`Saved.${n ? ` ${plural(n, "chat")} still working will get it with your next prompt there.` : ""}`);
  } catch (e) { sayContext(e instanceof TypeError ? "Not saved. Cannot reach the server." : `Not saved. ${e.message}`); }
  finally { savingContext = false; showContext(); }
};

// Dragging out an area, either over the canvas (to select cards or make a box) or by a corner of a box. A card
// counts as inside when its middle is, and is marked while dragging if letting go would change something for it.
let area = null;
const spot = e => ({ x: (e.clientX - cam.x) / cam.k, y: (e.clientY - cam.y) / cam.k });
function startDrag(e, b = null, corner = "") {
  const p = spot(e), fixed = b ? { x: corner.includes("w") ? b.x + b.w : b.x, y: corner.includes("n") ? b.y + b.h : b.y } : p;
  area = { id: e.pointerId, b, fixed, was: b && { x: b.x, y: b.y, w: b.w, h: b.h }, off: b ? { x: (corner.includes("w") ? b.x : b.x + b.w) - p.x, y: (corner.includes("n") ? b.y : b.y + b.h) - p.y } : { x: 0, y: 0 }, at: [e.clientX, e.clientY], make: drawing, moved: false };
}
const covered = () => { const r = area.rect; return nodes.filter(n => n.turns.length && shown(n) && n.x + n.w / 2 > r.x && n.x + n.w / 2 < r.x + r.w && n.y + n.h / 2 > r.y && n.y + n.h / 2 < r.y + r.h); };
function endDrag(done) {
  const { b, moved, make, id } = area, list = moved && done ? covered() : [];
  for (const n of nodes) n.el.classList.remove("joins", "leaves");
  $("sweep").hidden = true; area = null; if (!moved) return;
  if (b) {
    const had = nodes.filter(n => n.turns.length && shown(n) && boxFor(n) === b), add = list.filter(n => !had.includes(n)), out = had.filter(n => !list.includes(n));
    b.held = false; const back = () => { layout(); animate({ camera: null, pin: null }); };
    if (done && !list.length) notice("A box needs at least one card. Use Remove box to take it away.");
    if (!list.length || (!add.length && !out.length)) return back();
    return editBox({ box: b.id, add: idsOf(withTucked(add)), out: idsOf(withTucked(out)) }).then(ok => { if (!ok) back(); });
  }
  if (!done) return;
  if (make) { setDrawing(false); return boxUp(list); }
  const all = [...new Set([...selected(), ...list])]; if (!all.length) return;      // adds to what was selected, which may be far away
  picked = extraFor = all[0]; extra = all.slice(1); paint();
}
addEventListener("pointermove", e => {
  if (e.pointerId !== area?.id) return;
  if (!area.moved && Math.hypot(e.clientX - area.at[0], e.clientY - area.at[1]) < 5) return;
  if (!area.moved) { area.moved = dragged = true; untouched = false; if (area.b) { area.b.held = true; camTo = holding = null; } }
  const p = spot(e), x = p.x + area.off.x, y = p.y + area.off.y, { fixed, b } = area;
  const r = area.rect = { x: Math.min(x, fixed.x), y: Math.min(y, fixed.y), w: Math.abs(x - fixed.x), h: Math.abs(y - fixed.y) };
  if (b) { Object.assign(b, r); draw(); }
  else { const s = $("sweep"); s.hidden = false; Object.assign(s.style, { left: r.x * cam.k + cam.x + "px", top: r.y * cam.k + cam.y + "px", width: r.w * cam.k + "px", height: r.h * cam.k + "px" }); }
  const list = new Set(covered());
  for (const n of nodes) { const had = b && boxFor(n) === b; n.el.classList.toggle("joins", list.has(n) && !had); n.el.classList.toggle("leaves", !!had && !list.has(n) && n.turns.length > 0); }
});
addEventListener("pointerup", e => { if (e.pointerId === area?.id) endDrag(true); });
addEventListener("pointercancel", e => { if (e.pointerId === area?.id) endDrag(false); });

/* ---------- keyboard commands ---------- */

// As in tmux: Ctrl+A makes the next key a command. Pressing it twice does what Ctrl+A does without this page.
// After a move, more moves need no Ctrl+A for a moment. In a text field only the arrow keys do that, so letters can be typed.
const MOVES = { arrowup: "up", k: "up", arrowdown: "down", j: "down", arrowleft: "left", h: "left", arrowright: "right", l: "right" };
// In a window with panes, some keys are for the window: see key() and run() in panes.js.
const forWindow = e => pane ? pane.key(e) : null;
const moveHint = () => pane?.many() ? "⇧↑↓←→ move" : "↑↓←→ move";
const hint = () => ["Ctrl+A", "s boxes", "g guide", "c context", "n note", "t to-do", "r name", "b buttons", moveHint(), ...(pane ? ["| - split", "\\ _ terminal", ...(pane.browses() ? ["w browser"] : []), "m maps", "S sessions"] : []), ...(pane?.many() ? ["↑↓←→ go to pane", "⌥↑↓←→ resize", "o next", "z zoom", "x close"] : [])];
const AGAIN = 700;
let prefixed = false, moving = 0, inWindow = false;        // moving = the timer that ends a series of moves, which are between panes if inWindow
let typedIn = null;                                        // the field with the cursor, once something was typed in it
addEventListener("focusin", () => typedIn = null);
addEventListener("input", e => typedIn = e.target.closest?.("input, textarea, [contenteditable]"), true);
function setPrefix(on, text = hint().map(s => s.replaceAll(" ", "\u00a0")).join("  ")) {
  clearTimeout(moving); moving = 0; inWindow = false; prefixed = on; $("prefix").textContent = on ? text : "";
}
addEventListener("keydown", e => {
  if (e.isComposing || ["Control", "Shift", "Alt", "Meta"].includes(e.key)) return;
  const key = e.key.toLowerCase(), start = e.ctrlKey && !e.altKey && !e.shiftKey && key === "a", again = moving > 0;
  const undoKey = key === "z" || (key === "y" && e.ctrlKey && !e.metaKey && !e.shiftKey);
  // In a note or the name of a box it undoes typing, until nothing was typed there since it got the cursor.
  const field = e.target.closest("input, textarea, select, [contenteditable], dialog"), idle = field && field !== typedIn && field.matches(".note *, .box input");
  if (undoKey && (e.ctrlKey || e.metaKey) && !e.altKey && !e.defaultPrevented && view === "map"
      && (!field || idle) && !area && !drawing && !Notes.busy() && !document.querySelector("dialog[open]")) {
    if (idle) field.blur();
    replayMapEdit(e.shiftKey || key === "y"); e.preventDefault(); e.stopPropagation(); setPrefix(false); return;
  }
  const win = forWindow(e), move = !win && !e.altKey && Object.hasOwn(MOVES, key) && MOVES[key];
  if (again && !(inWindow ? /^(go|grow)-/.test(win) : move && !e.metaKey && (key.startsWith("arrow") || !e.shiftKey && !(e.target.matches("textarea,input") || e.target.isContentEditable)))) setPrefix(false);
  if (!prefixed) {
    if (!start || area || drawing || document.querySelector("dialog[open]")) return;
    e.preventDefault(); e.stopPropagation(); return setPrefix(true);
  }
  setPrefix(false);
  if (start) return;
  if (win) { e.preventDefault(); e.stopPropagation(); return pane.run(win, true); }
  const command = move ? () => go(move) : key === "b" && !e.altKey && !e.ctrlKey && !e.metaKey && live ? toggleBare : key === "s" && !e.altKey ? openSwitcher : key === "g" && !e.altKey && live && (() => Guide.open(!Guide.isOpen())) || key === "c" && !e.altKey && !e.ctrlKey && !e.metaKey && live && (() => openContext()) || key === "r" && !e.altKey && !e.ctrlKey && !e.metaKey && live && nameHere || (key === "n" || key === "t") && !e.altKey && !e.ctrlKey && !e.metaKey && live && (() => { if (view === "read") setView("map"); Notes.add(key === "n" ? "note" : "todo"); });
  if (e.metaKey && !command) return;                         // such as Cmd+R
  e.preventDefault(); e.stopPropagation(); if (command) command();
  if (move) keepMoving(moveHint());
}, true);
addEventListener("pointerdown", () => setPrefix(false), true);
addEventListener("blur", () => setPrefix(false));

const keepMoving = text => { setPrefix(true, text); moving = setTimeout(() => setPrefix(false), AGAIN); };

// Going through the tree. The stops are what the map shows: cards, archived cards and minimized boxes. On the full page
// they are the chats.
let stop = null;                                           // the archived card or minimized box gone to, which cannot be `picked`
const came = new Map();                                    // id of a stop -> the one below it that we came up from, so going down leads back
const here = () => view === "read" ? focus : picked || (stop && (stop.turns ? nodes.includes(stop) && archived(stop) && shown(stop) : boxes.includes(stop) && stop.small) ? stop : null);
const inRow = list => [...new Set(list)].sort((a, b) => a.to.x + a.to.w / 2 - b.to.x - b.to.w / 2);
function above(s) {
  if (view === "read") return s.up;
  const n = s.turns ? s : inBox(s).find(reached);          // a box hangs from its first card
  return n?.up ? standIn(n.up) : null;
}
function following(s) {
  if (view === "read") return inRow(s.kids);
  return inRow((s.turns ? [s] : inBox(s).filter(reached)).flatMap(kidsNow).map(standIn).filter(k => k !== s));
}
const depth = s => { let d = 0; while (s = above(s)) d++; return d; };
function go(way) {
  hideSelection(); $("slash").hidden = true;
  const at = here(); if (!at) return visit(standIn(focus || nodes[0]));      // nothing selected yet
  let to;
  if (way === "up") { to = above(at); if (to) came.set(to.id, at.id); }
  else if (way === "down") {
    if (view === "map" && at.folded) { at.folded = false; layout(); }
    const list = following(at); to = list.find(k => k.id === came.get(at.id)) || list[0];
  } else {
    const d = depth(at), row = inRow(view === "read" ? nodes : nodes.filter(reached).map(standIn)).filter(s => depth(s) === d);
    to = row[row.indexOf(at) + (way === "left" ? -1 : 1)];
  }
  if (to) visit(to);
}
// A camera that shows a place. It keeps the zoom, and moves the map only if the place is not wholly in view.
function panTo({ x, y, w, h }) {
  const c = camTo || cam, X = c.x + x * c.k, Y = c.y + y * c.k;
  const fits = X >= SIDE && Y >= TOP && X + w * c.k <= room() - SIDE && Y + h * c.k <= innerHeight - FOOT;
  return fits ? { ...c } : { k: c.k, x: room() / 2 - (x + w / 2) * c.k, y: (TOP + innerHeight - FOOT) / 2 - (y + h / 2) * c.k };
}
function visit(s) {
  if (view === "read") return setFocus(s);
  const card = s.turns && !archived(s), hidden = s.o < 0.01; picked = card ? s : null; stop = card ? null : s;
  layout(); paint(); untouched = false;
  animate({ camera: panTo(s.to), pin: null, instant: hidden });
  (!card ? s.lid || s.el.querySelector(".mini") : s.opened ? s.input : s.el.querySelector(".open"))?.focus({ preventScroll: true }); look();
}

let aimed = null;                                          // the box marked in the list
function openSwitcher() {
  if (!boxes.length) return notice("There are no boxes on this map yet. On the map, press Draw box and drag over some cards.");
  const at = here(); hideSelection(); $("slash").hidden = true;
  aimed = at && (at.turns ? boxFor(at) : at) || boxes[0]; listBoxes(); $("switcher").showModal(); aim(aimed);
}
function listBoxes() {
  if (!boxes.length) return $("switcher").close();
  $("box-list").replaceChildren(...boxes.map((b, i) => {
    const li = document.createElement("li"), { title, count, kind, label } = boxFacts(b);
    li.id = "to-" + b.id; li.role = "option"; li.innerHTML = "<kbd></kbd><i></i><b></b><span></span>";
    if (b.color) { li.dataset.color = b.color; li.style.setProperty("--tone", toHex(b.color)); }
    if (b.ink) { li.dataset.ink = b.ink; li.style.setProperty("--ink-tone", toHex(b.ink)); }
    li.children[0].textContent = i < 9 ? i + 1 : ""; li.children[2].textContent = title;
    li.children[3].textContent = [label, count, b.small && "minimized"].filter(Boolean).join(", "); li.children[3].dataset.state = kind;
    li.onclick = () => goToBox(b); return li;
  }));
  aim(boxes.includes(aimed) ? aimed : boxes[0]);
}
function aim(b) {
  aimed = b; $("box-list").setAttribute("aria-activedescendant", "to-" + b.id);
  [...$("box-list").children].forEach((li, i) => { li.ariaSelected = boxes[i] === b; if (boxes[i] === b) li.scrollIntoView({ block: "nearest" }); });
}
$("switcher").onkeydown = e => {
  if (e.isComposing || e.metaKey || e.altKey) return;
  const i = boxes.indexOf(aimed), to = { ArrowDown: i + 1, j: i + 1, ArrowUp: i - 1, k: i - 1, Home: 0, End: boxes.length - 1 }[e.key];
  if (to != null) aim(boxes[(to + boxes.length) % boxes.length]);
  else if (e.key === "Enter") goToBox(aimed);
  else if (/^[1-9]$/.test(e.key)) { if (boxes[e.key - 1]) goToBox(boxes[e.key - 1]); }
  else if (e.key === "q") $("switcher").close();
  else return;
  e.preventDefault();
};
$("switcher").onclick = e => { if (e.target === $("switcher")) $("switcher").close(); };       // beside the list
function goToBox(b) {
  $("switcher").close();
  if (b.turnsOnly && !inBox(b).length) { going = { map: mapId, box: b.id }; return arrive(); }
  const list = inBox(b), before = picked && boxFor(picked) === b ? picked : null; if (!list.length) return;
  if (view === "read") setView("map");
  if (!list.some(reached)) {                                 // folded or archived away, or later than the replay has come
    const away = []; for (let a = list[0].up; a; a = a.up) if (archived(a)) away.push(a);
    if (away.length) putAway(away, false);
    unhide(list[0]);
  }
  if (b.small) minimize(b, false);
  const open = list.filter(n => shown(n) && !archived(n)), n = open.includes(before) ? before : open[0] || null, instant = !n || n.o < 0.01;
  picked = n; layout(); paint(); untouched = false; animate({ camera: frameOn([b]), pin: null, instant }); look();
  (n?.opened ? n.input : n?.el.querySelector(".open"))?.focus({ preventScroll: true });
}

/* ---------- replay ---------- */

let timer = 0;
function setPlaying(on) {
  clearInterval(timer); timer = 0;
  if (on) {
    if (step >= steps()) setStep(1);
    timer = setInterval(() => { setStep(step + 1); if (step >= steps()) setPlaying(false); }, 1500);
  }
  $("play").setAttribute("aria-label", on ? "Pause" : "Play");
  $("play").querySelector("path").setAttribute("d", on ? "M3.5 2.5h3v11h-3zM9.5 2.5h3v11h-3z" : "M4 2.5v11l9-5.5z");
}
$("play").onclick = () => setPlaying(!timer);
$("step").oninput = e => { setPlaying(false); setStep(+e.target.value); };

/* ---------- pointer, wheel, keys ---------- */

const touches = new Map(); let dragged = false, down = null;
stage.addEventListener("pointerdown", e => {
  if (!touches.size) dragged = false;
  if (e.button > 1 || e.target.closest(".chat,.compose,.box input")) return;
  if (!e.button && !touches.size && !area && (drawing || e.shiftKey)) return startDrag(e);
  if (!touches.size) down = { x: e.clientX, y: e.clientY };
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
});
addEventListener("pointermove", e => {
  const was = touches.get(e.pointerId); if (!was) return;
  if (!dragged && Math.hypot(e.clientX - down.x, e.clientY - down.y) < 5 && touches.size < 2) return;
  if (!dragged) { dragged = true; stage.classList.add("dragging"); }
  moved();
  const now = { x: e.clientX, y: e.clientY };
  const other = [...touches].find(([id]) => id !== e.pointerId)?.[1];
  if (other) {
    const d0 = Math.hypot(was.x - other.x, was.y - other.y), d1 = Math.hypot(now.x - other.x, now.y - other.y);
    cam.x += (now.x - was.x) / 2; cam.y += (now.y - was.y) / 2;
    zoomAt(cam.k * d1 / Math.max(1, d0), (now.x + other.x) / 2, (now.y + other.y) / 2);
  } else { cam.x += now.x - was.x; cam.y += now.y - was.y; draw(); }
  touches.set(e.pointerId, now);
});
for (const type of ["pointerup", "pointercancel"]) addEventListener(type, e => {
  touches.delete(e.pointerId); if (!touches.size) stage.classList.remove("dragging");
});

// Clicks that mean the same in an open card and on the full page.
function inChat(e, n) {
  const hit = s => e.target.closest(s), turn = hit(".turn")?.dataset.turn;
  if (hit(".quote")) showSource(n, turn);
  else if (hit("mark")) {
    if (!getSelection().isCollapsed) return true;
    const k = byId(hit("mark[data-q]")?.dataset.q), h = hit("mark[data-h]"); if (k) goTo(k); else if (h && live) editHighlight(n, turn, h);
  }
  else if (hit(".cut")) { picked = n; splitAt(turn); }
  else if (hit(".branch")) branch(n, turn);
  else if (hit(".goto")) goTo(byId(hit(".goto").dataset.to));
  else if (hit(".again")) post("retry", { node: realId(n) });
  else return false;
  return true;
}
$("flow").addEventListener("click", e => {
  const up = e.target.closest(".up"); if (up) return goTo(byId(up.dataset.to));
  if (e.target.closest(".cancel")) return discard(focus);
  const n = e.target.closest(".fresh") ? focus : byId(e.target.closest(".turn")?.dataset.node); if (n) inChat(e, n);
});

function togglesCard(e) {
  return (e.shiftKey || e.metaKey || $("touch-select").ariaPressed === "true") && e.target.closest(".node") &&
    !e.target.closest(".compose,a,input,select,textarea,summary,[contenteditable],button:not(.ask,.quote,.open)");
}

stage.addEventListener("click", e => {
  if (dragged && e.detail) { dragged = false; return; }    // the end of a drag, not a click
  const n = byId(e.target.closest(".node")?.dataset.id), hit = s => e.target.closest(s);
  if (!n) { if (picked && !e.shiftKey && !e.metaKey) pick(null); return; }      // a Shift-click that misses keeps the selection
  if (hit(".mini")) { archiveCards([n], false); if (!e.detail) n.brief.querySelector(".ask").focus({ preventScroll: true }); return; }
  if (!hit(".fold")) see([n]);
  if (togglesCard(e)) {
    if (!n.turns.length) return;
    const list = selected(), had = list.includes(n), rest = list.filter(x => x !== n);
    picked = extraFor = had ? rest[0] || null : n; extra = rest.filter(x => x !== picked); return paint();
  }
  if (hit(".open")) return toggleOpen(n);
  if (hit(".fold")) return toggleFold(n);
  if (inChat(e, n)) return;
  if (hit(".full")) { picked = n; return setView("read"); }
  if (hit(".delete")) {
    if (!n.turns.length) return discard(n);
    const b = hit(".delete"), c = 1 + under(n);
    if (b.dataset.sure) return post("delete", { node: chatOf(n, n.turns[0]) });
    const root = grouped ? !where.get(n.turns[0].id).c.parent : !n.up;
    b.dataset.sure = 1; b.textContent = root ? "Delete the whole map?" : n.seq ? "Delete the whole chat this is part of?" : grouped ? "Delete this and what follows?" : c > 1 ? `Delete ${c} chats?` : "Delete this chat?";
    return setTimeout(() => { delete b.dataset.sure; b.textContent = "Delete"; }, 4000);
  }
  if (n.opened) { if (picked !== n) pick(n); return; }
  pick(n === picked ? null : n);
});
stage.addEventListener("mousedown", e => { if (togglesCard(e) || (e.shiftKey && !e.target.closest(".node,.box input"))) e.preventDefault(); });   // no text selection
stage.addEventListener("dblclick", e => {
  const n = byId(e.target.closest(".node")?.dataset.id);
  if (n && !n.opened && !e.target.closest(".open,.fold,.mini")) toggleOpen(n);
});

// Same as Figma: scroll pans, pinch or ctrl/cmd + scroll zooms. Over an open chat, scrolling reads the chat.
stage.addEventListener("wheel", e => {
  const zoom = e.ctrlKey || e.metaKey, chat = e.target.closest(".chat");
  const note = e.target.closest(".note");
  if (!zoom && ((note ? Notes.scrolls(note) : e.target.closest("textarea")) || (chat && chat.scrollHeight > chat.clientHeight + 1))) return;
  e.preventDefault();
  const u = e.deltaMode ? 16 : 1;
  if (zoom) return zoomAt(cam.k * Math.exp(-Math.max(-60, Math.min(60, e.deltaY * u)) * 0.008), e.clientX, e.clientY);
  moved();
  const side = e.shiftKey && !e.deltaX;
  cam.x -= (side ? e.deltaY : e.deltaX) * u; cam.y -= (side ? 0 : e.deltaY) * u; draw();
}, { passive: false });

// Safari and the desktop app on a Mac report a pinch as a gesture and not as a wheel.
let pinch = 1;
for (const type of ["gesturestart", "gesturechange", "gestureend"]) stage.addEventListener(type, e => {
  e.preventDefault(); if (type === "gesturestart") pinch = cam.k; else if (type === "gesturechange") zoomAt(pinch * e.scale, e.clientX, e.clientY);
}, { passive: false });

// Tabbing to a card that is off screen brings it into view.
stage.addEventListener("focusin", e => {
  stage.scrollTo(0, 0);
  const n = byId(e.target.closest(".node")?.dataset.id);
  if (!n || camTo || !e.target.matches(":focus-visible") || e.target.closest(".panel")) return;
  const r = e.target.getBoundingClientRect();
  if (r.left < 0 || r.top < 70 || r.right > innerWidth || r.bottom > innerHeight - 80) animate({ camera: frameOn([n], Math.max(cam.k, 0.6)) });
});
addEventListener("keydown", e => {
  if (e.key !== "Escape") return;
  if (area || drawing) { if (area) endDrag(false); return setDrawing(false); }
  if (document.querySelector("dialog[open], :popover-open")) return;
  if (!$("status-list").hidden) { openStatus(false); return $("status-top").focus({ preventScroll: true }); }
  if (!$("tray").hidden) { const back = choice?.back; hideSelection(); back?.focus({ preventScroll: true }); return; }
  if (e.target.matches("textarea,input") || e.target.isContentEditable) e.target.blur(); else if (view === "map" && picked) pick(null);
});
$("zoom-in").onclick = () => zoomBy(1.3);
$("zoom-out").onclick = () => zoomBy(1 / 1.3);
$("fit").onclick = () => { animate({ camera: frameOn(visible()), pin: null }); untouched = true; };
addEventListener("resize", () => {
  if (!nodes.length) return;
  frameDock(); showScore();
  for (const n of nodes) measure(n);
  layout(); animate({ camera: untouched ? home(nodes[0]) : null, pin: null, instant: true });
});

/* ---------- panes ---------- */

// What the window asks of the page in a pane.
if (pane) {
  if (pane.startsOn() === "map") { view = "map"; startsOnMap = true; }
  let hadFocus = null;
  const read = k => { try { return JSON.parse(store.get(k)) || []; } catch { return []; } };
  pane.join({
    notice, fillMaps,
    open(id, stay) { lookingOn = stay; if (id === mapId && $("maps").value === id) return; if (mapOption(id)) openMap(id); else listMaps(id).catch(e => notice(unreachable(e))); },
    search(text) { searchDialog.showModal(); searchQuery.value = text; $("search-form").requestSubmit(); },
    // The keyboard is here now. It goes to what had it before, or else on the full page to the prompt box.
    enter() {
      lookingOn = false;
      const back = hadFocus?.isConnected ? hadFocus : view === "read" && live && matchMedia("(hover:hover)").matches ? $("dock").querySelector("textarea") : null; hadFocus = null;
      if (document.activeElement === document.body) back?.focus({ preventScroll: true });
      look();
    },
    leave() { hadFocus = document.activeElement === document.body ? null : document.activeElement; },
    prefix: () => setPrefix(true), again() { keepMoving("↑↓←→ go to pane  ⌥↑↓←→ resize"); inWindow = true; },
    at() { const n = view === "map" && picked || focus; return { map: mapId, focus: n?.id, turn: last(n)?.id }; },
    unsent: () => unsaved.size > 0 || away.size > 0 || nodes.some(n => n.text?.trim() || n.files?.length),
    // The status of all chats and the map's line about plan usage are shown once, in the bottom left corner of the window.
    placed({ many, corner, session }) {
      $("to-sessions").querySelector("b").textContent = session;
      document.body.classList.toggle("many", many); document.body.classList.toggle("elsewhere", !corner); if (!corner) openStatus(false);
      if (!$("status").hidden) document.body.style.setProperty("--status", $("status-top").offsetWidth + "px");
      look();
    },
    // Another pane changed how something looks.
    changed(key) {
      if (key === "cards:" + mapId) { links = new Map(read(key)); regroupNow(); }
      else if (key === "archived:" + mapId) { archive = new Set(read(key)); nodes.forEach(refresh); if (picked && archived(picked)) picked = null; layout(); paint(); animate({ camera: null, pin: null }); }
      else if (key === "settings") nodes.forEach(fillForms);
      else if (key === "colors") recent = read(key);
      else if (key === scoreKey()) showScore();
      else if (key === "bare") showBare();
    },
  });
  $("to-maps").hidden = false; $("to-maps").onclick = () => pane.run("maps");
  $("to-sessions").hidden = false; $("to-sessions").onclick = () => pane.run("sessions");
  $("to-split").hidden = false; $("splits").querySelector("[data-run=browser]").hidden = !pane.browses();
  $("splits").addEventListener("beforetoggle", e => { const r = $("to-split").getBoundingClientRect(); Object.assign($("splits").style, { left: Math.max(8, Math.min(r.left, innerWidth - 270)) + "px", top: r.bottom + 8 + "px" }); $("to-split").setAttribute("aria-expanded", e.newState === "open"); });
  $("splits").onclick = e => { const b = e.target.closest("button"); if (b) { $("splits").hidePopover(); pane.run(b.dataset.run); } };
  addEventListener("focus", () => pane.entered()); addEventListener("pointerdown", () => pane.entered(), true); addEventListener("blur", () => pane.left());
}

/* ---------- start ---------- */

async function start() {
  await document.fonts.load('15px "Instrument Sans"').catch(() => {});
  try {
    if (!location.protocol.startsWith("http")) throw 0;
    const res = await fetch("/api/maps");
    if (!res.ok || !(res.headers.get("content-type") || "").includes("json") || !Array.isArray((await res.json()).maps)) throw 0;
    live = true;
  } catch { live = false; }
  document.body.dataset.view = view; $("title").hidden = live; $("maps").hidden = $("less").hidden = $("manage-maps").hidden = $("new").hidden = $("import").hidden = $("draw-box").hidden = $("to-context").hidden = $("to-search").hidden = !live;
  if (live) {
    showBare();
    Notes.start({ api, notice, newId, cam, spot, byTurn, archived, shown, moved, page: PAGE_ID, map: () => mapId, nodes: () => nodes, boxes: () => boxes, drawing: () => drawing, remember: rememberMapEdit,
      tray: (rect, what, byKey) => { showTray(rect, { ...what, now: toHex(what.now) }); if (byKey) $("swatches").firstChild.focus({ preventScroll: true }); },
      beside: () => { const a = here(); return a ? { of: a.to } : { x: (room() / 2 - cam.x) / cam.k, y: (innerHeight / 2 - cam.y) / cam.k }; },
      reveal: s => { untouched = false; animate({ camera: panTo(s.to), pin: null }); } });
    Guide.start({ api, notice, store, page: PAGE_ID, codexModels: () => modelGroups().filter(([label]) => label.startsWith("Codex") || label === "OpenAI, API key").map(([label, models]) => [label, models.map(([id, name]) => [id.replace(/^openai:/, "codex-api:"), name])]), models: Object.entries(NAMES).filter(([v]) => v !== "default"), at: () => ({ map: mapId, chat: chatOf(...(n => [n, n?.turns[0]])(view === "map" && picked || focus)) }),
      resized: () => { if (!nodes.length) return; showScore(); for (const n of nodes) measure(n); layout(); animate({ camera: untouched ? home(nodes[0]) : null, pin: null }); frameDock(); } });
    return listMaps();
  }
  $("title").textContent = window.SAMPLE.title;
  load(window.SAMPLE);
}
// Formula fonts load after their first use, and change what fits in a card.
document.fonts.addEventListener("loadingdone", () => { for (const n of nodes) if (!n.opened) fillBrief(n); });

/* ---------- keyword search ---------- */

const searchDialog = $("keyword-search"), searchQuery = $("search-query"), searchResults = $("search-results"), searchStatus = $("search-status");
let searchRequest = 0;
$("to-search").onclick = () => { searchDialog.showModal(); searchQuery.select(); };
$("search-close").onclick = () => searchDialog.close();
$("search-form").onsubmit = async event => {
  event.preventDefault();
  const query = searchQuery.value.trim();
  if (!query) return;
  const request = ++searchRequest;
  searchResults.replaceChildren();
  searchStatus.textContent = "Searching…";
  try {
    const { results, more } = await api("search", { query });
    if (request !== searchRequest) return;
    searchStatus.textContent = more ? "Showing the first 100 matches. Enter a more specific search to narrow the results."
      : results.length ? plural(results.length, "matching turn") : "No matching turns.";
    for (const result of results) {
      const item = document.createElement("li"), button = document.createElement("button");
      button.type = "button";
      const title = document.createElement("strong"), detail = document.createElement("small"), snippet = document.createElement("span"), mark = document.createElement("mark");
      title.textContent = result.chatTitle || "Untitled chat";
      detail.textContent = `${result.mapTitle} · ${result.field}`;
      mark.textContent = result.quote;
      snippet.append(result.before, mark, result.after);
      button.append(title, detail, snippet);
      button.onclick = () => { searchDialog.close(); onEvent.guideGo(result); };
      item.append(button);
      searchResults.append(item);
    }
  } catch (err) {
    if (request === searchRequest) searchStatus.textContent = err.message;
  }
};

start();
}
