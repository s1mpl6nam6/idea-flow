// What the guide may know about the projects that chats work in: which worktrees are not merged yet, and their files.
// Only reads. Files that git ignores and files that usually hold secrets are left out everywhere.
const fs = require("node:fs"), path = require("node:path"), Trees = require("./worktrees.js");

const run = (dir, args) => Trees.git(dir, ["--no-optional-locks", ...args]).then(b => b.toString());   // does not get in the way of git at work elsewhere
const ask = (dir, args) => run(dir, args).then(s => s.trim(), () => "");
const names = s => s.split("\0").filter(Boolean), real = f => { try { return fs.realpathSync(f); } catch { return null; } };
const secret = f => f.split(/[\\/]/).some(s => /^(\.env(\..+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)|credentials|(credentials|secrets?)\.(json|ya?ml|toml|ini)|\.ssh|\.aws|\.gnupg)$|\.(pem|key|p12|pfx|keystore|jks|kdbx)$/i.test(s) && !/\.(example|sample|template)$/i.test(s));
const OURS = [".", ":(exclude).claude/worktrees"];

/* worktrees */

// What branches are merged into: the project's main branch here, and the one on its server as of the last fetch.
async function basesOf(main) {
  const remote = (await ask(main.root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).replace(/^origin\//, "");
  const has = ref => ask(main.root, ["rev-parse", "--verify", "-q", ref + "^{commit}"]), out = [];
  for (const name of [remote, "main", "master", "trunk", main.branch].filter(Boolean)) {
    if (await has("refs/heads/" + name)) out.push({ name, ref: "refs/heads/" + name });
    if (await has("refs/remotes/origin/" + name)) out.push({ name: "origin/" + name, ref: "refs/remotes/origin/" + name });
    if (out.length) break;
  }
  return out;
}
// Tries the merge without touching any folder. If it would change nothing the work is in there already, also when it was
// squashed into one commit or picked over, which the history alone does not tell.
async function compare(root, base) {
  const ahead = +await run(root, ["rev-list", "--count", `${base.ref}..HEAD`]); if (!ahead) return { base, ahead, merged: true };
  const behind = +await run(root, ["rev-list", "--count", `HEAD..${base.ref}`]), tree = await ask(root, ["rev-parse", base.ref + "^{tree}"]);
  try { return { base, ahead, behind, merged: (await run(root, ["merge-tree", "--write-tree", base.ref, "HEAD"])).trim().split("\n")[0] === tree }; }
  catch (e) { return { base, ahead, behind, merged: false, conflicts: e.code === 1 ? [...new Set((await conflicted(root, base)))] : null }; }
}
const conflicted = (root, base) => run(root, ["merge-tree", "--write-tree", "--name-only", "--no-messages", base.ref, "HEAD"]).then(() => [], e => String(e.out || "").trim().split("\n").slice(1));

// Every copy of the project a folder is in: { root, branch, main, base, changes, last, ahead, behind, merged, conflicts }.
async function worktrees(folder) {
  const list = await Trees.list(folder); if (!list.length) return [];
  const bases = await basesOf(list[0]);
  return Promise.all(list.map(async ({ root, branch }, i) => {
    const out = { root, branch, main: !i, base: bases[0]?.name, changes: await Trees.changes(root).catch(() => 0), last: await ask(root, ["log", "-1", "--format=%cs %s"]) };
    if (!bases.length || branch === bases[0].name) return out;
    try { const all = []; for (const b of bases) all.push(await compare(root, b)); const { base, ...best } = all.find(x => x.merged) || all[0]; return { ...out, ...best, base: base.name }; }
    catch (e) { return { ...out, error: e.message }; }
  }));
}

// The work in one worktree since it left the main branch: its commits, changed files, and the change to one file.
async function changes(root, file) {
  const main = (await Trees.list(root))[0], base = (await basesOf(main))[0], from = (base && await ask(root, ["merge-base", base.ref, "HEAD"])) || "HEAD";
  const fresh = names(await run(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", ...OURS])).filter(f => !secret(f));
  const diff = (...args) => run(root, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", ...args]);
  const changed = names(await diff("--name-only", "-z", from, "--", ...OURS)).filter(f => !secret(f));
  if (file) {
    file = path.normalize(file);
    if (fresh.includes(file)) return `New file, not committed. Read it with read_file.`;
    if (!changed.includes(file)) throw new Error(`${file} is not among the changed files.`);
    return diff(from, "--", ":(literal)" + file);
  }
  const commits = await ask(root, ["log", "-40", "--format=%h %cs %s", `${from}..HEAD`]), pending = new Set(names(await diff("--name-only", "-z", "HEAD", "--", ...OURS)));
  const size = new Map(names(await diff("--numstat", "-z", from, "--", ...OURS)).map(l => { const [add, del, f] = l.split("\t"); return [f, add === "-" ? "binary" : `+${add} -${del}`]; }));
  return `Compared with where it left ${base?.name || "its last commit"}.\nCommits:\n${commits || "none"}\n\nChanged files:\n${[...changed.map(f => `${f} (${size.get(f)}${pending.has(f) ? ", some of it not committed" : ""})`), ...fresh.map(f => `${f} (new, not committed)`)].join("\n") || "none"}`;
}

/* files */

const MOST = 20000, BIG = 1e6;
async function filesIn(root) {
  if (Trees.where(root).repo) return [...new Set(names(await run(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ...OURS])))].filter(f => !secret(f));
  const out = [], left = [""];                       // not a git project: look around, but not in hidden folders or packages
  while (left.length && out.length < MOST) {
    const dir = left.shift(); let list = []; try { list = await fs.promises.readdir(path.join(root, dir), { withFileTypes: true }); } catch {}
    for (const e of list) { const f = path.join(dir, e.name); if (e.name.startsWith(".") || e.name === "node_modules" || secret(f)) continue; if (e.isDirectory()) left.push(f); else if (e.isFile()) out.push(f); }
  }
  return out;
}
// The text of a file, or null if it is not one to read: too large, not text, or a link that leads out of the folder.
async function textOf(root, file) {
  const at = real(path.join(root, file)), top = real(root); if (!at || !at.startsWith(top + path.sep) || secret(path.relative(top, at))) return null;
  try { const s = await fs.promises.stat(at); if (!s.isFile() || s.size > BIG) return null; const t = await fs.promises.readFile(at, "utf8"); return t.includes("\0") ? null : t; } catch { return null; }
}
async function findFiles(root, { name, words }) {
  let list = await filesIn(root); const total = list.length;
  if (name) { const want = name.toLowerCase(); list = list.filter(f => f.toLowerCase().includes(want)); }
  if (!words?.length) return { list, total };
  const want = words.map(w => String(w).toLowerCase()).filter(Boolean), hits = [];
  for (let i = 0; i < Math.min(list.length, MOST) && hits.length < 100; i += 32) {
    const texts = await Promise.all(list.slice(i, i + 32).map(async f => [f, await textOf(root, f)]));
    for (const [file, text] of texts) if (text && want.some(w => text.toLowerCase().includes(w)))
      hits.push({ file, lines: text.split("\n").flatMap((l, n) => want.some(w => l.toLowerCase().includes(w)) ? [`${n + 1}: ${l.trim().slice(0, 200)}`] : []) });
  }
  return { hits, total };
}
async function readFile(root, file) {
  file = path.normalize(path.isAbsolute(file) ? path.relative(root, file) : file);
  if (!(await filesIn(root)).includes(file)) throw new Error(`There is no ${file} here that you may read. Files that git ignores or that may hold secrets are left out.`);
  const text = await textOf(root, file); if (text == null) throw new Error(`${file} is not a text file, or is too large.`); return text;
}

module.exports = { worktrees, changes, findFiles, readFile };
