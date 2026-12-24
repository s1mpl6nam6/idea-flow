// Git worktrees: extra copies of a project's folder, each with its own branch checked out, so chats can work on
// different branches at the same time.
const fs = require("node:fs"), path = require("node:path"), { execFile } = require("node:child_process");

const read = file => { try { return fs.readFileSync(file, "utf8").trim(); } catch { return ""; } };
const real = dir => { try { return fs.realpathSync(dir); } catch { return null; } };

// What is checked out in a folder: { root, repo, branch }. root = the top of that copy of the project, repo = what all
// copies of the same project share. Reads git's files directly, since this runs after every step Claude takes.
function where(folder) {
  const start = real(folder); if (!start) return { root: folder, repo: null, branch: null };
  for (let dir = start; ; dir = path.dirname(dir)) {
    const dot = path.join(dir, ".git");
    if (fs.existsSync(dot)) {
      const link = fs.statSync(dot).isFile() && /^gitdir: (.*)/.exec(read(dot))?.[1], own = link ? path.resolve(dir, link) : dot;
      const shared = read(path.join(own, "commondir")), repo = real(shared ? path.resolve(own, shared) : own);
      return { root: dir, repo, branch: /^ref: refs\/heads\/(.+)/.exec(read(path.join(own, "HEAD")))?.[1] || null };
    }
    if (dir === path.dirname(dir)) return { root: start, repo: null, branch: null };
  }
}

const git = (dir, args, input) => new Promise((resolve, reject) => {
  const child = execFile("git", ["-C", dir, ...args], { maxBuffer: 1 << 29, encoding: "buffer", windowsHide: true }, (e, out, err) =>
    e ? reject(Object.assign(new Error(err.toString().trim().split("\n").at(-1).replace(/^(fatal|error): /, "") || e.message), { code: e.code, out })) : resolve(out));
  child.stdin.on("error", () => {}); child.stdin.end(input);
});
const INSIDE = ".claude/worktrees", SKIP = ["--", ".", `:(exclude)${INSIDE}`];

// Every copy of the project that `folder` is in, the main one first.
async function list(folder) {
  const at = where(folder); if (!at.repo) return [];
  const inside = path.relative(at.root, real(folder));     // a chat may work in a folder within the project
  return (await git(folder, ["worktree", "list", "--porcelain"])).toString().trim().split("\n\n").flatMap(entry => {
    const root = /^worktree (.*)/.exec(entry)?.[1];
    if (!root || /^bare$/m.test(entry) || !fs.existsSync(root)) return [];
    const same = path.join(root, inside);
    return [{ folder: fs.existsSync(same) ? same : root, ...where(root) }];
  });
}

// How many files have changes that are not committed.
const changes = async folder => {
  const { root, repo } = where(folder); if (!repo) return 0;
  return (await git(root, ["status", "--porcelain", "-uall", "--no-renames", "-z", ...SKIP])).toString().split("\0").filter(Boolean).length;
};

// Has git ignore the folder that worktrees are kept in, on this computer only. Without this, "git add" in the main
// folder would pick them up.
async function hide(folder) {
  const { repo } = where(folder), root = (await list(folder))[0].root;
  await git(root, ["check-ignore", "-q", INSIDE + "/x"]).catch(() => {
    const file = path.join(repo, "info", "exclude"), had = read(file); if (had.split("\n").includes(INSIDE + "/")) return;
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${had}${had ? "\n" : ""}${INSIDE}/\n`);
  });
}

// Makes a worktree next to the ones Claude Code makes itself. It gets a new branch that starts at what `from` has
// checked out, or with `existing` a branch there already is. `copy` brings along changes that are not committed.
async function add({ from, branch, existing, copy }) {
  const at = where(from), root = (await list(from))[0].root, made = path.join(root, INSIDE, branch.replaceAll("/", "-"));
  await git(root, ["check-ref-format", "--branch", branch]).catch(() => { throw new Error("Git does not allow that as a branch name."); });
  if (fs.existsSync(made)) throw new Error(`There is already a folder ${made}.`);
  await hide(from);
  await git(at.root, existing ? ["worktree", "add", made, branch] : ["worktree", "add", "-b", branch, made, "HEAD"]);
  if (copy) {
    const diff = await git(at.root, ["diff", "--binary", "HEAD", ...SKIP]);
    if (diff.length) await git(made, ["apply", "--whitespace=nowarn"], diff);
    for (const f of (await git(at.root, ["ls-files", "--others", "--exclude-standard", "-z", ...SKIP])).toString().split("\0").filter(Boolean))
      fs.cpSync(path.join(at.root, f), path.join(made, f), { recursive: true, verbatimSymlinks: true });
  }
  const same = path.join(made, path.relative(at.root, real(from)));
  return fs.existsSync(same) ? same : made;
}

// Undoes `add`. Git refuses when that would lose anything: changed files, or commits that are nowhere else.
async function remove(from, folder) { await git(from, ["worktree", "remove", where(folder).root]); }
const dropBranch = (from, branch) => git(from, ["branch", "-d", branch]);

module.exports = { git, where, list, changes, add, hide, remove, dropBranch };
