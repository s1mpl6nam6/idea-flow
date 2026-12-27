// The window: one or more panes, split as in tmux. Each pane is a frame with the whole page (index.html), so it has its
// own map, view and camera, or a terminal (terminal.html). Frames never move within the document, since that would load them again. They are placed over
// each other's edges by coordinates instead.
window.Panes = (() => {
  const $ = id => document.getElementById(id);
  const GAP = 6, MIN = { w: 320, h: 260 }, STEP = 40;
  const store = openStore(), panes = new Map();            // id -> { id, el, frame, name, used, listens, page = what the page in it can do }
  // How the window is divided: the id of a pane, or { way: "|" or "-", at: the share of the first, a, b }.
  let tree, active, zoomed = false, clock = 0;
  const rects = new Map();                                 // id -> where its pane is, also while another is zoomed

  /* what is saved. Every pane has its own copy of these, and the plain name has the latest of any */

  const OWN = new Set(["map", "focus", "focus-turn", "guide", "view"]), own = (id, k) => `pane:${id}:${k}`;
  const isTerm = id => store.get(own(id, "kind")) === "terminal";
  const storeOf = id => ({
    get: k => OWN.has(k) ? store.get(own(id, k)) ?? store.get(k) : store.get(k),
    set(k, v) {
      if (OWN.has(k)) store.set(own(id, k), v);
      store.set(k, v); if (k === "bare") layout();
      if (!OWN.has(k)) for (const p of panes.values()) if (p.id !== id) p.page?.changed(k);
    },
  });
  const save = () => store.set("panes", JSON.stringify({ tree, active }));
  const ids = t => typeof t === "string" ? [t] : [...ids(t.a), ...ids(t.b)];
  function saved() {
    const good = t => typeof t === "string" ? /^\d{1,3}$/.test(t) : (t.way === "|" || t.way === "-") && t.at > 0 && t.at < 1 && good(t.a) && good(t.b);
    try { const s = JSON.parse(store.get("panes")), all = good(s.tree) && ids(s.tree); if (all && new Set(all).size === all.length) return { tree: s.tree, active: all.includes(s.active) ? s.active : all[0] }; } catch {}
    return { tree: "1", active: "1" };
  }

  /* where everything is */

  const edit = (t, id, put) => t === id ? put : typeof t === "string" ? t : { ...t, a: edit(t.a, id, put), b: edit(t.b, id, put) };
  const without = (t, id) => typeof t === "string" ? t : t.a === id ? t.b : t.b === id ? t.a : { ...t, a: without(t.a, id), b: without(t.b, id) };
  // The least room a part of the window needs.
  function needs(t, side) {
    if (typeof t === "string") return MIN[side];
    const a = needs(t.a, side), b = needs(t.b, side); return (t.way === "|") === (side === "w") ? a + GAP + b : Math.max(a, b);
  }
  function place(t, r, dividers) {
    if (typeof t === "string") { rects.set(t, r); return dividers; }
    const across = t.way === "|", side = across ? "w" : "h", start = across ? "x" : "y", size = r[side] - GAP, a = Math.round(size * t.at);
    dividers.push({ t, side, start, size, from: r[start], rect: { ...r, [start]: r[start] + a, [side]: GAP } });
    place(t.a, { ...r, [side]: a }, dividers);
    return place(t.b, { ...r, [start]: r[start] + a + GAP, [side]: size - a }, dividers);
  }
  const put = (el, r) => Object.assign(el.style, { left: r.x + "px", top: r.y + "px", width: r.w + "px", height: r.h + "px" });
  const whole = () => ({ x: 0, y: 0, w: innerWidth, h: innerHeight });
  const lines = [];                                        // the divider elements, used again so that one can be held
  function layout() {
    const many = panes.size > 1, list = place(tree, whole(), []);
    const maps = [...panes.keys()].filter(id => !isTerm(id));
    // Without a map in sight only the title bar has buttons.
    document.body.classList.toggle("split", many || !maps.length); document.body.classList.toggle("bare", maps.length > 0 && store.get("bare") === "1");
    // The status of all chats is in the map closest to the bottom left corner.
    const low = id => { const r = rects.get(id); return r.y + r.h; }, corner = zoomed ? active : maps.sort((a, b) => low(b) - low(a) || rects.get(a).x - rects.get(b).x)[0];
    while (lines.length < list.length) lines.push(divider());
    lines.forEach((el, i) => {
      const d = el.now = list[i]; el.hidden = !d || zoomed; if (!d) return;
      put(el, d.rect); el.ariaOrientation = d.side === "w" ? "vertical" : "horizontal"; el.ariaValueNow = Math.round(d.t.at * 100);
    });
    [...panes.values()].forEach(p => {
      const on = p.id === active, r = rects.get(p.id), big = zoomed && on;
      put(p.el, big ? whole() : r);
      p.el.classList.toggle("active", on); p.el.classList.toggle("behind", zoomed && !on);
      const zoom = p.el.querySelector("[data-run=zoom]"); zoom.ariaPressed = big;
      p.el.querySelector("b").textContent = p.id; p.el.querySelector(".name").textContent = p.name + (big ? ` (zoomed, ${panes.size - 1} more)` : "");
      p.el.ariaLabel = p.frame.title = `Pane ${p.id}${p.name ? ": " + p.name : ""}`;
      const now = { many, corner: p.id === corner, shown: !zoomed || on }, was = JSON.stringify(now);
      if (p.page && p.placed !== was) { p.placed = was; p.page.placed(now); }
    });
  }
  addEventListener("resize", layout);

  /* what can be done */

  const say = text => panes.get(active)?.page?.notice(text);
  // The keyboard goes to the page in the pane in use.
  function give() { const p = panes.get(active); p.frame.contentWindow.focus(); p.page?.enter(); }
  function use(id) {
    if (!panes.has(id)) return;
    panes.get(id).used = ++clock; if (id === active) return;
    panes.get(active)?.page?.leave();
    active = id; zoomed = false; save(); layout();
  }
  // kind = "terminal" or "map". Without it the new pane is like the one that is split.
  function split(way, id, kind = isTerm(id) ? "terminal" : "map") {
    const side = way === "|" ? "w" : "h"; zoomed = false;
    if (rects.get(id)[side] < MIN[side] * 2 + GAP) { layout(); return say("There is no room to split this pane."); }
    let n = 1; while (panes.has(String(n))) n++;
    // The new pane opens on the map, at the chat this one is on.
    const made = String(n), at = panes.get(id).page?.at() || {}, from = storeOf(id);
    for (const [k, v] of Object.entries({ map: at.map || from.get("map"), focus: at.focus || from.get("focus"), "focus-turn": at.turn ?? from.get("focus-turn"), guide: "", view: "map" })) store.set(own(made, k), v ?? "");
    // A shell starts in the folder of the terminal, chat or map it is split from.
    for (const [k, v] of Object.entries({ kind, term: "", folder: "", start: JSON.stringify(at.terminal ? { like: at.terminal, map: from.get("map") } : { map: at.map, turn: at.turn }) })) store.set(own(made, k), v);
    tree = edit(tree, id, { way, at: 0.5, a: id, b: made });
    add(made); use(made);
  }
  // sure = do not ask. A terminal that is the last pane makes room for a map.
  async function close(id, sure = false) {
    if (panes.size < 2 && !isTerm(id)) return say("This is the only pane.");
    const p = panes.get(id), lost = !sure && await p.page?.unsent(); if (!panes.has(id)) return;
    if (lost) {
      const ask = $("unsent"); if (ask.open) return;
      const [title, text, does] = isTerm(id) ? ["Close this terminal?", `${lost} is still running in it. Closing the terminal ends that.`, "Close terminal"]
        : ["Close this pane?", "It has something you wrote and did not send or save. Closing the pane discards that. The chats stay.", "Close pane"];
      $("unsent-title").textContent = title; ask.querySelector("p").textContent = text; ask.querySelector(".send").textContent = does;
      ask.returnValue = ""; ask.showModal(); await new Promise(r => ask.addEventListener("close", r, { once: true }));
      if (ask.returnValue !== "close" || !panes.has(id)) return;
    }
    if (p.listens) forget(p.listens);
    if (isTerm(id)) {
      const shell = store.get(own(id, "term")); store.set(own(id, "term"), ""); store.set(own(id, "kind"), "map");
      if (shell && !sure) fetch(`/api/terminal/${shell}/close`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", keepalive: true }).catch(() => {});
      if (panes.size < 2) { p.page = p.listens = null; p.name = ""; fill(p); return layout(); }
    }
    panes.delete(id); rects.delete(id); p.el.remove(); tree = without(tree, id);
    if (id === active) { active = null; use([...panes.values()].sort((a, b) => b.used - a.used)[0].id); }
    if (panes.size < 2) zoomed = false;
    save(); layout();
  }
  // The pane on that side, and of several the one used last. At the edge of the window it goes on at the other side, as in tmux.
  function beside(way) {
    const a = rects.get(active), across = way === "left" || way === "right", sign = way === "left" || way === "up" ? -1 : 1;
    const [s, w, t, h] = across ? ["x", "w", "y", "h"] : ["y", "h", "x", "w"];
    const list = [...panes.values()].filter(p => p.id !== active).map(p => ({ p, r: rects.get(p.id) })).filter(({ r }) => r[t] < a[t] + a[h] && r[t] + r[h] > a[t]);
    const far = ({ r }) => sign > 0 ? r[s] - a[s] - a[w] : a[s] - r[s] - r[w], ahead = list.filter(o => far(o) >= 0);
    return (ahead.length ? ahead : list).sort((x, y) => far(x) - far(y) || y.p.used - x.p.used)[0]?.p.id;
  }
  function setSplit(d, a) {                                // a = how much room the first part gets
    const low = needs(d.t.a, d.side), high = d.size - needs(d.t.b, d.side); if (low > high) return;
    d.t.at = Math.min(high, Math.max(low, a)) / d.size; layout(); save();
  }
  function grow(way) {
    if (zoomed) return;
    const side = way === "left" || way === "right" ? "w" : "h", sign = way === "left" || way === "up" ? -1 : 1;
    const near = lines.map(l => l.now).filter(d => d && d.side === side && ids(d.t).includes(active)); if (!near.length) return;
    // The innermost divider after the pane, or else the one before it.
    const d = near.findLast(d => ids(d.t.a).includes(active)) || near.at(-1); setSplit(d, d.size * d.t.at + sign * STEP);
  }
  // Every command, from the keyboard, the buttons and the menus of the desktop app.
  const KEYS = { "|": "right", "-": "down", "\\": "other-right", _: "other-down", x: "close", z: "zoom", o: "next" };
  // What a key after Ctrl+A does to the window, if anything.
  function key(e) {
    if (e.metaKey) return null;
    const way = /^Arrow/.test(e.key) && e.key.slice(5).toLowerCase();
    // With Shift the arrows move through the tree of a map. Without it they do too while there is only one pane.
    if (way) return e.ctrlKey || e.shiftKey || panes.size < 2 ? null : (e.altKey ? "grow-" : "go-") + way;
    const k = e.key.toLowerCase(); return /[|\\_-]/.test(k) || !(e.ctrlKey || e.altKey) ? Object.hasOwn(KEYS, k) && KEYS[k] : null;
  }
  async function run(what, byKey = false, id = active) {
    const [does, way] = what.split("-"), moves = does === "go" || does === "grow";
    if (does === "terminal" || does === "map") {
      // Without a way, along the longer side.
      const r = rects.get(id); split((way || (r.w > r.h * 1.4 ? "right" : "down")) === "right" ? "|" : "-", id, does);
    }
    else if (does === "other") return run((isTerm(id) ? "map" : "terminal") + (way ? "-" + way : ""), byKey, id);
    else if (does === "right" || does === "down") split(does === "right" ? "|" : "-", id);
    else if (does === "close") await close(id);
    else if (does === "zoom") { if (panes.size > 1) { const to = !(zoomed && id === active); use(id); zoomed = to; layout(); } else say("This is the only pane."); }
    else if (does === "next") { const all = ids(tree); use(all[(all.indexOf(active) + 1) % all.length]); }
    else if (does === "go") { const to = beside(way); if (to) use(to); }
    else if (does === "grow") grow(way);
    give();
    if (byKey && moves && panes.size > 1) panes.get(active).page?.again();
  }

  /* moving things with the pointer */

  function hold(el, e, move, done) {
    e.preventDefault(); el.setPointerCapture(e.pointerId); el.classList.add("held"); document.body.classList.add("held"); document.body.style.cursor = getComputedStyle(el).cursor;
    const end = ok => { el.onpointermove = el.onpointerup = el.onpointercancel = null; el.classList.remove("held"); document.body.classList.remove("held"); document.body.style.cursor = ""; done?.(ok); give(); };
    el.onpointermove = move; el.onpointerup = () => end(true); el.onpointercancel = () => end(false);
  }
  function divider() {
    const el = document.createElement("div"); el.className = "divider"; el.role = "separator"; el.tabIndex = 0; el.ariaLabel = "Size of the panes";
    el.onpointerdown = e => {
      if (e.button) return;
      const at = e => e[el.now.start === "x" ? "clientX" : "clientY"], off = at(e) - el.now.rect[el.now.start]; let due = 0, to = null;
      const apply = () => { cancelAnimationFrame(due); if (to !== null) setSplit(el.now, to); to = null; };
      // At most once per frame, as every page beside it is laid out again.
      hold(el, e, e => { to = at(e) - off - el.now.from; cancelAnimationFrame(due); due = requestAnimationFrame(apply); }, apply);
    };
    el.ondblclick = () => setSplit(el.now, el.now.size / 2);
    el.onkeydown = e => {
      const sign = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
      if (sign && !e.metaKey && !e.ctrlKey) { e.preventDefault(); setSplit(el.now, el.now.size * el.now.t.at + sign * STEP); }
    };
    $("panes").append(el); return el;
  }
  // Dragging a title bar: onto the edge of another pane puts it there, onto the middle swaps the two.
  function target(e, id) {
    const p = [...panes.keys()].find(k => { const r = rects.get(k); return k !== id && e.clientX >= r.x && e.clientX < r.x + r.w && e.clientY >= r.y && e.clientY < r.y + r.h; }); if (!p) return null;
    const r = rects.get(p), x = (e.clientX - r.x) / r.w, y = (e.clientY - r.y) / r.h;
    const [near, edge] = [[x, "left"], [1 - x, "right"], [y, "top"], [1 - y, "bottom"]].sort((a, b) => a[0] - b[0])[0];
    if (near > 0.28) return { p, rect: r };
    const w = r.w / 2, h = r.h / 2;
    return { p, edge, rect: { left: { ...r, w }, right: { ...r, x: r.x + w, w }, top: { ...r, h }, bottom: { ...r, y: r.y + h, h } }[edge] };
  }
  function drag(p, bar, e) {
    let to = null, moved = false; const from = [e.clientX, e.clientY];
    hold(bar, e, e => {
      if (!moved && Math.hypot(e.clientX - from[0], e.clientY - from[1]) < 6) return;
      moved = true; to = zoomed ? null : target(e, p.id); $("drop").hidden = !to; if (to) put($("drop"), to.rect);
    }, ok => {
      $("drop").hidden = true; if (!ok || !to) return;
      if (!to.edge) tree = edit(edit(edit(tree, p.id, "?"), to.p, p.id), "?", to.p);
      else { const first = to.edge === "left" || to.edge === "top"; tree = edit(without(tree, p.id), to.p, { way: to.edge === "left" || to.edge === "right" ? "|" : "-", at: 0.5, a: first ? p.id : to.p, b: first ? to.p : p.id }); }
      save(); layout();
    });
  }

  /* a pane */

  const button = (what, name, key, path) => `<button class="tool" data-run="${what}" aria-label="${name}"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="${path}"/></svg><span class="tip" aria-hidden="true">${name}<kbd>Ctrl+A, ${key}</kbd></span></button>`;
  const other = term => term ? button("map", "Open a map", "\\ or _", "M3 3.5h6v4H3zM11 12.5h6v4h-6zM6 7.5v7h5") : button("terminal", "Open a terminal", "\\ or _", "M2.5 3.5h15v13h-15zM5.5 7l3 3-3 3M10.5 13h4");
  const BUTTONS = button("right", "Split side by side", "|", "M2.5 3.5h15v13h-15zM10 3.5v13") + button("down", "Split stacked", "-", "M2.5 3.5h15v13h-15zM2.5 10h15")
    + button("zoom", "Zoom", "Z", "M12 3.5h4.5V8M8 16.5H3.5V12M16.5 3.5l-5 5M3.5 16.5l5-5") + button("close", "Close pane", "X", "M4.5 4.5l11 11M15.5 4.5l-11 11");
  function add(id) {
    const el = document.createElement("section"), p = { id, el, name: "", used: ++clock, page: null }; el.className = "pane";
    el.innerHTML = `<header><b></b><span class="name"></span><div></div></header><iframe allow="clipboard-read; clipboard-write; fullscreen"></iframe>`;
    p.frame = el.querySelector("iframe"); panes.set(id, p);
    const bar = el.querySelector("header");
    bar.onpointerdown = e => { if (e.button || e.target.closest("button")) return; use(id); drag(p, bar, e); };
    bar.ondblclick = e => { if (!e.target.closest("button")) run("zoom", false, id); };
    bar.onclick = e => { const b = e.target.closest("button"); if (b) run(b.dataset.run, false, id); };
    $("panes").append(el); fill(p); return p;
  }
  function fill(p) {
    const term = isTerm(p.id); p.el.querySelector("header>div").innerHTML = other(term) + BUTTONS;
    p.frame.src = term ? "/terminal.html" : "/index.html";
  }
  // What the page in a frame gets to talk to the window with.
  function of(win) {
    const p = [...panes.values()].find(p => p.frame.contentWindow === win); if (!p) return null;
    if (p.listens) forget(p.listens);                      // the frame was loaded again
    p.page = p.placed = null; const { id } = p;
    return {
      store: storeOf(id), own: { get: k => store.get(own(id, k)), set: (k, v) => store.set(own(id, k), v) }, run, key, active: () => active === id, many: () => panes.size > 1, shown: () => !zoomed || active === id,
      startsOn: () => panes.size > 1 ? store.get(own(id, "view")) : "read",
      join(page) { p.page = page; layout(); if (id === active) give(); },
      named(name) { if (p.name !== name) { p.name = name; layout(); } },
      tell(what, data) { for (const o of panes.values()) if (o !== p && what === "maps") o.page?.fillMaps(data); },
      entered() { use(id); },
      // The keyboard may have gone into a drawing or page inside another pane, which does not tell us.
      left() { setTimeout(() => { const o = [...panes.values()].find(o => o.frame === document.activeElement); if (o && o.id !== active) use(o.id); }); },
      // what = { map } or { terminal }, with an id
      listen(page, what, take, gone) { p.listens = page; return listen(page, what, take, gone); },
      ended() { close(id, true).then(give); },
      toggleBare() { store.set("bare", store.get("bare") === "1" ? "" : "1"); for (const o of panes.values()) o.page?.changed("bare"); layout(); },
    };
  }

  /* live updates: one connection for all panes, since a browser keeps only about six open to one address */

  const WINDOW = "w" + [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, "0")).join("");
  const heard = new Map(), due = new Set();                // page -> { what, take, gone, on }, and the pages whose map or terminal the server has yet to be told
  let source = null, up = false, asking = false, wired = new Set();
  function hear(page) {
    if (!source || wired.has(page)) return; wired.add(page);
    source.addEventListener(page, e => {
      const h = heard.get(page), d = JSON.parse(e.data); if (!h) return;
      if (d.type === "map") h.on = d.map.id === h.what.map; if (d.type === "all") h.on = d.id === h.what.terminal;
      if (h.on) h.take(d);                                 // until then it is still about the one before
    });
  }
  function connect() {
    source = new EventSource("/api/window/" + WINDOW); wired = new Set();
    source.onopen = () => { up = true; for (const page of heard.keys()) due.add(page); ask(); };
    source.onerror = () => { up = false; if (source.readyState === EventSource.CLOSED) setTimeout(connect, 2000); };
    for (const page of heard.keys()) hear(page);
  }
  async function ask() {
    if (asking || !up) return; asking = true;
    await null;                                            // a page that changes maps stops and starts at once
    while (up && due.size) {
      const [page] = due, h = heard.get(page); due.delete(page);
      const code = await fetch("/api/window/" + WINDOW, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ page, ...h?.what }) }).then(r => r.status, () => 0);
      if (code === 404 && h && heard.get(page) === h) h.gone();
    }
    asking = false;
  }
  function listen(page, what, take, gone) {
    const h = { what, take, gone, on: false }; heard.set(page, h); hear(page);
    due.add(page); if (!source) connect(); ask();
    return { again() { if (heard.get(page) === h) { due.add(page); ask(); } }, close() { if (heard.get(page) === h) forget(page); } };
  }
  function forget(page) { heard.delete(page); due.add(page); ask(); }

  /* start */

  // The keyboard can be on a title bar or a divider. Ctrl+A works there too.
  addEventListener("keydown", e => {
    if (e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && e.key.toLowerCase() === "a" && !$("unsent").open) { e.preventDefault(); give(); panes.get(active).page?.prefix(); }
  });
  ({ tree, active } = saved());
  // The frames ask for their pane as they load, so all of them have to be known by then.
  queueMicrotask(() => { for (const id of ids(tree)) add(id); panes.get(active).used = ++clock; layout(); });
  return { of, run };
})();
