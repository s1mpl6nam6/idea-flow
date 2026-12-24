// Pictures, drawings and pages in replies. Drawings are shown as images, where the browser runs no scripts.
// Pages run in frame.html, which is walled off from this app.
const Show = (() => {
  const plainPath = s => { try { return decodeURIComponent(s); } catch { return s; } };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
  const grown = e => e.dispatchEvent(new CustomEvent("grown", { bubbles: true }));

  // Moves an element without restarting the pages in it, where the browser can.
  function move(to, node, before) {
    to.moveBefore && to.isConnected && node.isConnected ? to.moveBefore(node, before) : to.insertBefore(node, before);
  }

  /* pages */
  const pages = new WeakMap();                       // iframe -> its HTML
  addEventListener("message", e => {
    const frame = [...document.querySelectorAll("iframe.page")].find(f => f.contentWindow === e.source); if (!frame) return;
    if (e.data?.ready) frame.contentWindow.postMessage({ html: pages.get(frame) }, "*");
    if (typeof e.data?.open === "string" && /^https?:/.test(e.data.open)) window.open(e.data.open, "_blank", "noopener,noreferrer");
    if (e.data?.height >= 0 && !frame.closest("dialog")) {
      const h = Math.min(600, e.data.height < 20 ? 360 : e.data.height) + "px";   // almost no height = laid out to fill the window
      if (frame.style.height !== h) { frame.style.height = h; grown(frame); }
    }
  });
  function page(html, title) {
    const f = el("iframe", "page"); f.title = title; f.setAttribute("sandbox", "allow-scripts allow-forms allow-modals"); f.referrerPolicy = "no-referrer";
    pages.set(f, html); f.src = "/frame.html"; return f;
  }

  /* drawings */
  function drawing(svg, title, failed) {
    svg = svg.trim().replace(/&nbsp;/g, "&#160;");   // images are strict XML, which does not know that one
    const tag = /<svg\b[^>]*>/i.exec(svg)?.[0] || "", img = el("img");
    if (!/\sxmlns\s*=/.test(tag)) svg = svg.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    const box = /\sviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)/.exec(tag);
    if (box && !/\swidth\s*=\s*["']\s*[\d.]+(px)?\s*["']/.test(tag)) img.style.width = Math.max(120, +box[1]) + "px";
    img.alt = title; img.draggable = false; img.onload = () => grown(img); img.onerror = failed;
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg); return img;
  }

  function enlarge(title, content) {
    const d = el("dialog", "large"), bar = el("div"), close = el("button", "plain", "Close");
    d.setAttribute("aria-label", title); close.onclick = () => d.close(); bar.append(el("b", "", title), close);
    d.onclick = e => { if (e.target === d) d.close(); }; d.onclose = () => d.remove();
    d.append(bar, content); document.body.append(d); d.showModal();
  }

  // `s` = { kind: svg, html, file or wait, source, href, title }, `from` = { files, url, busy }. See Text.render.
  function make(s, from) {
    const fig = el("figure", "show"), key = s.kind === "file" ? plainPath(s.href) : "", file = from.files[key];
    const name = file?.name || "", kind = s.kind !== "file" ? s.kind : /\.svg$/i.test(name) ? "svg" : /\.html?$/i.test(name) ? "html" : file?.type.startsWith("image/") ? "image" : file ? "link" : "none";
    fig.key = JSON.stringify([kind, s.title, s.source, s.href, file?.id, kind === "none" && !!from.busy]);
    if (kind === "wait") { fig.append(el("p", "", s.title)); return fig; }
    if (kind === "none") {
      if (/^data:image\//i.test(s.href)) { const i = el("img"); i.src = s.href; i.alt = s.title || ""; fig.append(i); return fig; }
      // Pictures from the web are links, because loading one tells that site you are reading this.
      if (/^https?:/i.test(s.href)) { const a = el("a", "", s.title || s.href); a.href = s.href; a.target = "_blank"; a.rel = "noreferrer"; fig.append(a); return fig; }
      fig.append(el("p", "", from.busy ? `Loading ${s.title || key}…` : `Could not show ${key}. The file is missing, too large, or not a picture, page or PDF.`)); return fig;
    }
    const title = s.title || name || (kind === "svg" ? "Drawing" : /<title[^>]*>([^<]+)/i.exec(s.source)?.[1].trim() || "Page"), url = file && from.url(file);
    const bar = el("figcaption"), sheet = el("div", "sheet"), button = (label, act) => { const b = el("button", "link", label); b.type = "button"; b.onclick = act; bar.append(b); return b; };
    bar.append(el("span", "", title));
    const save = () => { const a = el("a", "link", "Download"); a.href = url || `data:application/octet-stream;charset=utf-8,${encodeURIComponent(s.source)}`; a.download = name || `${title.replace(/[^\w -]+/g, "").trim() || "file"}.${kind}`; bar.append(a); };
    if (kind === "link") { const a = el("a", "link", "Open"); a.href = url; a.target = "_blank"; a.rel = "noreferrer"; bar.append(a); save(); fig.append(bar); return fig; }
    if (kind === "image") {
      const img = () => { const i = el("img"); i.src = url; i.alt = title; i.draggable = false; return i; }, i = img();
      i.onload = () => grown(i); sheet.append(i); button("Enlarge", () => enlarge(title, img())); save(); fig.append(sheet, bar); return fig;
    }
    let code = null;
    const failed = why => { sheet.replaceChildren(el("p", "", why)); grown(fig); };
    const text = file ? fetch(url).then(r => { if (!r.ok) throw 0; return r.text(); }) : Promise.resolve(s.source);
    const draw = t => kind === "svg" ? drawing(t, title, () => failed("This drawing has a mistake in it and cannot be shown. See its code.")) : page(t, title);
    if (file) text.then(t => sheet.append(draw(t)), () => failed("This file could not be loaded.")); else sheet.append(draw(s.source));
    const toggle = button("Code", async () => {
      if (code) { code.remove(); code = null; } else { code = el("pre"); code.append(el("code", "", await text.catch(() => ""))); fig.append(code); }
      toggle.setAttribute("aria-expanded", !!code); grown(fig);
    });
    toggle.setAttribute("aria-expanded", false);
    button("Enlarge", async () => enlarge(title, draw(await text.catch(() => ""))));
    save(); fig.append(sheet, bar); return fig;
  }
  return { make, move };
})();
