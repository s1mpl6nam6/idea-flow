// Post-its on a map: notes and to-do lists that the person puts beside chats. Chats do not get them, the guide can read them.
// note { id, kind: note or todo, title, text, items: [{ id, text, done }], color, x, y, w, h, by, at }
//      title and items are for to-do lists, text is for notes. at = when its words last changed
//      by = what it lies next to { turn or box, sx, sy, dx, dy }, so that it moves along: dx, dy from that card's or
//           box's left top corner, or with sx, sy = 1 from its right or bottom side. null = it lies on its own at x, y
const LIMITS = { x: [-1e7, 1e7], y: [-1e7, 1e7], w: [100, 4000], h: [70, 4000] };
const line = (s, max) => String(s).replace(/\s*\n\s*/g, " ").slice(0, max);

// Makes the note `b.note` (needs `b.kind`), changes what `b` holds of it, or removes it (`gone`). Returns it, or null once removed.
exports.change = (m, b, { need, goodId, goodColor }) => {
  need(goodId(b.note), "Bad note id."); const list = m.notes ||= [];
  let n = list.find(x => x.id === b.note);
  if (b.gone) { m.notes = list.filter(x => x !== n); return null; }
  const next = n ? { ...n } : { id: b.note, kind: need(["note", "todo"].includes(b.kind) && b.kind, "That note was deleted.", 404), title: "", text: "", items: [], color: null, x: 0, y: 0, w: 240, h: 200, by: null, at: Date.now() };
  need(n || list.length < 1000, "This map has too many notes.");
  for (const [k, [min, max]] of Object.entries(LIMITS)) if (k in b) { need(Number.isFinite(b[k]), "Bad position."); next[k] = Math.round(Math.min(max, Math.max(min, b[k]))); }
  if ("by" in b) {
    const y = b.by; if (y) need(goodId(y.turn || y.box) && Number.isFinite(y.dx) && Number.isFinite(y.dy), "Bad position.");
    next.by = y ? { ...(y.turn ? { turn: y.turn } : { box: y.box }), sx: y.sx ? 1 : 0, sy: y.sy ? 1 : 0, dx: Math.round(y.dx), dy: Math.round(y.dy) } : null;
  }
  if ("color" in b) { need(!b.color || goodColor(b.color), "Unknown color."); next.color = b.color || null; }
  if (typeof b.title === "string") next.title = line(b.title, 200);
  if (typeof b.text === "string") { need(b.text.length <= 50000, "This note is too long."); next.text = b.text; }
  if ("items" in b) {
    need(Array.isArray(b.items) && b.items.length <= 1000 && b.items.every(i => goodId(i?.id) && typeof i.text === "string"), "Bad list.");
    next.items = b.items.map(i => ({ id: i.id, text: line(i.text, 5000), done: !!i.done }));
  }
  if (["title", "text", "items"].some(k => k in b)) next.at = Date.now();
  if (n) Object.assign(n, next); else list.push(n = next);
  return n;
};

const left = n => n.items.filter(i => !i.done).length;
exports.left = left;
exports.nameOf = n => (n.kind === "todo" ? n.title || n.items[0]?.text : n.text.trim().split("\n")[0]) || (n.kind === "todo" ? "Empty to-do list" : "Empty note");
exports.words = n => n.kind === "todo" ? [n.title, ...n.items.map(i => `[${i.done ? "x" : " "}] ${i.text}`)].filter(Boolean).join("\n") : n.text;
