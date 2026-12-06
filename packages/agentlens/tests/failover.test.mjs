import assert from "node:assert/strict";

const recordedEvents = [];
const originalFetch = globalThis.fetch;
const savedEnv = {
  fallback: process.env.AGENTLENS_FALLBACK,
  autoFallback: process.env.AGENTLENS_AUTO_FALLBACK,
  slow: process.env.AGENTLENS_SLOW_MS,
  openai: process.env.OPENAI_API_KEY,
  groq: process.env.GROQ_API_KEY,
};

process.env.AGENTLENS_FALLBACK = "groq:llama-fallback";
process.env.OPENAI_API_KEY = "test-openai-key";
process.env.GROQ_API_KEY = "test-groq-key";
delete process.env.AGENTLENS_AUTO_FALLBACK;
delete process.env.AGENTLENS_SLOW_MS;

let openaiCalls = 0;
let groqCalls = 0;
let openaiStatus = 500;
let groqBodies = [];

globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.toString();
  const body = init?.body ? JSON.parse(init.body) : null;
  if (url === "http://agentlens.test/v1/events") {
    recordedEvents.push(JSON.parse(init.body));
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.openai.com/v1/chat/completions") {
    openaiCalls += 1;
    return new Response(JSON.stringify({ error: "original failure" }), { status: openaiStatus, headers: { "content-type": "application/json" } });
  }
  if (url === "https://api.groq.com/openai/v1/chat/completions") {
    groqCalls += 1;
    groqBodies.push(body);
    assert.ok(init.headers.get("authorization").includes("test-groq-key"));
    return new Response(JSON.stringify({ choices: [{ message: { content: "fallback answer" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  throw new Error(`Unexpected request: ${url}`);
};

const agentlens = await import("agentrelay-sdk");
agentlens.default.init({ apiKey: "test-key", endpoint: "http://agentlens.test" });

const response = await fetch("https://api.openai.com/v1/chat/completions", {
  method: "POST",
  headers: { authorization: "Bearer test-openai-key", "x-api-key": "stale" },
  body: JSON.stringify({ model: "gpt-4.1", messages: [{ role: "user", content: "hello" }] }),
});
const payload = await response.json();

assert.equal(openaiCalls, 1);
assert.equal(groqCalls, 1);
assert.equal(payload.choices[0].message.content, "fallback answer");
assert.equal(groqBodies[0].model, "llama-fallback");
assert.equal(groqBodies[0].messages[0].content, "hello");

// Original failure and fallback success are both recorded.
for (let attempt = 0; attempt < 40 && recordedEvents.length < 2; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 5));
}
const byProvider = Object.fromEntries(recordedEvents.map((event) => [event.provider, event]));
assert.equal(byProvider.OpenAI.success, false);
assert.equal(byProvider.OpenAI.statusCode, 500);
assert.equal(byProvider.Groq.success, true);
assert.equal(byProvider.Groq.model, "llama-fallback");
assert.equal(byProvider.Groq.inputTokens, 5);

// Non-retryable original failures are not replaced.
recordedEvents.length = 0;
openaiCalls = 0;
groqCalls = 0;
openaiStatus = 404;
await fetch("https://api.openai.com/v1/chat/completions", {
  method: "POST",
  body: JSON.stringify({ model: "gpt-4.1", messages: [] }),
});
assert.equal(openaiCalls, 1);
assert.equal(groqCalls, 0);
for (let attempt = 0; attempt < 40 && recordedEvents.length < 1; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 5));
}
assert.equal(recordedEvents.length, 1);
assert.equal(recordedEvents[0].errorCategory, "Not Found");

globalThis.fetch = originalFetch;
for (const [key, value] of Object.entries(savedEnv)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
console.log("Automatic provider failover passed.");
