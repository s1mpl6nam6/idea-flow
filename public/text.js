// Everything about turning a reply into HTML, and finding quoted passages in it again.
const Text = (() => {
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  // Formulas are pulled out before Markdown sees them, and drawn after the HTML has been cleaned.
  const holder = t => t.block ? `<span data-tex="${esc(t.tex)}" data-block="1"></span>` : `<span data-tex="${esc(t.tex)}"></span>`;
  const find = (s, rules) => {
    for (const [re, block] of rules) { const m = re.exec(s); if (m) return { type: "math", raw: m[0], tex: m[1].trim(), block }; }
  };
  marked.use({ gfm: true, extensions: [
    { name: "math", level: "inline", renderer: holder,
      start(s) { const i = s.search(/\$|\\[([]/); return i < 0 ? undefined : i; },
      tokenizer(s) { return find(s, [[/^\$\$([^$]+)\$\$/, true], [/^\\\[([\s\S]+?)\\\]/, true], [/^\\\(([\s\S]+?)\\\)/, false],
        [/^\$(?!\s)((?:\\[\s\S]|[^$\\\n])+?)(?<!\s)\$(?!\d)/, false]]); } },
    { name: "mathBlock", level: "block", renderer: holder,
      start(s) { const i = s.search(/^(\$\$|\\\[)/m); return i < 0 ? undefined : i; },
      tokenizer(s) { const t = find(s, [[/^\$\$([^$]+)\$\$[ \t]*(?:\n|$)/, true], [/^\\\[([\s\S]+?)\\\][ \t]*(?:\n|$)/, true]]); if (t) t.type = "mathBlock"; return t; } },
  ] });
  const RULES = {
    ALLOW_DATA_ATTR: false, ADD_ATTR: ["data-tex", "data-block", "target"],
    FORBID_ATTR: ["style", "class", "id", "name"],
    FORBID_TAGS: ["style", "img", "picture", "video", "audio", "svg", "math", "form", "input", "button", "select", "textarea", "iframe"],
  };
  DOMPurify.addHook("afterSanitizeAttributes", el => {
    if (el.tagName === "A") { el.setAttribute("target", "_blank"); el.setAttribute("rel", "noreferrer"); }
  });

  function render(el, raw) {
    el.innerHTML = DOMPurify.sanitize(marked.parse(raw), RULES);
    for (const f of el.querySelectorAll("[data-tex]"))
      katex.render(f.dataset.tex, f, { displayMode: !!f.dataset.block, throwOnError: false });
  }

  // The readable pieces of a rendered reply: text nodes, and formulas as single units.
  function pieces(root) {
    const out = [], walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, n =>
      n.nodeType === 1 ? (n.dataset.tex != null ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP)
        : n.parentElement.closest("[data-tex]") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT);
    while (walk.nextNode()) { const n = walk.currentNode; out.push(n.nodeType === 1 ? { el: n, s: `$${n.dataset.tex}$` } : { text: n, s: n.data }); }
    return out;
  }

  // Wraps `quote` in <mark>, with `data` as its data attributes. Spacing is ignored, since it changes in rendering.
  // If the quote occurs more than once, the one closest to `near` characters in (not counting spaces) is taken.
  function mark(root, quote, data, near = 0) {
    const want = quote.replace(/\s+/g, ""); if (!want) return;
    const list = pieces(root); let flat = ""; const at = [];
    list.forEach((p, i) => { for (let c = 0; c < p.s.length; c++) if (!/\s/.test(p.s[c])) { flat += p.s[c]; at.push([i, c]); } });
    let from = flat.indexOf(want); if (from < 0) return;
    for (let i = from; i >= 0; i = flat.indexOf(want, i + 1)) if (Math.abs(i - near) < Math.abs(from - near)) from = i;
    const [i0, c0] = at[from], [i1, c1] = at[from + want.length - 1];
    for (let i = i0; i <= i1; i++) {
      const p = list[i]; let n = p.el;
      if (p.text) {
        if (!p.s.trim()) continue;
        n = p.text;
        if (i === i1) n.splitText(c1 + 1);
        if (i === i0 && c0) n = n.splitText(c0);
      }
      const m = document.createElement("mark"); Object.assign(m.dataset, data); n.replaceWith(m); m.append(n);
    }
  }

  // Selected text as it would be typed, with whole formulas as $LaTeX$.
  function selected(range) {
    const r = range.cloneRange(), box = n => (n.nodeType === 1 ? n : n.parentElement).closest("[data-tex]");
    const a = box(r.startContainer), b = box(r.endContainer);
    if (a) r.setStartBefore(a); if (b) r.setEndAfter(b);
    const copy = document.createElement("div"); copy.append(r.cloneContents());
    for (const f of copy.querySelectorAll("[data-tex]")) f.replaceWith(`$${f.dataset.tex}$`);
    for (const e of copy.querySelectorAll("p,li,pre,h1,h2,h3,h4,tr,blockquote")) e.append("\n");
    return copy.textContent.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
  }

  // How many characters come before a selection, not counting spaces.
  function offset(root, range) {
    const r = document.createRange(), s = range.startContainer, f = (s.nodeType === 1 ? s : s.parentElement).closest("[data-tex]");
    r.setStart(root, 0); if (f) r.setEndBefore(f); else r.setEnd(s, range.startOffset);
    return selected(r).replace(/\s+/g, "").length;
  }

  // One flowing line of a reply, as a list of small HTML chunks that a preview can cut anywhere.
  function chunks(raw) {
    const box = document.createElement("div"); render(box, raw);
    const out = [];
    for (const p of pieces(box)) {
      if (p.el) { const d = document.createElement("span"); katex.render(p.el.dataset.tex, d, { throwOnError: false }); out.push(d.innerHTML); if (p.el.dataset.block) out.push(" "); }
      else {
        const tag = p.text.parentElement.closest("strong,b,h1,h2,h3,h4,th") ? "b" : p.text.parentElement.closest("em") ? "i" : p.text.parentElement.closest("code") ? "code" : "";
        for (const w of p.s.match(/\s+|\S+/g) || []) out.push(/\s/.test(w[0]) || !tag ? esc(w) : `<${tag}>${esc(w)}</${tag}>`);
      }
      if (out.length > 400) break;
    }
    return out;
  }
  const line = raw => chunks(raw).join("").trim();

  return { esc, render, mark, selected, offset, chunks, line };
})();
