// Post-its on the map: notes and to-do lists. Each lies next to a card or a box and moves along with it. The server's
// notes.js says what one holds.
const Notes = (() => {
  const $ = id => document.getElementById(id);
  const SIZE = { note: [240, 200], todo: [260, 230] }, MIN = [120, 90], NEAR = 500, SMALLEST = 14;
  const DROP = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8S3.4 6.8 3.4 9.9a4.6 4.6 0 0 0 9.2 0C12.6 6.8 8 1.8 8 1.8Z"/></svg>`, CROSS = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 3.5 9 9m0-9-9 9"/></svg>`;
  let list = [], app = null, top = 0, drag = null;
  // app = { api, notice, page, newId, map, cam, room, spot, nodes, boxes, byTurn, archived, shown, tray, redraw, moved, beside, drawing, remember }
  const find = id => list.find(n => n.id === id), editable = el => el?.closest?.(".note textarea,.note input,.note [contenteditable]");
  const editing = n => n.el.contains(document.activeElement) && editable(document.activeElement);

  /* saving: changes are collected for a moment, and sent one after the other */

  function change(n, data, wait = 0) {
    Object.assign(n, data); Object.assign(n.unsent ||= {}, data);
    clearTimeout(n.timer); n.timer = setTimeout(() => send(n), wait);
  }
  async function send(n) {
    clearTimeout(n.timer); if (!n.unsent || n.sending) return;
    const data = n.unsent; n.unsent = null; n.sending = true; let ok = false, lost = false;
    try { await app.api(`maps/${n.map}/note`, { note: n.id, page: app.page, ...data }); ok = true; }
    catch (e) { lost = e instanceof TypeError; app.notice(lost ? "Cannot reach the server, so your note is not saved yet. Is it still running?" : e.message); }
    n.sending = false;
    if (lost) { n.unsent = { ...data, ...n.unsent }; n.timer = setTimeout(() => send(n), 5000); }
    else if (ok && n.unsent) send(n);
  }
  addEventListener("pagehide", () => {
    for (const n of list) if (n.unsent) { fetch(`/api/maps/${n.map}/note`, { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ note: n.id, page: app.page, ...n.unsent }) }).catch(() => {}); n.unsent = null; }
  });

  /* undo: what a note held before and after each edit goes to the history of the map */

  const PLACE = ["x", "y", "w", "h", "by"], WORDS = ["title", "text", "items", "color"], removed = new Map();      // removed = deleted here, by id
  const byOf = b => b ? { ...(b.turn ? { turn: b.turn } : { box: b.box }), sx: +!!b.sx, sy: +!!b.sy, dx: b.dx, dy: b.dy } : null;
  const facts = n => ({ kind: n.kind, title: n.title || "", text: n.text || "", items: (n.items || []).map(i => ({ id: i.id, text: i.text, done: !!i.done })), color: n.color || null, x: n.x, y: n.y, w: n.w, h: n.h, by: byOf(n.by) });
  const same = (a, b, keys) => keys.every(k => JSON.stringify(a[k]) === JSON.stringify(b[k]));
  // Makes one step for Ctrl+Z of all that changed since the last one. n.base = the facts then, or null if there was no note.
  function commit(n, gone = false) {
    const was = n.base, now = gone ? null : facts(n), { id } = n; n.base = now;
    if (was && now ? !same(was, now, [...PLACE, ...WORDS]) : was || now) app.remember(redo => redo ? turn(id, was, now) : turn(id, now, was), n.map);
  }
  // Turns a note that is still as in `from` into `to`. What was changed since stays.
  function turn(id, from, to) {
    let n = find(id);
    if (!from) {
      if (n) return false;
      n = removed.get(id); removed.delete(id);
      if (n) { Object.assign(n, to, { held: null }); const b = n.el.querySelector("[data-do=gone]"); delete b.dataset.sure; b.innerHTML = CROSS; $("notes").append(n.el); list.push(n); show(n); } else n = build({ id, ...to });
      n.unsent = { gone: false, ...to }; send(n);
    } else if (!n || n.held) return false;
    else if (!to) remove(n);
    else {
      const now = facts(n), data = {};
      for (const keys of [PLACE, ...WORDS.map(k => [k])]) if (!same(from, to, keys) && same(now, from, keys)) for (const k of keys) data[k] = to[k];
      if (!Object.keys(data).length) return false;
      change(n, data); show(n);
    }
    n.base = to && facts(n); draw(); return true;
  }
  function remove(n) { drop(n); removed.set(n.id, n); n.unsent = { gone: true }; send(n); }

  /* where they are */

  const anchor = n => !n.by ? null : (n.by.box ? app.boxes().find(b => b.id === n.by.box) : app.byTurn(n.by.turn)) || null;
  const beside = (n, a, r) => ({ x: r.x + (n.by.sx ? r.w : 0) + n.by.dx, y: r.y + (n.by.sy ? r.h : 0) + n.by.dy, w: n.w, h: n.h });
  const hides = a => a.turns && app.archived(a);
  function draw() {
    for (const n of list) {
      const l = n.lost; if (l && !n.held && !n.by && n.x === l.x && n.y === l.y && anchor(l.was)) { change(n, l.was); n.lost = null; if (n.base) Object.assign(n.base, l.was); }      // undo brought its box back
      let r = n.held, o = 1; const a = anchor(n), s = n.el.style;
      if (!r && a) { r = beside(n, a, a); o = hides(a) ? 0 : a.o; }
      else if (!r && n.by) { r = n.live || n; n.lost = { x: r.x, y: r.y, was: { x: n.x, y: n.y, by: n.by } }; change(n, { x: r.x, y: r.y, by: null }); if (n.base) Object.assign(n.base, { x: r.x, y: r.y, by: null }); }       // its chat or box is gone: it stays where it was
      r ||= n; n.live = { x: r.x, y: r.y, w: r.w, h: r.h };
      s.visibility = o < 0.01 ? "hidden" : ""; if (o < 0.01) continue;
      s.opacity = o; s.transform = `translate(${r.x}px,${r.y}px)`; s.width = r.w + "px"; s.height = r.h + "px";
    }
  }
  const target = n => { const a = anchor(n); return { to: a ? beside(n, a, a.to) : { x: n.x, y: n.y, w: n.w, h: n.h } }; };
  const targets = () => list.filter(n => { const a = anchor(n); return !a || (a.to?.o && !hides(a)); }).map(target);
  // What a note put down at `r` belongs to: the nearest card, or a box if it lies outside of it and that is nearer.
  function nearest(r) {
    const mx = r.x + r.w / 2, my = r.y + r.h / 2, inside = b => !b.small && mx > b.x && mx < b.x + b.w && my > b.y && my < b.y + b.h;
    const all = [...app.nodes().filter(n => n.turns.length && app.shown(n) && !app.archived(n)), ...app.boxes().filter(b => b.to?.o && !inside(b))];
    let best = null, least = Infinity;
    for (const a of all) {
      const gap = Math.hypot(Math.max(a.x - r.x - r.w, r.x - a.x - a.w, 0), Math.max(a.y - r.y - r.h, r.y - a.y - a.h, 0)); if (gap > NEAR) continue;
      const d = gap + Math.hypot(a.x + a.w / 2 - mx, a.y + a.h / 2 - my) / 1e4; if (d < least) { least = d; best = a; }
    }
    if (!best) return null;
    const sx = r.x >= best.x + best.w ? 1 : 0, sy = r.y >= best.y + best.h ? 1 : 0;
    return { ...(best.turns ? { turn: best.turns[0].id } : { box: best.id }), sx, sy, dx: Math.round(r.x - best.x - (sx ? best.w : 0)), dy: Math.round(r.y - best.y - (sy ? best.h : 0)) };
  }
  function putDown(n, r) { r = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Math.round(v)])); n.held = null; change(n, { ...r, by: nearest(r) }); draw(); commit(n); }

  /* what they show */

  // The words are as large as the note has room for, so making it larger makes them larger too.
  function fit(n) {
    const body = n.body, { w, h } = n.held || n, size = v => n.el.style.fontSize = v + "px";
    let lo = SMALLEST, hi = Math.round(Math.max(lo, Math.min(160, w / (n.kind === "todo" ? 14 : 11), h / 7)));
    n.el.style.width = w + "px"; n.el.style.height = h + "px";
    while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); size(mid); if (body.scrollHeight <= body.clientHeight + 1) lo = mid; else hi = mid - 1; }
    size(lo);
  }
  function show(n) {
    n.el.dataset.kind = n.kind;
    if (n.color) { n.el.dataset.color = n.color; n.el.style.setProperty("--tone", n.color); } else delete n.el.dataset.color;
    if (!editing(n)) {
      if (n.kind === "note") n.body.value = n.text;
      else { n.name.value = n.title; n.body.replaceChildren(...n.items.map(row)); blank(n); }
    }
    count(n); fit(n);
  }
  function count(n) {
    if (n.kind !== "todo") return;
    const all = n.items.length, done = n.items.filter(i => i.done).length;
    n.el.querySelector(".tally").textContent = all ? `${done}/${all}` : ""; n.el.style.setProperty("--done", all ? `${100 * done / all}%` : "0%");
  }
  function build(data) {
    const el = document.createElement("div"), n = { ...data, el, map: app.map(), base: facts(data) }, todo = n.kind === "todo";
    el.className = "note"; el.dataset.id = n.id; el.setAttribute("role", "group"); el.setAttribute("aria-label", todo ? "To-do list" : "Note");
    el.innerHTML = `<div class="strip">${todo ? `<input maxlength="200" placeholder="To-do" aria-label="Name of the list" spellcheck="false" autocomplete="off"><span class="tally"></span>` : ""}<div class="tools"><button data-do="color" title="Color" aria-label="Color">${DROP}</button><button data-do="gone" title="Delete" aria-label="Delete">${CROSS}</button></div></div>
      ${todo ? `<ul class="words"></ul>` : `<textarea class="words" placeholder="Write a note" aria-label="Note" maxlength="50000"></textarea>`}<div class="corner" title="Drag to resize"></div>`;
    n.body = el.querySelector(".words"); n.name = el.querySelector(".strip input");
    if (todo) { n.name.oninput = () => change(n, { title: n.name.value }, 400); n.name.onkeydown = e => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); caret(n.body.querySelector("[contenteditable]")); } }; listen(n); }
    else n.body.oninput = () => { change(n, { text: n.body.value }, 400); fit(n); };
    el.addEventListener("focusout", () => { if (n.unsent && !n.held) send(n); if (find(n.id) === n && !n.held) commit(n); });
    el.addEventListener("click", e => { const b = e.target.closest("[data-do]"); if (b) press(n, b, !e.detail); });
    el.addEventListener("pointerdown", e => grab(e, n));
    // A press on words that are not being edited may be the start of a drag, so it does not put the cursor there yet.
    el.addEventListener("mousedown", e => { if (!e.target.closest("button") && !(editable(e.target) && editable(e.target) === document.activeElement)) e.preventDefault(); });
    $("notes").append(el); list.push(n); show(n); return n;
  }
  const empty = n => n.kind === "todo" ? !n.title && !n.items.length : !n.text.trim();
  function press(n, b, byKey) {
    if (b.dataset.do === "color") {
      const set = color => { change(n, { color }); show(n); commit(n); };
      return app.tray(b.getBoundingClientRect(), { below: true, now: n.color, color: set, clear: n.color && (() => set(null)), back: byKey ? b : null }, byKey);
    }
    if (empty(n) || b.dataset.sure) { commit(n); commit(n, true); return remove(n); }
    b.dataset.sure = 1; b.textContent = "Delete?"; setTimeout(() => { delete b.dataset.sure; b.innerHTML = CROSS; }, 4000);
  }
  function drop(n) { clearTimeout(n.timer); list = list.filter(x => x !== n); n.el.remove(); }      // in this order: removing it takes the cursor out, which must not count as an edit

  /* to-do lists: a row for each thing to do, and an empty one at the end for the next */

  function row(i = { id: app.newId(), text: "", done: false }) {
    const li = document.createElement("li"); li.dataset.id = i.id;
    li.innerHTML = `<button role="checkbox" aria-label="Done"></button><span contenteditable="plaintext-only" role="textbox" aria-label="To do" spellcheck="false"></span>`;
    li.lastChild.textContent = i.text; tick(li, i.done); return li;
  }
  function tick(li, on) { li.classList.toggle("done", on); li.firstChild.setAttribute("aria-checked", on); }
  const said = li => li.lastChild.textContent.replace(/\s+/g, " ").trim();
  function blank(n) { const end = n.body.lastElementChild; if (!end || said(end)) n.body.append(row()); }
  function caret(el) { el.focus({ preventScroll: true }); if (el.matches("textarea,input")) el.setSelectionRange(el.value.length, el.value.length); else { const s = getSelection(); s.selectAllChildren(el); s.collapseToEnd(); } }
  function listen(n) {
    const ul = n.body, read = wait => { blank(n); change(n, { items: [...ul.children].filter(said).map(li => ({ id: li.dataset.id, text: said(li), done: li.classList.contains("done") })) }, wait); count(n); fit(n); };
    ul.addEventListener("input", () => read(400));
    ul.addEventListener("click", e => { const b = e.target.closest("[role=checkbox]"), li = b?.parentElement; if (!li) return; if (!said(li)) return caret(li.lastChild); tick(li, !li.classList.contains("done")); read(0); commit(n); });
    ul.addEventListener("keydown", e => {
      const li = e.target.closest("li"); if (e.isComposing || e.target !== li?.lastChild) return;
      const go = to => { e.preventDefault(); if (to) caret(to.lastChild); }, s = getSelection();
      if (e.key === "Enter") {
        if (!said(li)) return go(ul.lastElementChild);
        const next = li.nextElementSibling; if (next && !said(next)) return go(next);
        const add = row(); li.after(add); go(add); fit(n);
      } else if (e.key === "Backspace" && !li.lastChild.textContent && li.previousElementSibling) { const to = li.previousElementSibling; go(to); if (li.nextElementSibling) li.remove(); read(400); }
      else if (e.key === "ArrowUp" && s.isCollapsed && !s.focusOffset) go(li.previousElementSibling);
      else if (e.key === "ArrowDown" && s.isCollapsed && s.focusOffset >= (s.focusNode.length ?? 0)) go(li.nextElementSibling);
    });
    // Several lines become several things to do.
    ul.addEventListener("paste", e => {
      const li = e.target.closest("li"), lines = (e.clipboardData?.getData("text/plain") || "").split(/\r?\n/).map(l => l.replace(/^\s*(?:[-*•]\s+)?(?:\[[ xX]?\]\s*)?/, "").trim()).filter(Boolean);
      if (!li || lines.length < 2) return; e.preventDefault();
      let at = li; if (!said(li)) li.lastChild.textContent = lines.shift();
      for (const text of lines) { const add = row({ id: app.newId(), text, done: false }); at.after(add); at = add; }
      caret(at.lastChild); read(0);
    });
    ul.addEventListener("focusout", () => setTimeout(() => { for (const li of [...ul.children].slice(0, -1)) if (!said(li) && !li.contains(document.activeElement)) li.remove(); fit(n); }));
  }

  /* moving, resizing and making them */

  let pointed = null;                                      // the card or box that a note being dragged will belong to
  function point(by) {
    const el = by && (by.box ? app.boxes().find(b => b.id === by.box) : app.byTurn(by.turn))?.el || null; if (el === pointed) return;
    pointed?.classList.remove("joins"); el?.classList.add("joins"); pointed = el;
  }

  function grab(e, n) {
    if (app.drawing() || e.button > 0) return;             // drawing a box goes over notes, and so does panning with the middle button
    e.stopPropagation(); if (drag) return;
    const field = editable(e.target); if (e.target.closest("button") || (field && field === document.activeElement)) return;
    start(e, n, e.target.closest(".corner") ? "size" : "move", field);
  }
  function start(e, n, how, field = null) {
    const p = app.spot(e), r = n.held || n.live; n.el.style.zIndex = ++top;
    drag = { n, how, field, id: e.pointerId, from: p, was: { ...r }, at: [e.clientX, e.clientY], moved: how === "new" };
  }
  addEventListener("pointermove", e => {
    if (e.pointerId !== drag?.id) return;
    const { n, how, was, from, at, kind } = drag, far = Math.hypot(e.clientX - at[0], e.clientY - at[1]) >= 5;
    if (kind) { if (far) make(kind, app.spot(e), e); return; }      // pulled off the pad
    if (!drag.moved && !far) return;
    if (!drag.moved) { drag.moved = true; app.moved(); n.el.classList.add("held"); }
    const p = app.spot(e), dx = p.x - from.x, dy = p.y - from.y;
    n.held = how === "size" ? { ...was, w: Math.max(MIN[0], was.w + dx), h: Math.max(MIN[1], was.h + dy) } : { ...was, x: was.x + dx, y: was.y + dy };
    if (how === "size") fit(n); draw(); point(nearest(n.held));
  });
  for (const type of ["pointerup", "pointercancel"]) addEventListener(type, e => {
    if (e.pointerId !== drag?.id) return;
    const d = drag, { n, how, field, moved } = d; drag = null; point(null); if (d.kind) return;
    n.el.classList.remove("held");
    if (how === "new" && (type === "pointercancel" || $("pad").contains(document.elementFromPoint(e.clientX, e.clientY)?.closest("#pad")))) return drop(n);   // put back
    if (moved && type === "pointercancel") { n.held = null; fit(n); return draw(); }
    if (moved) { putDown(n, n.held); if (how === "size") fit(n); if (how === "new") write(n); }
    else if (how === "move") caret(field || (n.kind === "note" ? n.body : n.body.lastElementChild.lastChild));
  });
  const write = n => caret(n.kind === "note" ? n.body : n.body.querySelector("[contenteditable]"));
  function fresh(kind, x, y) {
    const k = Math.min(4, Math.max(1, 0.75 / app.cam.k)), [w, h] = SIZE[kind].map(v => Math.round(v * k));      // large enough to read when zoomed out
    const data = { kind, title: "", text: "", items: [], color: null, w, h, x: Math.round(x - w / 2), y: Math.round(y - h / 2), by: null }, n = build({ id: app.newId(), ...data });
    n.unsent = data; n.base = null; return n;
  }
  function make(kind, p, e) {
    const n = fresh(kind, p.x, p.y); n.held = { x: n.x, y: n.y, w: n.w, h: n.h }; n.el.classList.add("held");
    drag = null; pulled = true; start(e, n, "new"); app.moved(); draw();
  }
  // The nearest place to the right of `a`, to its left or under it that covers no card, box or note.
  function free(a, { w, h }) {
    const holds = b => a.x + a.w / 2 > b.x && a.x + a.w / 2 < b.x + b.w && a.y + a.h / 2 > b.y && a.y + a.h / 2 < b.y + b.h;
    const taken = [...app.nodes().filter(n => app.shown(n) && !app.archived(n)).map(n => n.to || n), ...app.boxes().filter(b => b.to?.o).map(b => b.to).filter(b => !holds(b)), ...list.map(n => n.live).filter(Boolean)];
    const right = a.x + a.w + 24, left = a.x - w - 24, under = a.y + a.h + 24;
    for (let d = 0; d <= 2000; d += 40) for (const [x, y] of [[right, a.y + d], [left, a.y + d], [a.x, under + d]])
      if (!taken.some(t => x < t.x + t.w + 8 && t.x < x + w + 8 && y < t.y + t.h + 8 && t.y < y + h + 8)) return { x, y };
    return { x: right, y: a.y };
  }
  // Without dragging: beside the selected card, or in the middle of the screen.
  function add(kind) {
    const c = app.beside(), n = fresh(kind, 0, 0), r = { x: c.x - n.w / 2, y: c.y - n.h / 2, w: n.w, h: n.h, ...(c.of && free(c.of, n)) };
    while (list.some(o => o !== n && o.live && Math.abs(o.live.x - r.x) < 20 && Math.abs(o.live.y - r.y) < 20)) { r.x += 28; r.y += 28; }
    n.el.style.zIndex = ++top; putDown(n, r); write(n); app.reveal(target(n));
  }
  let pulled = false;                                      // the last press on the pad became a drag, so it is not a click
  for (const b of $("pad").querySelectorAll("button")) {
    b.onpointerdown = e => { if (e.button || drag) return; e.preventDefault(); drag = { kind: b.dataset.kind, id: e.pointerId, at: [e.clientX, e.clientY] }; pulled = false; };
    b.onclick = e => { if (!e.detail || !pulled) add(b.dataset.kind); };
  }
  for (const type of ["click", "dblclick"]) $("notes").addEventListener(type, e => e.stopPropagation());

  // Takes over what the server has. Edits made here so far stay a step of their own.
  function renew(n, data) { if (n.base) commit(n); Object.assign(n, data); n.base = facts(n); show(n); }

  return { draw, targets, target, find, anchor, add, busy: () => !!drag,
    // All notes of a map. Words that are being written or not saved yet stay.
    fill(notes) {
      const pending = id => removed.get(id)?.sending || removed.get(id)?.unsent;      // deleted here, and the server does not know yet
      const map = app.map(), keep = n => n.map === map && (n.unsent || n.sending || n.held);
      for (const n of [...list]) if (n.map !== map) { if (n.base) commit(n); send(n); drop(n); } else if (!notes.some(x => x.id === n.id) && !keep(n)) drop(n);
      for (const x of notes) { const n = find(x.id); if (!n) { if (!pending(x.id)) build(x); } else if (!keep(n)) renew(n, x); else if (n.unsent) send(n); }
    },
    on: {
      note({ note, page }) { if (page === app.page) return; const n = find(note.id); if (!n) build(note); else if (!n.unsent && !n.held) renew(n, note); draw(); },
      noteGone({ id, page }) { const n = page !== app.page && find(id); if (n) drop(n); },
    },
    call(n) { n.el.style.zIndex = ++top; n.el.classList.add("called"); setTimeout(() => n.el.classList.remove("called"), 4000); },
    // Whether scrolling over a note is for its words, and not for the map.
    scrolls(el) { const n = find(el.closest(".note")?.dataset.id); return !!n && !!editing(n) && n.body.scrollHeight > n.body.clientHeight + 1; },
    start(with_) { app = with_; $("pad").hidden = false; } };
})();
