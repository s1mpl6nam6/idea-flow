// What the person wants chats to know: one text for every chat, and one for each box. It travels with a prompt, since
// Claude Code keeps the instructions a chat began with, and only when it differs from what that chat was last given.
const { createHash } = require("node:crypto");
const mark = s => s ? createHash("sha1").update(s).digest("hex").slice(0, 12) : "";

// `knows` = marks of the versions a chat already has. Returns the marks from now on and, if something is new,
// `told` (for the page) and `note` (for Claude).
module.exports = function news(knows, every, box) {
  const inside = box?.context || "", now = { every: mark(every), box: mark(inside) };
  if (now.every === (knows?.every || "") && now.box === (knows?.box || "")) return { knows: now };
  const part = (tag, s) => s ? `<${tag}>\n${s}\n</${tag}>` : `<${tag}>(empty)</${tag}>`;
  return { knows: now, told: { every, box: inside, title: box?.title || "" }, note: `<shared_context>
The person keeps notes in Idea flow that several of their chats share. This is the current version, complete. It replaces every earlier <shared_context> in this chat, and where it differs from what was said before, go by this one. Apply it from now on without remarking on it, and pass on what matters when you give an agent instructions.
${part("for_every_chat", every)}
${box ? `This chat is in a group${box.title ? ` named ${JSON.stringify(box.title)}` : ""}:\n` : ""}${part("for_this_group", inside)}
</shared_context>` };
};
