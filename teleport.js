// Runs `claude --teleport`, which copies a cloud chat to this computer, in a terminal that the page shows.
// It needs a terminal because it asks questions: whether to trust the folder, which chat, whether to stash changes.
// Those are left to the person. Only this one command can be started, never one that the page chooses.
const { spawn } = require("node:child_process"), { randomUUID } = require("node:crypto");

// `script`, which macOS and Linux come with, provides the terminal. It refuses the socket that Node uses for input, so
// that goes through `cat`. `cat` would wait for more input forever, so once Claude Code ends the group ends itself.
const INNER = `stty rows "$FLOW_ROWS" cols "$FLOW_COLS"; exec "$FLOW_CLAUDE" --teleport $FLOW_SESSION`;
const OUTER = `cat | { ${process.platform === "darwin" ? `script -q /dev/null sh -c '${INNER}'` : `script -qfc '${INNER}' /dev/null`}; kill 0; }`;

const jobs = new Map();
const supported = process.platform !== "win32";

// A link, an id, or a whole `claude --teleport ...` command. "" = choose from the list, null = none of these.
function idIn(text) {
  if (!text.trim() || /^claude\s+--teleport$/.test(text.trim())) return "";
  return /\b(?:session|cse)_[A-Za-z0-9]{1,80}\b/.exec(text)?.[0] || /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i.exec(text)?.[0] || null;
}

// `find` looks for the copied chat and returns its id once it is there.
function open({ claude, folder, session, cols, rows, env, find, closed }) {
  const child = spawn("sh", ["-c", OUTER], { cwd: folder, detached: true,
    env: { ...env, TERM: "xterm-256color", COLORTERM: "truecolor", FLOW_CLAUDE: claude, FLOW_SESSION: session, FLOW_COLS: String(cols), FLOW_ROWS: String(rows) } });
  const job = { id: randomUUID(), folder, found: null, over: false, page: null };
  let kept = [], leaving = 0;
  const tell = e => job.page ? job.page(e) : kept.push(e);
  const out = d => tell({ type: "out", data: d.toString("base64") });
  child.stdout.on("data", out); child.stderr.on("data", out); child.stdin.on("error", () => {});
  const look = () => { if (job.found) return; try { job.found = find() || null; } catch {} if (job.found) tell({ type: "found" }); };
  const timer = setInterval(look, 1000);
  const ended = new Promise(resolve => {
    const end = () => { if (job.over) return; job.over = true; clearInterval(timer); look(); tell({ type: "end" }); resolve(); };
    child.on("close", end); child.on("error", end);
  });
  const kill = signal => { try { process.kill(-child.pid, signal); } catch {} };
  job.input = text => { if (child.stdin.writable) child.stdin.write(text); };
  // Closing the terminal tells Claude Code to quit, the same as closing a terminal window.
  job.stop = async () => { if (!job.over) { kill("SIGTERM"); const late = setTimeout(() => kill("SIGKILL"), 2000); await ended; clearTimeout(late); } };
  job.close = async () => { if (!jobs.delete(job.id)) return; clearTimeout(leaving); await job.stop(); await closed(job); };
  job.watch = page => {
    clearTimeout(leaving); job.page = page; for (const e of kept) page(e); kept = [];
    return () => { if (job.page !== page) return; job.page = null; leaving = setTimeout(job.close, 5000); };   // a reload or a lost page
  };
  leaving = setTimeout(job.close, 15000);              // the page never came to watch
  jobs.set(job.id, job); return job;
}

module.exports = { open, idIn, supported, get: id => jobs.get(id), stopAll: () => { for (const j of jobs.values()) j.stop(); } };
