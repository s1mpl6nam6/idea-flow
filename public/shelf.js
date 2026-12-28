// The list of maps down the left side of the window: starred ones, folders, and the rest by when they last changed.
// `host` is the window (panes.js). It says which map is open and opens others.
window.openShelf = host => {
  const $ = id => document.getElementById(id), { store } = host, WIDE = 272;
  let maps = [], folders = [], loaded = false;
  let over = false;                                        // shown on top of the panes, in a window too narrow to have both
  let editing = null;                                      // a field in the list: { map } or { folder } with an id, or { fresh: true, put: a map for the new folder }
  let drag = null, late = false, shown = "";   // late = something changed while a field or a drag was in the way
  let shut = new Set((() => { try { return JSON.parse(store.get("shelf-shut")) || []; } catch { return []; } })());

  /* where it is */

  const wanted = () => (store.get("shelf") ?? "1") === "1", docks = () => innerWidth - WIDE >= host.least();
  const visible = () => docks() ? wanted() : over;
  // How much of the window it takes from the panes.
  const room = () => docks() && wanted() ? WIDE : 0;
  function show(on) {
    if (docks()) { store.set("shelf", on ? "1" : ""); over = false; } else over = on;
    if (!on) { editing = null; $("shelf-menu").hidePopover(); }
    host.layout();
  }
  // Called whenever the panes are laid out.
  function place() {
    if (docks()) over = false;
    const on = visible(), was = !$("shelf").hidden; $("shelf").hidden = !on; $("shelf-back").hidden = !(on && over); $("shelf").classList.toggle("over", over);
    if (on) { if (!was) load(); mark(); } else shown = "";
  }
  function toggle(byKey) {
    if (!byKey) { show(!visible()); return visible() ? $("shelf-find").focus() : host.give(); }
    if (!visible()) show(true);
    $("shelf-find").focus(); $("shelf-find").select();
  }
  const leave = () => { if (over) show(false); host.give(); };

  /* what is in it */

  let notes; const say = text => { $("shelf-say").textContent = text; clearTimeout(notes); notes = setTimeout(() => $("shelf-say").textContent = "", 6000); };
  async function post(url, body = {}) {
    const res = await fetch("/api/" + url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), out = await res.json();
    if (!res.ok) throw new Error(out.error); return out;
  }
  // Does something, and shows what the server has if that fails.
  const attempt = async (url, body) => { try { return await post(url, body); } catch (e) { say(e instanceof TypeError ? "Bluetree's server does not answer." : e.message); load(); return null; } };
  async function load() { try { const res = await fetch("/api/maps"); if (res.ok) take(await res.json()); } catch {} }
  function take(list) { ({ maps, folders } = list); loaded = true; draw(); }

  const make = (tag, props = {}, ...kids) => { const el = Object.assign(document.createElement(tag), props); el.append(...kids); return el; };
  const svg = path => `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="${path}"/></svg>`;
  const act = (name, path, onclick, more = "") => { const b = make("button", { type: "button", className: "act " + more, ariaLabel: name, title: name, onclick, tabIndex: -1 }); b.innerHTML = svg(path); return b; };
  const STAR = "M10 2.8l2.2 4.6 5 .7-3.6 3.5.9 5-4.5-2.4-4.5 2.4.9-5L2.8 8.1l5-.7z", MORE = "M4.5 10h.01M10 10h.01M15.5 10h.01", FOLDER = "M2.5 5h5.5l2 2h7.5v9h-15z";
  const byId = id => maps.find(m => m.id === id), RANK = ["done", "failed", "working", "needs"], SAYS = { needs: "waits for you", working: "running", done: "has something new", failed: "failed" };
  const words = () => $("shelf-find").value.toLowerCase().split(/\s+/).filter(Boolean);

  // What the days since it changed are called.
  function since(at) {
    const now = new Date(), day = new Date(now.getFullYear(), now.getMonth(), now.getDate()), back = n => new Date(day).setDate(day.getDate() - n), then = new Date(at);
    return at >= day ? "Today" : at >= back(1) ? "Yesterday" : at >= back(7) ? "Previous 7 days" : at >= back(30) ? "Previous 30 days"
      : then.toLocaleDateString(undefined, { month: "long", ...(then.getFullYear() !== now.getFullYear() && { year: "numeric" }) });
  }
  function field(value, label, done) {
    const f = make("input", { value, maxLength: label === "Name of the map" ? 120 : 80, ariaLabel: label, placeholder: label, autocomplete: "off", spellcheck: false }); let over = false;
    const end = keep => { if (over) return; over = true; const was = editing; editing = null; const to = f.value.trim(); if (keep && to && to !== value) done(to, was); draw(true); focusOn(was); };
    f.onkeydown = e => { e.stopPropagation(); if (e.isComposing) return; if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); end(e.key === "Enter"); } };
    f.onblur = () => end(true); return f;
  }
  const focusOn = was => { if (document.activeElement === document.body || !document.activeElement) [...$("shelf-list").querySelectorAll(".to")].find(b => b.dataset.key === was?.key)?.focus(); };
  // where = the part of the list, since a starred map can also be in its folder.
  function row(m, where, note = "") {
    const key = `${where}/${m.id}`, li = make("li", { className: "map" }); li.dataset.id = m.id; li.dataset.where = where;
    if (editing?.map === m.id && editing.key === key) { li.append(field(m.title, "Name of the map", title => { m.title = title; attempt(`maps/${m.id}/rename`, { title }); })); return li; }
    const to = make("button", { type: "button", className: "to", title: m.title }); to.dataset.key = key; to.dataset.state = m.state || "";
    to.append(make("i"), make("span", { textContent: m.title || "Untitled" }), ...(note ? [make("small", { textContent: note })] : []));
    if (m.state) to.ariaLabel = `${m.title}, ${SAYS[m.state]}`;
    to.onclick = e => { pick(m.id, { beside: e.metaKey || e.ctrlKey }); };
    const star = act(m.star ? "Remove star" : "Star", STAR, () => setStar(m, !m.star), m.star ? "starred" : ""); star.ariaPressed = m.star;
    li.append(to, star, act("More", MORE, e => menu(m, key, e.currentTarget.getBoundingClientRect()), "more"));
    return li;
  }
  function part(name, drop, list, ...tools) {
    const ul = make("ul", {}, ...list), el = make("section", { ariaLabel: name }, make("header", {}, make("h3", { textContent: name }), ...tools), ul); if (drop) el.dataset.drop = drop; return el;
  }
  function folderRow(f, inside) {
    const key = "folder/" + f.id, open = !shut.has(f.id), li = make("li", { className: "folder" }); li.dataset.drop = "group:" + f.id; li.dataset.folder = f.id;
    if (editing?.folder === f.id) li.append(field(f.name, "Name of the folder", name => { f.name = name; attempt(`folders/${f.id}`, { name }); }));
    else {
      const top = inside.reduce((a, m) => RANK.indexOf(m.state) > RANK.indexOf(a) ? m.state : a, null), to = make("button", { type: "button", className: "to", title: f.name, ariaExpanded: open, onclick: () => fold(f.id) }); to.dataset.key = key; to.dataset.state = !open && top || "";
      to.innerHTML = svg(FOLDER); to.append(make("i"), make("span", { textContent: f.name }), make("small", { textContent: inside.length || "" }));
      li.append(make("div", {}, to, act("New map in this folder", "M10 4v12M4 10h12", () => fresh(f.id)), act("More", MORE, e => folderMenu(f, inside, key, e.currentTarget.getBoundingClientRect()), "more")));
    }
    if (open) li.append(make("ul", {}, ...(inside.length ? inside.map(m => row(m, "in")) : [make("li", { className: "none", textContent: "No maps yet. Drag one here." })])));
    return li;
  }
  function draw(force = false) {
    if (!visible() || !loaded) { shown = ""; return; }
    if (!force && (editing || drag)) { late = true; return; }
    const find = words(), day = new Date().toDateString();
    // Every step of a chat that works changes when its map changed last. Only draw what looks different.
    const looks = JSON.stringify([find, day, folders, [...shut], editing, maps.map(m => [m.id, m.title, m.star, m.group, m.state, since(m.updated)])]);
    if (!force && looks === shown) return mark(); shown = looks; late = false;
    const list = $("shelf-list"), had = list.contains(document.activeElement) && document.activeElement.dataset.key, at = list.scrollTop, parts = [];
    if (find.length) {
      const name = m => folders.find(f => f.id === m.group)?.name || "", hits = maps.filter(m => find.every(w => `${m.title} ${name(m)}`.toLowerCase().includes(w)));
      parts.push(part(hits.length ? "Maps" : "No map has that name", "", hits.map(m => row(m, "found", name(m)))));
      const q = $("shelf-find").value.trim(), more = make("button", { type: "button", className: "to deep", onclick: () => { if (over) show(false); host.search(q); } }); more.dataset.key = "deep"; more.innerHTML = svg("M3 8.7a5.7 5.7 0 1 0 11.4 0a5.7 5.7 0 1 0-11.4 0M13 13l4.5 4.5"); more.append(make("span", { textContent: `Search prompts and replies for “${q}”` })); if (host.searches()) parts.push(more);
    } else {
      const starred = maps.filter(m => m.star), rest = maps.filter(m => !m.star && !m.group), plus = act("New folder", "M10 4v12M4 10h12", () => name({ fresh: true })); plus.tabIndex = 0;
      const stars = part("Starred", "star", starred.map(m => row(m, "star"))); if (!starred.length) { stars.classList.add("only-drag"); stars.querySelector("ul").append(make("li", { className: "none", textContent: "Drop here to star" })); }
      parts.push(stars);
      const rows = folders.map(f => folderRow(f, maps.filter(m => m.group === f.id)));
      if (editing?.fresh) rows.unshift(make("li", { className: "folder" }, field("", "Name of the folder", async (text, was) => { const f = await attempt("folders", { name: text }); if (f && was.put) await attempt(`maps/${was.put}/group`, { group: f.id }); if (f) load(); })));
      parts.push(part("Folders", "", rows.length ? rows : [make("li", { className: "none", textContent: "Folders keep related maps together." })], plus));
      let last = null; const groups = [];
      for (const m of rest) { const s = since(m.updated); if (s !== last) { groups.push([s, []]); last = s; } groups.at(-1)[1].push(row(m, "recent")); }
      if (!groups.length) groups.push(["Recent", [make("li", { className: "none", textContent: maps.length ? "Every map is starred or in a folder." : "No maps yet." })]]);
      parts.push(...groups.map(([s, l]) => part(s, "out", l)));
    }
    list.replaceChildren(...parts); list.scrollTop = at; mark();
    if (editing) { const f = list.querySelector("input"); f?.focus(); f?.select(); f?.scrollIntoView({ block: "nearest" }); }
    else if (had) [...list.querySelectorAll(".to")].find(b => b.dataset.key === had)?.focus();
  }
  // The map in the pane in use.
  function mark() {
    const now = host.current();
    for (const li of $("shelf-list").querySelectorAll(".map")) { const on = li.dataset.id === now, b = li.querySelector(".to"); li.classList.toggle("on", on); if (b) on ? b.setAttribute("aria-current", "true") : b.removeAttribute("aria-current"); }
    const group = byId(now)?.group; for (const li of $("shelf-list").querySelectorAll(".folder")) li.classList.toggle("has", !!group && li.dataset.folder === group && shut.has(group));
  }

  /* what can be done with it */

  // stay = the keyboard stays in the list, to look through maps one after another
  function pick(id, { beside = false, stay = false } = {}) { if (over && !stay) show(false); host.open(id, beside, stay); mark(); }
  function name(what) { editing = what; if (what.fresh) $("shelf-find").value = ""; draw(true); }
  function setStar(m, on) { m.star = on; draw(); attempt(`maps/${m.id}/star`, { on }); }
  function move(m, group) { if ((m.group || null) === group) return; m.group = group; draw(); attempt(`maps/${m.id}/group`, { group }); }
  function fold(id, open = shut.has(id)) { open ? shut.delete(id) : shut.add(id); store.set("shelf-shut", JSON.stringify([...shut].filter(s => folders.some(f => f.id === s)))); draw(); }
  async function fresh(group = null) {
    const m = await attempt("maps"); if (!m) return;
    if (group) { shut.delete(group); await attempt(`maps/${m.id}/group`, { group }); }
    $("shelf-find").value = ""; await load(); pick(m.id);
  }
  async function remove(m) {
    if (!await host.sure("Delete this map?", `“${m.title}” and all its chats, boxes, notes and to-do lists are deleted permanently.`, "Delete permanently")) return;
    if (await attempt(`maps/${m.id}/delete-map`)) load();
  }
  async function removeFolder(f, inside) {
    if (inside.length && !await host.sure("Remove this folder?", `The ${inside.length === 1 ? "map" : `${inside.length} maps`} in “${f.name}” will be back in the list. Nothing is deleted.`, "Remove folder")) return;
    if (await attempt(`folders/${f.id}/delete`)) load();
  }

  /* the menu of a map or folder */

  function openMenu(key, r, ...items) {
    const box = $("shelf-menu"); box.replaceChildren(...items); box.showPopover();
    // It stays over the list, since websites cover everything else.
    box.style.left = Math.max(8, Math.min(r.right - box.offsetWidth, WIDE - box.offsetWidth - 8)) + "px"; box.style.top = Math.max(8, Math.min(r.bottom + 4, innerHeight - box.offsetHeight - 8)) + "px";
    box.back = key; box.querySelector("button").focus();
  }
  const item = (text, does, more = {}) => { const b = make("button", { type: "button", onclick: () => { $("shelf-menu").hidePopover(); does(); }, ...more }); b.setAttribute("role", more.role || "menuitem"); b.append(make("span", { textContent: text })); return b; };
  function menu(m, key, r) {
    const to = (text, group) => { const b = item(text, () => move(m, group), { role: "menuitemradio" }); b.setAttribute("aria-checked", (m.group || null) === group); return b; };
    openMenu(key, r, item("Open in a new pane", () => pick(m.id, { beside: true })), item(m.star ? "Remove star" : "Star", () => setStar(m, !m.star)), item("Rename", () => name({ map: m.id, key })),
      make("h4", { textContent: "Folder" }), to("None", null), ...folders.map(f => to(f.name, f.id)), item("New folder…", () => name({ fresh: true, put: m.id, key })),
      make("hr"), item("Delete…", () => remove(m), { className: "bad" }));
  }
  const folderMenu = (f, inside, key, r) => openMenu(key, r, item("New map in this folder", () => fresh(f.id)), item("Rename", () => name({ folder: f.id, key })), item("Remove folder", () => removeFolder(f, inside), { className: "bad" }));
  $("shelf-menu").onkeydown = e => {
    const all = [...$("shelf-menu").querySelectorAll("button")], by = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (by) { e.preventDefault(); all[(all.indexOf(document.activeElement) + by + all.length) % all.length].focus(); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); $("shelf-menu").hidePopover(); focusKey($("shelf-menu").back); }
  };
  const focusKey = key => rows().find(b => b.dataset.key === key)?.focus();

  /* the keyboard */

  const rows = () => [...$("shelf-list").querySelectorAll(".to")];
  $("shelf").onkeydown = e => {
    if (e.isComposing) return; const find = $("shelf-find"), inFind = e.target === find, b = e.target.closest(".to"), all = rows(), li = b?.closest("li"), m = li?.classList.contains("map") && byId(li.dataset.id), by = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    const stop = () => { e.preventDefault(); e.stopPropagation(); };
    if (e.key === "Escape") { stop(); if (inFind && find.value) { find.value = ""; draw(); } else leave(); return; }
    if (inFind && e.key === "Enter") { stop(); const first = words().length && all[0]; return first && (first.closest(".map") ? pick(first.closest(".map").dataset.id, { beside: e.metaKey || e.ctrlKey }) : first.click()); }
    if (by && (b || inFind)) { stop(); const to = all.indexOf(b) + by; return to < 0 ? find.focus() : all[Math.min(all.length - 1, inFind ? 0 : to)]?.focus(); }
    if (!b || e.altKey || e.key !== "Enter" && (e.metaKey || e.ctrlKey)) return;
    const folder = li?.dataset.folder, k = e.key.toLowerCase();
    if (m && e.key === "Enter") { stop(); pick(m.id, { beside: e.metaKey || e.ctrlKey }); }
    else if (m && e.key === " ") { stop(); pick(m.id, { stay: true }); }
    else if (m && k === "s") { stop(); setStar(m, !m.star); }
    else if ((m || folder) && k === "r") { stop(); name({ ...(m ? { map: m.id } : { folder }), key: b.dataset.key }); }
    else if ((m || folder) && k === "m") { stop(); li.querySelector(".more").click(); }
    else if (folder && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { stop(); fold(folder, e.key === "ArrowRight"); }
    else if (m && e.key === "ArrowLeft") { stop(); focusKey("folder/" + m.group); }
    else if (e.key === "/") { stop(); find.focus(); }
  };
  $("shelf-find").oninput = () => { editing = null; draw(); $("shelf-list").scrollTop = 0; };
  $("shelf-new").onclick = () => fresh(); $("shelf-close").onclick = () => toggle(); $("shelf-back").onclick = () => leave();

  /* dragging a map onto a folder, the starred ones or back out */

  $("shelf-list").oncontextmenu = e => { const more = e.target.closest("li.map, li.folder")?.querySelector(".more"); if (more) { e.preventDefault(); more.click(); } };
  $("shelf-list").onpointerdown = e => {
    const li = e.target.closest("li.map"), b = e.target.closest(".to"); if (!li || !b || e.button || e.pointerType === "touch" || words().length || editing) return;
    const from = [e.clientX, e.clientY], m = byId(li.dataset.id), where = li.dataset.where, ghost = $("shelf-ghost"); let target = null, timer = 0;
    const over = p => {
      const el = document.elementFromPoint(p.clientX, p.clientY)?.closest("[data-drop]"), to = el && $("shelf-list").contains(el) ? el : null;
      if (to !== target) { target?.classList.remove("into"); target = to; target?.classList.add("into"); }
    };
    b.onpointermove = p => {
      if (!drag) {
        if (Math.hypot(p.clientX - from[0], p.clientY - from[1]) < 6) return;
        drag = m; b.setPointerCapture(e.pointerId); document.body.classList.add("held", "filing"); ghost.textContent = m.title; ghost.hidden = false;
        timer = setInterval(() => { const r = $("shelf-list").getBoundingClientRect(); if (drag.y < r.top + 28) $("shelf-list").scrollTop -= 8; else if (drag.y > r.bottom - 28) $("shelf-list").scrollTop += 8; }, 30);
      }
      drag = { y: p.clientY }; ghost.style.transform = `translate(${p.clientX + 10}px,${p.clientY + 8}px)`; over(p);
    };
    const end = ok => {
      b.onpointermove = b.onpointerup = b.onpointercancel = null; removeEventListener("keydown", stop, true); if (!drag) return;
      clearInterval(timer); drag = null; ghost.hidden = true; document.body.classList.remove("held", "filing"); target?.classList.remove("into");
      addEventListener("click", e => { e.stopPropagation(); e.preventDefault(); }, { capture: true, once: true }); setTimeout(() => dispatchEvent(new Event("click")));   // the click that ends the drag opens nothing
      const to = ok && target?.dataset.drop; if (late) draw(true);
      const now = byId(m.id); if (!to || !now) return;
      if (to === "star") { if (!now.star) setStar(now, true); }
      else if (to === "out") { if (where === "star") setStar(now, false); else move(now, null); }
      else move(now, to.slice(6));
    };
    const stop = k => { if (k.key === "Escape" && drag) { k.preventDefault(); k.stopPropagation(); end(false); } };
    b.onpointerup = () => end(true); b.onpointercancel = () => end(false); addEventListener("keydown", stop, true);
  };

  // The names of the days change at midnight.
  setInterval(() => draw(), 60000);
  return { room, place, toggle, take, load, mark, covers: () => visible() && over, has: el => $("shelf").contains(el), away: () => $("shelf-menu").hidePopover() };
};
