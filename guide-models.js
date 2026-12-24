// The Guide's HTTP providers share the Chat Completions tool-calling format.
const ollama = (process.env.GUIDE_OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/+$/, "");
const openaiKey = process.env.GUIDE_OPENAI_API_KEY;
const gptModels = [...new Set((process.env.GUIDE_OPENAI_MODELS || "gpt-5").split(",").map(s => s.trim()).filter(Boolean))];

async function models() {
  let local = [];
  try {
    const response = await fetch(ollama + "/api/tags", { signal: AbortSignal.timeout(1500), redirect: "error" });
    if (response.ok) local = (await response.json()).models.map(m => m.name).filter(n => typeof n === "string");
  } catch {}
  return { ollama: local, openai: openaiKey ? gptModels : [] };
}

function provider(model) {
  const name = model.slice(model.indexOf(":") + 1);
  if (model.startsWith("ollama:")) return { name, url: ollama + "/v1/chat/completions", label: "Ollama" };
  if (model.startsWith("openai:")) {
    if (!openaiKey || !gptModels.includes(name)) throw new Error("Configure the Guide's OpenAI API key and model on the server.");
    return { name, url: "https://api.openai.com/v1/chat/completions", key: openaiKey, label: "OpenAI" };
  }
}

async function answer({ model, messages, tools, call, add, signal }) {
  const { name, url, key, label } = provider(model);
  const headers = { "content-type": "application/json" };
  if (key) headers.authorization = "Bearer " + key;
  for (let round = 0; round < 20; round++) {
    signal.throwIfAborted();
    let response;
    try {
      response = await fetch(url, {
        method: "POST", headers, signal, redirect: "error",
        body: JSON.stringify({ model: name, messages, tools, stream: false, ...(key ? { store: false } : {}) }),
      });
    } catch {
      signal.throwIfAborted();
      throw new Error(`Could not reach ${label}. Check that the provider is available.`);
    }
    const data = await response.json().catch(() => null);
    signal.throwIfAborted();
    if (!response.ok) {
      // Avoid echoing provider errors that may contain credentials or prompt content.
      const hint = label === "Ollama" ? "Check that the model is installed and supports tools." : "Check your API key, model access and billing.";
      throw new Error(`${label} returned HTTP ${response.status}. ${hint}`);
    }
    const choice = data?.choices?.[0], message = choice?.message;
    if (!message) throw new Error(`${label} returned no answer.`);
    if (message.content) add(message.content);
    if (choice.finish_reason === "length") throw new Error(`${label} reached its response limit.`);
    if (!message.tool_calls?.length) {
      if (!message.content) throw new Error(`${label} returned no answer.`);
      return;
    }

    messages.push({ role: "assistant", content: message.content || null, tool_calls: message.tool_calls });
    for (const tool of message.tool_calls) {
      signal.throwIfAborted();
      let result;
      try {
        const args = JSON.parse(tool.function.arguments);
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Tool arguments must be an object.");
        result = await call(tool.function.name, args);
      } catch (error) { result = error.message; }
      messages.push({ role: "tool", tool_call_id: tool.id, content: result });
    }
  }
  throw new Error("The Guide reached its tool call limit.");
}

module.exports = { answer, models };
