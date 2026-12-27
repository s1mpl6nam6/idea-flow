// How this page looks and what was chosen last. The server keeps it in a file and hands it over as saved.js, because a
// browser ties what it remembers to one address. The browser's own copy is for when there is no such server.
function openStore() {
  const kept = window.saved || {}, own = k => { try { return localStorage.getItem(k); } catch { return null; } };
  const MINE = /^(cards:|archived:|(settings|focus|focus-turn|score|map|colors|guide|guide-model|bare)$)/;
  let news = {}, timer = null;
  const send = () => {
    clearTimeout(timer); timer = null; const values = news; news = {}; if (!Object.keys(values).length) return;
    fetch("/api/saved", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ values }), keepalive: JSON.stringify(values).length < 60000 }).catch(() => { news = { ...values, ...news }; });
  };
  const keep = (k, v) => { kept[k] = v; if (window.saved) { news[k] = v; timer ||= setTimeout(send, 300); } };
  if (window.saved) {
    try { for (const k of Object.keys(localStorage)) if (MINE.test(k) && !(k in kept)) keep(k, own(k)); } catch {}   // from before the server kept them
    addEventListener("pagehide", send);
  }
  return { get: k => kept[k] ?? own(k), set: (k, v) => { v = String(v); try { localStorage.setItem(k, v); } catch {} keep(k, v); } };
}
