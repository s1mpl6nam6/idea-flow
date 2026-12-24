// API keys, kept in the Mac's keychain (where macOS stores passwords) under the name Bluetree. They are never written to a file or sent to the page.
const { execFileSync } = require("node:child_process");
const TOOL = process.env.SECURITY_BIN || "/usr/bin/security", NAME = "Bluetree";
const SERVICES = {
  anthropic: { url: (process.env.ANTHROPIC_API_URL || "https://api.anthropic.com/v1") + "/models?limit=1000", head: key => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }), who: "Anthropic" },
  openai: { url: (process.env.OPENAI_API_URL || "https://api.openai.com/v1") + "/models", head: key => ({ authorization: "Bearer " + key }), who: "OpenAI" },
};
const works = process.platform === "darwin" || !!process.env.SECURITY_BIN, known = new Map(), models = new Map();
const tool = (args, input) => execFileSync(TOOL, args, { input, encoding: "utf8", timeout: 20000, stdio: ["pipe", "pipe", "ignore"] });
const sure = service => { if (!Object.hasOwn(SERVICES, service)) throw new Error("Unknown service."); return SERVICES[service]; };

function get(service) {
  sure(service); if (!works) return null;
  if (!known.has(service)) { let key = null; try { key = tool(["find-generic-password", "-s", NAME, "-a", service, "-w"]).trim() || null; } catch {} known.set(service, key); }
  return known.get(service);
}
// Which models a key can use. This costs nothing, and shows whether the key works.
async function check(service, key) {
  const { url, head, who } = sure(service); let r;
  try { r = await fetch(url, { headers: head(key), signal: AbortSignal.timeout(15000) }); } catch { throw new Error(`Could not reach ${who} to check the key.`); }
  if (r.status === 401 || r.status === 403) throw new Error(`${who} does not accept this key.`);
  if (!r.ok) throw new Error(`${who} could not check the key (error ${r.status}). Try again later.`);
  const list = new Set((await r.json()).data.map(x => x.id)); models.set(service, list); return list;
}
async function set(service, key) {
  sure(service); if (!works) throw new Error("API keys need the Mac's keychain, so they only work on a Mac.");
  if (!/^[\w-]{20,400}$/.test(key)) throw new Error("That does not look like an API key.");
  await check(service, key);
  // Handed over on stdin, because other programs can see a command's arguments.
  try { tool(["-i"], `add-generic-password -U -s ${NAME} -a ${service} -w ${key}\n`); } catch { throw new Error("The keychain did not save the key."); }
  known.delete(service); if (get(service) !== key) { known.delete(service); throw new Error("The keychain did not save the key."); }
}
function remove(service) { sure(service); try { tool(["delete-generic-password", "-s", NAME, "-a", service]); } catch {} known.delete(service); models.delete(service); if (get(service)) throw new Error("The keychain did not remove the key."); }
// The models of a saved key, or null if they are not known. A key that stopped working then fails with the first prompt, which says why.
const modelsOf = async service => { const key = get(service); if (!key) return null; return models.get(service) || check(service, key).catch(() => null); };
const state = () => Object.fromEntries(Object.keys(SERVICES).map(s => [s, get(s) ? { ends: get(s).slice(-4) } : null]));

module.exports = { get, modelsOf, remove, set, state, works };
