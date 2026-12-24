const { test, before, after } = require("node:test"), assert = require("node:assert");
const fs = require("fs"), os = require("os"), path = require("path"), http = require("http"), { spawn, execFileSync } = require("child_process");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "idea-flow-")), sessions = path.join(tmp, "s"), data = path.join(tmp, "d"), home = path.join(tmp, "home");
let server, base;
before(async () => {
  fs.mkdirSync(sessions); fs.mkdirSync(home);
  server = spawn(process.execPath, [path.join(__dirname, "../server.js"), tmp, "--port", "0"], { env: { ...process.env,
    CLAUDE_BIN: path.join(__dirname, "fake-claude.js"), FAKE_SESSIONS: sessions, IDEA_FLOW_DATA: data, CLAUDE_CONFIG_DIR: tmp, HOME: home, ANTHROPIC_API_KEY: "should-not-reach-claude" } });
  base = await new Promise(r => server.stdout.on("data", d => { const m = /http:\S+/.exec(d); if (m) r(m[0]); }));
});
after(() => { server.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });

const post = async (url, body = {}, headers = {}) => {
  const r = await fetch(`${base}/api/${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { code: r.status, ...(await r.json()) };
};
const saved = id => JSON.parse(fs.readFileSync(path.join(data, id + ".json")));
const settle = async (map, node) => {
  for (let i = 0; i < 100; i++) { const t = saved(map).nodes.find(n => n.id === node)?.turns.at(-1); if (t && t.status !== "running") return t; await new Promise(r => setTimeout(r, 50)); }
  throw Error("never finished");
};
const ask = async (map, node, prompt, more = {}) => {
  const r = await post(`maps/${map}/prompt`, { node, prompt, model: "haiku", ...more }); assert.equal(r.code, 200, r.error);
  const t = await settle(map, node); return { ...t, got: t.status === "done" ? JSON.parse(t.reply) : null };
};

test("branches start from the chosen reply and never see each other", async () => {
  const { id } = await post("maps");
  const one = await ask(id, "a", "one");
  await ask(id, "a", "two");
  const b = await ask(id, "b", "left", { parent: "a", from: one.id, quote: "some\nquote", model: "opus" });
  const c = await ask(id, "c", "right", { parent: "a", from: one.id });
  const a = await ask(id, "a", "three");
  assert.deepEqual(b.got.seen, ["one", "> some\n> quote\n\nleft"]);
  assert.deepEqual(c.got.seen, ["one", "right"]);
  assert.deepEqual(a.got.seen, ["one", "two", "three"]);
  assert.equal(b.got.model, "opus"); assert.ok(b.got.forked);
  assert.equal(a.got.key, false, "API key must not reach Claude, or it bills the API");
});
test("a lost session is rebuilt from the saved text", async () => {
  const { id } = await post("maps");
  const one = await ask(id, "a", "first"); await ask(id, "a", "second");
  for (const f of fs.readdirSync(sessions)) fs.rmSync(path.join(sessions, f));
  const b = await ask(id, "b", "after", { parent: "a", from: one.id });
  assert.equal(b.got.seen.length, 1);
  assert.match(b.got.seen[0], /<earlier_conversation>[\s\S]*first[\s\S]*after$/); assert.doesNotMatch(b.got.seen[0], /second/);
  const again = await ask(id, "b", "more"); assert.equal(again.got.seen.length, 2);
});
test("stop, failure, busy and retry", async () => {
  const { id } = await post("maps");
  await post(`maps/${id}/prompt`, { node: "a", prompt: "SLOW", model: "haiku" });
  assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "haiku" })).code, 409);
  await post(`maps/${id}/stop`, { node: "a" });
  assert.equal((await settle(id, "a")).status, "stopped");
  assert.deepEqual((await ask(id, "a", "next")).got.seen, ["SLOW", "next"], "stopping keeps the context");
  const f = await ask(id, "a", "FAIL"); assert.equal(f.status, "failed"); assert.equal(f.error, "Plan limit reached");
  assert.equal((await post(`maps/${id}/retry`, { node: "a" })).code, 200);
  assert.equal((await settle(id, "a")).status, "failed");
});
test("delete removes a chat and its branches, and the first chat removes the map", async () => {
  const { id } = await post("maps");
  const a = await ask(id, "a", "1"), b = await ask(id, "b", "2", { parent: "a", from: a.id });
  await ask(id, "c", "3", { parent: "b", from: b.id });
  await post(`maps/${id}/delete`, { node: "b" }); assert.deepEqual(saved(id).nodes.map(n => n.id), ["a"]);
  await post(`maps/${id}/delete`, { node: "a" }); assert.ok(!fs.existsSync(path.join(data, id + ".json")));
});
test("other websites and odd requests are turned away", async () => {
  assert.equal((await post("maps", {}, { origin: "https://evil.example" })).code, 403);
  assert.equal((await post("maps", {}, { "content-type": "text/plain" })).code, 415);
  const { id } = await post("maps");
  assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "--evil" })).code, 400);
  const raw = (p, host) => new Promise(r => http.get(base + "/", { path: p, headers: { host } }, x => { x.resume(); r(x.statusCode); }));
  assert.equal(await raw("/", "evil.example"), 403);
  assert.equal(await raw("/..%2fserver.js", new URL(base).host), 404);
});

test("import: lists saved chats, skips rewound turns, and branches from any turn with the real transcript", async () => {
  const dir = path.join(tmp, "projects", "-x"); fs.mkdirSync(dir, { recursive: true });
  const user = (uuid, parentUuid, content, more) => ({ type: "user", uuid, parentUuid, cwd: tmp, message: { content }, ...more });
  const claude = (uuid, parentUuid, text) => ({ type: "assistant", uuid, parentUuid, message: { model: "claude-opus-x", content: [{ type: "text", text }] } });
  const file = path.join(dir, "old-chat.jsonl"), body = [
    user("m", null, "hidden", { isMeta: true }), user("1", "m", "first<system-reminder>no</system-reminder>"), claude("2", "1", "A"),
    user("x", "2", "rewound"), claude("y", "x", "B"),
    user("3", "2", "second"), claude("4", "3", "C"), { type: "user", isSidechain: true, uuid: "s", parentUuid: null, message: { content: "helper" } },
  ].map(e => JSON.stringify(e)).join("\n") + "\n";
  fs.writeFileSync(file, body);
  const { sessions } = await (await fetch(base + "/api/sessions")).json();
  assert.deepEqual(sessions.map(s => [s.id, s.title, s.folder]), [["old-chat", "first", tmp]]);
  const { id } = await post("import", { session: "old-chat" }), [node] = saved(id).nodes;
  assert.deepEqual(node.turns.map(t => [t.prompt, t.reply, t.model]), [["first", "A", "opus"], ["second", "C", "opus"]]);
  const b = await ask(id, "b", "aside", { parent: node.id, from: node.turns[0].id });
  assert.deepEqual(b.got.seen, ["hidden", "first<system-reminder>no</system-reminder>", "aside"]);
  const on = await ask(id, node.id, "third"); assert.ok(on.got.seen.includes("second") && on.got.forked);
  assert.equal(fs.readFileSync(file, "utf8"), body, "the original must not change");
  assert.deepEqual(fs.readdirSync(path.join(data, "imports")).filter(f => f.startsWith("cut-")), []);
  assert.equal((await post("import", { session: "../../etc" })).code, 400);
});

const waiting = async (map, node) => {
  for (let i = 0; i < 100; i++) { const r = await fetch(`${base}/api/maps/${map}/events`), rd = r.body.getReader(), d = JSON.parse(new TextDecoder().decode((await rd.read()).value).slice(6)); rd.cancel();
    const a = d.map.nodes.find(n => n.id === node)?.turns.at(-1).asks; if (a?.length) return a[0]; await new Promise(r => setTimeout(r, 30)); }
  throw Error("never asked");
};
test("approvals, questions and plans reach Claude as answered", async () => {
  const { id } = await post("maps"), go = async (prompt, reply) => {
    await post(`maps/${id}/prompt`, { node: "a", prompt, model: "opus" }); const a = await waiting(id, "a");
    const r = await post(`maps/${id}/answer`, { node: "a", ask: a.id, ...reply }); return { a, r, t: r.code === 200 ? await settle(id, "a") : null };
  };
  let x = await go("BASH", { allow: true, offer: 0 });
  assert.deepEqual(x.a.offers, [{ rules: ["Bash(ls)"], where: "localSettings" }]);
  let got = JSON.parse(x.t.reply).answer; assert.equal(got.behavior, "allow"); assert.equal(got.updatedPermissions[0].type, "addRules"); assert.deepEqual(x.t.asks, []);
  x = await go("BASH", { allow: false, message: "use rg" }); assert.deepEqual(JSON.parse(x.t.reply).answer, { behavior: "deny", message: "use rg" });
  x = await go("QUESTION", { allow: true }); assert.equal(x.r.code, 400);
  await post(`maps/${id}/answer`, { node: "a", ask: x.a.id, allow: true, answers: { "Red?": "No" } });
  assert.deepEqual(JSON.parse((await settle(id, "a")).reply).answer.updatedInput.answers, { "Red?": "No" });
  x = await go("PLAN", { allow: true, edits: true }); assert.equal(JSON.parse(x.t.reply).answer.updatedPermissions[0].mode, "acceptEdits"); assert.equal(x.t.mode, "acceptEdits");
});
test("agent, effort, mode and tools are passed on, and an agent change sticks", async () => {
  const { id } = await post("maps");
  const a = await ask(id, "a", "1", { mode: "plan", effort: "high", toolset: "none" });
  assert.deepEqual([a.got.mode, a.got.effort, a.got.tools, a.got.snapshot], ["plan", "high", "", null]);
  assert.deepEqual((({ agent, snapshot }) => [agent, snapshot])((await ask(id, "a", "2", { agent: "reviewer" })).got), ["reviewer", "off"]);
  assert.equal((await ask(id, "a", "3", { agent: "reviewer" })).got.snapshot, "off");
  for (const bad of [{ mode: "bypassPermissions" }, { agent: "--evil" }, { effort: "x" }, { toolset: "constructor" }])
    assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "opus", ...bad })).code, 400);
});
test("catalogue lists what is set up, without secrets, and the folder can be chosen before starting", async () => {
  const { id } = await post("maps"), r = await (await fetch(`${base}/api/maps/${id}/catalog`)).text(), c = JSON.parse(r);
  assert.deepEqual([c.agents[0].name, c.commands[0].name, c.servers[0]], ["reviewer", "ping", { name: "demo", status: "connected", tools: 2 }]); assert.doesNotMatch(r, /secret/);
  assert.equal((await post(`maps/${id}/folder`, { folder: data })).folder, data);
  assert.equal((await post(`maps/${id}/folder`, { folder: "/no/such" })).code, 400);
  await ask(id, "a", "1"); assert.equal((await post(`maps/${id}/folder`, { folder: tmp })).code, 409);
});

test("agents get their own card, take messages while they work, and carry on alone afterwards", async () => {
  const { id } = await post("maps");
  await post(`maps/${id}/prompt`, { node: "a", prompt: "AGENT", model: "opus" });
  let sub;
  for (let i = 0; i < 60 && !(sub = saved(id).nodes.find(n => n.sub)); i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(sub.parent, "a"); assert.equal(sub.sub.type, "Explore"); assert.equal(sub.turns[0].prompt, "look");
  await new Promise(r => setTimeout(r, 200));
  assert.equal(saved(id).nodes[0].turns[0].status, "running", "the chat stays open while its agent works");
  assert.equal((await post(`maps/${id}/prompt`, { node: sub.id, prompt: "hello agent", model: "haiku" })).code, 200);
  const t = await settle(id, sub.id); await settle(id, "a");
  assert.equal(t.sent, "passed"); assert.equal(t.reply, "got: hello agent"); assert.equal(t.model, "haiku");
  assert.equal(saved(id).nodes.find(n => n.sub).turns[0].reply, "on it");
  const next = await ask(id, sub.id, "and now?", { agent: "Explore" });
  assert.deepEqual(next.got.seen, ["AGENT CONTEXT", "and now?"], "it has its own context and none of the parent's");
  assert.equal(next.got.agent, "Explore");
  const main = await ask(id, "a", "back"); assert.deepEqual(main.got.seen, ["AGENT", "back"]);
});
test("one agent can be stopped by itself", async () => {
  const { id } = await post("maps");
  await post(`maps/${id}/prompt`, { node: "a", prompt: "AGENT", model: "opus" });
  let sub;
  for (let i = 0; i < 60 && !(sub = saved(id).nodes.find(n => n.sub)); i++) await new Promise(r => setTimeout(r, 50));
  await post(`maps/${id}/stop`, { node: sub.id });
  assert.equal((await settle(id, sub.id)).status, "stopped");
  assert.equal(saved(id).nodes[0].turns[0].status, "running");
  await post(`maps/${id}/stop`, { node: "a" });
  assert.notEqual((await settle(id, "a")).status, "failed");
});
test("cards can be colored and text highlighted, recolored and cleared", async () => {
  const { id } = await post("maps"), one = await ask(id, "a", "one two one");
  const node = () => saved(id).nodes[0], marks = () => node().turns[0].marks.map(h => [h.part, h.text, h.at, h.color]);
  assert.equal((await post(`maps/${id}/color`, { turns: [one.id], color: "blue" })).code, 200);
  assert.equal((await ask(id, "a", "more")).color, "blue", "the next turn keeps the color");
  await post(`maps/${id}/color`, { turns: [one.id], color: null }); assert.deepEqual(node().turns.map(t => t.color), [null, "blue"]);
  const mark = more => post(`maps/${id}/highlight`, { turn: one.id, ...more });
  await mark({ part: "prompt", text: "one", at: 7, color: "pink" }); await mark({ part: "reply", text: "seen", at: 2, color: "green" });
  assert.deepEqual(marks(), [["prompt", "one", 7, "pink"], ["reply", "seen", 2, "green"]]);
  await mark({ part: "prompt", text: "two one", at: 4, color: "yellow" });
  assert.deepEqual(marks(), [["reply", "seen", 2, "green"], ["prompt", "two one", 4, "yellow"]], "a highlight replaces those it covers");
  const [first] = node().turns[0].marks;
  await mark({ id: first.id, color: "blue" }); assert.equal(marks()[0][3], "blue");
  await mark({ remove: [first.id] }); assert.equal(marks().length, 1);
  assert.deepEqual((await ask(id, "a", "next")).got.seen, ["one two one", "more", "next"], "Claude does not see highlights");
  await mark({ part: "reply", text: "x", at: 0, color: "#12ab9f" }); assert.equal(marks().at(-1)[3], "#12ab9f");
  for (const bad of [{ color: "url(x)" }, { color: "#12ab9f;x" }, { color: "#FFF" }, { part: "tools" }, { at: -1 }, { text: " " }])
    assert.equal((await mark({ part: "reply", text: "x", at: 0, color: "blue", ...bad })).code, 400);
  assert.equal((await post(`maps/${id}/color`, { turns: [one.id], color: "nope" })).code, 400);
});
test("attachments: Claude gets images, PDFs and text, odd files stay harmless, and deleting cleans up", async () => {
  const { id } = await post("maps");
  const up = async (name, body, part = "", headers = {}) => { const r = await fetch(`${base}/api/maps/${id}/files${part}?name=${encodeURIComponent(name)}`, { method: "POST", headers: { "content-type": "application/octet-stream", ...headers }, body }); return { code: r.status, ...(await r.json()) }; };
  const png = Buffer.from("\x89PNG\r\n\x1a\n1234", "latin1"), jpg = Buffer.from("\xff\xd8\xff123456789", "latin1");
  const image = await up("wrong.txt", png), pdf = await up("a.pdf", "%PDF-1.4 hello"), note = await up("../../né.md", "# hi"), bin = await up("x.zip", Buffer.from([80, 75, 0, 255])), page = await up("p.html", "<script>1</script>");
  assert.deepEqual([image.type, pdf.type, note.type, note.name], ["image/png", "application/pdf", "", "né.md"]);
  assert.equal((await up("v", jpg, "/" + image.id)).view, true); assert.equal((await up("v", "no", "/" + pdf.id)).code, 400);
  assert.equal((await up("x", "x", "", { origin: "https://evil.example" })).code, 403); assert.equal((await up("x", "x", "", { "content-type": "text/plain" })).code, 415);
  const one = await ask(id, "a", "", { files: [image.id, pdf.id, note.id, bin.id] }), b = one.got.blocks;
  assert.equal(one.prompt, "See the attached files."); assert.deepEqual(one.files.map(f => f.name), ["wrong.txt", "a.pdf", "né.md", "x.zip"]);
  assert.deepEqual(b.map(x => x.type), ["image", "document", "text", "text", "text"]);
  assert.deepEqual([b[0].source.media_type, b[0].source.data], ["image/jpeg", jpg.toString("base64")], "the smaller copy is what Claude sees");
  assert.match(b[2].text, /# hi/); assert.match(b[3].text, /x\.zip \(open it/); assert.equal(b[4].text, one.prompt); assert.equal(one.got.dir, path.join(data, "files", id));
  const get = async (f, q = "") => { const r = await fetch(`${base}/api/maps/${id}/files/${f.id}${q}`); return [r.headers.get("content-type"), r.headers.get("content-disposition").split(";")[0], Buffer.from(await r.arrayBuffer())]; };
  assert.deepEqual(await get(image), ["image/png", "inline", png]); assert.deepEqual((await get(image, "?view"))[2], jpg);
  assert.deepEqual((await get(page)).slice(0, 2), ["application/octet-stream", "attachment"]);
  assert.equal((await ask(id, "a", "next")).got.blocks, undefined, "files are sent once, the session remembers them");
  for (const f of fs.readdirSync(sessions)) fs.rmSync(path.join(sessions, f));
  assert.equal((await ask(id, "b", "again", { parent: "a", from: one.id })).got.blocks[0].type, "image", "and sent again if the session is lost");
  for (const bad of [["../" + image.id], ["nope"], [7]]) assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "opus", files: bad })).code, 400);
  assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "", model: "opus" })).code, 400);
  await post(`maps/${id}/delete`, { node: "a" }); assert.ok(!fs.existsSync(path.join(data, "files", id)));
});
test("a finished turn is unseen until the person looks at it or replies", async () => {
  const { id } = await post("maps"), one = await ask(id, "a", "1"), unseen = () => saved(id).nodes[0].turns.map(t => !!t.unseen);
  assert.deepEqual(unseen(), [true]); const was = saved(id).updated;
  await post(`maps/${id}/seen`, { turns: [one.id] }); assert.deepEqual(unseen(), [false]); assert.equal(saved(id).updated, was, "looking does not reorder the list");
  await post(`maps/${id}/retry`, { node: "a" }); assert.deepEqual(unseen(), [false], "not while it works"); await settle(id, "a"); assert.deepEqual(unseen(), [true]);
  await ask(id, "a", "FAIL"); assert.deepEqual(unseen(), [false, true], "replying counts as having read the last one, and failures show too");
  await post(`maps/${id}/prompt`, { node: "a", prompt: "SLOW", model: "haiku" }); await post(`maps/${id}/stop`, { node: "a" }); await settle(id, "a");
  assert.deepEqual(unseen(), [false, false, false], "stopping it yourself is not news"); assert.equal((await post(`maps/${id}/seen`, {})).code, 400);
});
test("boxes: branches and new turns start in the box of the turn they follow, and empty boxes go away", async () => {
  const { id } = await post("maps"), one = await ask(id, "a", "one"), box = more => post(`maps/${id}/box`, { box: "x", ...more });
  const where = () => Object.fromEntries(saved(id).nodes.flatMap(n => n.turns).map(t => [t.prompt, t.box || null]));
  assert.equal((await box({ title: "nothing in it" })).code, 404);
  assert.equal((await box({ add: [one.id], title: " Ideas ", color: "#12ab9f" })).code, 200);
  assert.deepEqual(saved(id).boxes, [{ id: "x", title: "Ideas", color: "#12ab9f", ink: null, small: false }]);
  const two = await ask(id, "a", "two"), b = await ask(id, "b", "branch", { parent: "a", from: one.id });
  assert.deepEqual(where(), { one: "x", two: "x", branch: "x" });
  await box({ out: [b.id], small: true, ink: "#ffffff" });
  assert.deepEqual(where(), { one: "x", two: "x", branch: null }); assert.equal(saved(id).boxes[0].small, true); assert.equal(saved(id).boxes[0].title, "Ideas");
  await ask(id, "c", "outside", { parent: "b", from: b.id }); assert.equal(where().outside, null);
  await post(`maps/${id}/box`, { box: "y", add: [two.id] }); assert.equal(where().two, "y", "one box at a time");
  await box({ gone: true }); assert.deepEqual(saved(id).boxes.map(b => b.id), ["y"]); assert.equal(where().one, null);
  await post(`maps/${id}/box`, { box: "z", add: [b.id] }); await post(`maps/${id}/delete`, { node: "b" }); assert.deepEqual(saved(id).boxes.map(b => b.id), ["y"]);
  assert.equal((await box({ add: [one.id], color: "red;" })).code, 400); assert.equal((await post(`maps/${id}/box`, { box: "../x", add: [one.id] })).code, 400);
});

/* git worktrees */

const git = (dir, ...args) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const project = async name => {
  const dir = path.join(fs.realpathSync(tmp), name); fs.mkdirSync(dir); git(dir, "init", "-b", "main");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n"); git(dir, "add", "-A"); git(dir, "commit", "-m", "one");
  const { id } = await post("maps"); assert.equal((await post(`maps/${id}/folder`, { folder: dir })).home.branch, "main"); return { id, dir };
};
const get = async url => (await fetch(`${base}/api/${url}`)).json();

test("worktrees: a chat that moves carries on there, branches start where their reply ended, and Claude is told", async () => {
  const { id, dir } = await project("moves"), tree = path.join(dir, ".claude/worktrees/find");
  const one = await ask(id, "a", "one");
  assert.deepEqual([one.got.cwd, one.place], [dir, { folder: dir, branch: "main" }]);
  const two = await ask(id, "a", "MOVE find");
  assert.equal(two.got.cwd, dir); assert.deepEqual(two.before, one.place); assert.deepEqual(two.place, { folder: tree, branch: "worktree-find", tree });
  const three = await ask(id, "a", "three");
  assert.equal(three.got.cwd, tree); assert.deepEqual(three.before, two.place); assert.equal(three.got.seen.at(-1), "three");
  assert.match(three.got.blocks[0].text, /now works in .*find, on git branch worktree-find/); assert.equal(three.prompt, "three");
  assert.equal(git(dir, "status", "--porcelain"), "", "git add must not pick up a worktree Claude made");
  const four = await ask(id, "a", "four"); assert.equal(four.got.cwd, tree); assert.equal(four.got.blocks, undefined, "told once, not every time");
  const early = await ask(id, "b", "early", { parent: "a", from: one.id }); assert.equal(early.got.cwd, dir); assert.equal(early.got.blocks, undefined);
  const late = await ask(id, "c", "late", { parent: "a", from: two.id }); assert.equal(late.got.cwd, tree);
  const back = await ask(id, "b", "MOVE other LEAVE"); assert.deepEqual(back.place, one.place);
  const switched = await ask(id, "b", "SWITCH topic"); assert.deepEqual(switched.place, { folder: dir, branch: "topic" }); assert.equal(switched.before.branch, "main");
});
test("worktrees: making one, copying changes, and refusing to work in the wrong place", async () => {
  const { id, dir } = await project("trees"), one = await ask(id, "a", "one", { branch: "main" });
  fs.writeFileSync(path.join(dir, "a.txt"), "changed\n"); fs.mkdirSync(path.join(dir, "new")); fs.writeFileSync(path.join(dir, "new/b.txt"), "b"); fs.writeFileSync(path.join(dir, "bin"), Buffer.from([0, 1, 2, 255])); git(dir, "add", "bin");
  assert.equal((await get(`maps/${id}/places?from=${encodeURIComponent(dir)}`)).changes, 3);
  const clean = await post(`maps/${id}/worktree`, { from: dir, branch: "ui/clean" }); assert.equal(clean.code, 200, clean.error);
  assert.deepEqual([clean.branch, fs.readFileSync(path.join(clean.folder, "a.txt"), "utf8"), fs.existsSync(path.join(clean.folder, "new"))], ["ui/clean", "one\n", false]);
  const full = await post(`maps/${id}/worktree`, { from: dir, branch: "full", copy: true }); assert.equal(full.code, 200, full.error);
  assert.deepEqual([fs.readFileSync(path.join(full.folder, "a.txt"), "utf8"), fs.readFileSync(path.join(full.folder, "new/b.txt"), "utf8"), [...fs.readFileSync(path.join(full.folder, "bin"))]], ["changed\n", "b", [0, 1, 2, 255]]);
  assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "changed\n");
  assert.doesNotMatch(git(dir, "status", "--porcelain", "-uall"), /claude/, "git add must not pick up worktrees");
  for (const branch of ["full", "--force", "a..b", ""]) assert.ok((await post(`maps/${id}/worktree`, { from: dir, branch })).code >= 400, branch);
  for (const from of ["/", tmp, undefined]) assert.equal((await post(`maps/${id}/worktree`, { from, branch: "x" })).code, 400);
  assert.deepEqual((await get(`maps/${id}/places`)).places.map(p => p.branch).sort(), ["full", "main", "ui/clean"]);

  const b = await ask(id, "b", "there", { parent: "a", from: one.id, folder: full.folder, branch: "full" });
  assert.equal(b.got.cwd, full.folder); assert.equal(b.before.branch, "main"); assert.match(b.got.blocks[0].text, /branch full/);
  assert.equal((await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "haiku", folder: "/" })).code, 400);
  git(dir, "stash", "-u"); git(dir, "switch", "-c", "elsewhere");
  const moved = await post(`maps/${id}/prompt`, { node: "a", prompt: "x", model: "haiku", branch: "main" });
  assert.deepEqual([moved.code, moved.was, moved.now.branch], [409, "main", "elsewhere"]); assert.equal(saved(id).nodes[0].turns.length, 1);
  const old = await post(`maps/${id}/worktree`, { from: dir, branch: "main", existing: true }); assert.equal(old.branch, "main", old.error);
  const on = await ask(id, "a", "x", { branch: "elsewhere" }); assert.match(on.got.blocks[0].text, /git branch elsewhere/);
  git(dir, "worktree", "remove", "--force", full.folder);
  const gone = await post(`maps/${id}/prompt`, { node: "b", prompt: "x", model: "haiku" }); assert.equal(gone.code, 409); assert.equal(gone.gone, true);
  assert.equal((await post(`maps/${id}/retry`, { node: "b" })).code, 409);
});
test("worktrees: agents work where the chat that started them does, or in one of their own", async () => {
  const { id, dir } = await project("agents");
  await ask(id, "a", "MOVE base"); const { id: other, dir: dir2 } = await project("agents2");
  const agentOf = async map => { for (let i = 0; i < 100; i++) { const n = saved(map).nodes.find(n => n.sub); if (n) return n; await new Promise(r => setTimeout(r, 50)); } throw Error("no agent"); };
  await post(`maps/${id}/prompt`, { node: "a", prompt: "AGENT", model: "haiku" });
  assert.equal((await agentOf(id)).turns[0].place.branch, "worktree-base"); await post(`maps/${id}/stop`, { node: "a" }); await settle(id, "a");
  await post(`maps/${other}/prompt`, { node: "a", prompt: "AGENT ISOLATED", model: "haiku" });
  const agent = await agentOf(other); assert.equal(agent.turns[0].place.branch, "main");
  await post(`maps/${other}/prompt`, { node: agent.id, prompt: "hello", model: "haiku" }); await settle(other, "a");
  const last = saved(other).nodes.find(n => n.sub).turns.at(-1);
  assert.equal(last.status, "done"); assert.equal(last.place.tree, path.join(dir2, ".claude/worktrees/agent-task1"));
  assert.equal(saved(other).nodes[0].turns[0].place.branch, "main");
});
test("a cloud chat is copied through a terminal in the page, into a worktree, and opened as a map", async () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "cloud-"))), git = (...a) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" });
  git("init", "-q", "-b", "main"); git("commit", "-q", "--allow-empty", "-m", "one");
  // Follows the terminal until `want` is in what it said.
  const watch = async (id, want) => {
    const stop = new AbortController(), late = setTimeout(() => stop.abort(), 8000); let said = "", raw = "";
    const res = await fetch(`${base}/api/teleport/${id}/events`, { signal: stop.signal });
    for await (const c of res.body.pipeThrough(new TextDecoderStream())) {
      raw += c; const parts = raw.split("\n\n"); raw = parts.pop();
      for (const p of parts) if (p.startsWith("data: ")) { const e = JSON.parse(p.slice(6)); said += e.type === "out" ? Buffer.from(e.data, "base64") : `<${e.type}>`; }
      if (said.includes(want)) { clearTimeout(late); return said; }                 // leaving the loop closes the stream
    }
    throw Error("never saw " + want + " in " + said);
  };
  assert.equal((await post("teleport", { folder: repo, session: "$(touch x)" })).code, 400);
  assert.equal((await post("teleport", { folder: path.join(tmp, "nowhere"), session: "" })).code, 400);

  const t = await post("teleport", { folder: repo, session: "claude --teleport session_01AbC", tree: true, cols: 90, rows: 20 });
  assert.equal(t.code, 200, t.error); assert.match(t.folder, /\.claude\/worktrees\/cloud-/);
  assert.match(await watch(t.id, "PICK"), /PICK session_01AbC 90x20/);
  assert.equal((await post(`teleport/${t.id}/import`)).code, 409, "nothing copied yet");
  await post(`teleport/${t.id}/input`, { data: "\r" });
  assert.match(await watch(t.id, "<found>"), /COPIED/);
  const { id } = await post(`teleport/${t.id}/import`), map = saved(id);
  assert.deepEqual(map.nodes[0].turns.map(x => [x.prompt, x.reply]), [["from the cloud", "cloud reply"], ["second", "more"]]);
  assert.equal(map.folder, t.folder, "it works in the copy here and not in the cloud's folder");
  const b = await ask(id, "b", "branch", { parent: map.nodes[0].id, from: map.nodes[0].turns[0].id });
  assert.deepEqual(b.got.seen, ["from the cloud", "branch"]); assert.equal(b.got.cwd, t.folder);
  assert.equal((await post(`teleport/${t.id}/input`, { data: "x" })).code, 404, "the terminal is gone");

  // Quitting without choosing a chat leaves nothing behind.
  const q = await post("teleport", { folder: repo, session: "", tree: true });
  await watch(q.id, "PICK any"); await post(`teleport/${q.id}/input`, { data: "q\r" }); await watch(q.id, "<end>");
  await post(`teleport/${q.id}/close`);
  assert.ok(!fs.existsSync(q.folder)); assert.ok(!git("branch").includes(path.basename(q.folder)));

  // A chat without a project is copied into the home folder, or any other folder, without a worktree.
  for (const [folder, want] of [["", home], [sessions, sessions]]) {
    const n = await post("teleport", { folder, session: "", tree: true });
    assert.equal(n.code, 200, n.error); assert.equal(n.folder, want);
    await watch(n.id, "PICK any"); await post(`teleport/${n.id}/input`, { data: "\r" }); await watch(n.id, "<found>");
    const { id } = await post(`teleport/${n.id}/import`), map = saved(id); assert.equal(map.folder, want);
    const r = await ask(id, map.nodes[0].id, "go on"); assert.equal(r.got.cwd, fs.realpathSync(want));
  }
});
