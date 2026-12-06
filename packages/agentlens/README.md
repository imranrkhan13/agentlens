# AgentLens

Privacy-safe telemetry and automatic provider failover for AI apps. AgentLens
records only the metadata you pass to `track`: it does not collect prompts,
completions, request bodies, authorization headers, or API keys.

## Install in two steps

```bash
npm install agentrelay-sdk
```

Then put your keys in the environment and you are done:

```bash
AGENTLENS_API_KEY=your_private_project_key   # from your AgentLens project
AGENTLENS_ENDPOINT=http://localhost:8001     # optional, default shown
OPENAI_API_KEY=...                           # optional, enables failover
GROQ_API_KEY=...                             # optional
GEMINI_API_KEY=...                           # optional
MISTRAL_API_KEY=...                          # optional
OPENROUTER_API_KEY=...                       # optional
```

Importing `agentrelay-sdk` in server-side code is enough. It reads the key and
endpoint from the environment and starts observing supported provider fetch
calls (OpenAI, Anthropic, Gemini, OpenRouter, Mistral, Groq, and Ollama)
without touching your call sites:

```js
import "agentrelay-sdk";
```

Set `AGENTLENS_AUTO_INIT=false` if you prefer the explicit `agentrelay.init()`
control described below.

## Replace failing or slow providers automatically

When a provider call fails (network errors, HTTP 5xx, 408, 429) or runs longer
than the slow threshold, AgentLens transparently retries the same request
against another provider whose key is in your environment and returns that
response — with a log line telling you which provider served the call.

```bash
AGENTLENS_FALLBACK=groq                       # fix the fallback provider
AGENTLENS_FALLBACK=groq/llama-3.3-70b-versatile,openai  # order and models
AGENTLENS_AUTO_FALLBACK=false                 # disable failover entirely
AGENTLENS_SLOW_MS=10000                       # replace requests slower than 10s (default 30s)
```

Without `AGENTLENS_FALLBACK`, AgentLens picks the healthiest provider with a
key available based on the success rate and latency it has observed in your
process. Failover only applies to OpenAI-compatible `chat/completions` and
`completions` calls; every attempt (original and fallback) is recorded as
telemetry. The original response body is used when failover is impossible.

## Guided setup (optional)

Create a project in AgentLens first, then open a terminal in your app folder:

```bash
npx agentrelay init
```

The guided setup asks for your private project key, detects a supported app,
adds the registration it needs, writes a local config, and checks its work.
Your normal supported AI calls stay unchanged.

It supports Next.js, Node.js, Express, FastAPI, Django, and Python apps. For a
remote AgentLens service, enter its API address when asked. The default is
`http://localhost:8001`.

Your project key is stored in an environment file and is never printed by the
CLI. Do not commit that file or use the key in browser code.

## Compare providers on your own use case

Open **Find my AI provider** in AgentLens, describe the job in plain language,
and choose the providers you want to compare. AgentLens creates visible,
synthetic checks and gives you one short-lived command:

```bash
npx agentrelay match --code YOUR_ONE_TIME_CODE
```

The runner reads supported provider credentials from your existing local
environment, sends the same synthetic checks to each selected model, and scores
instruction following, reliability, latency, and estimated token cost. API
keys and raw model responses are never uploaded. Only the metadata-only
scorecard is returned to your private AgentLens account.

Supported local credentials include `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
`GEMINI_API_KEY`, `GROQ_API_KEY`, `MISTRAL_API_KEY`, and
`OPENROUTER_API_KEY`. Ollama uses `OLLAMA_HOST` or its standard local address.

## Manual setup and custom AI services

```ts
import agentrelay from "agentrelay-sdk";

agentrelay.init({
  apiKey: process.env.AGENTLENS_API_KEY!,
});

await agentrelay.track({
  provider: "OpenAI",
  model: "gpt-4.1",
  latencyMs: 200,
  success: true,
});
```

`init` defaults to `http://localhost:8001`. Point it at a deployed AgentLens API
by supplying its API root (not `/v1`):

```ts
agentrelay.init({
  apiKey: process.env.AGENTLENS_API_KEY!,
  endpoint: "https://api.example.com",
});
```

Named imports are supported too:

```ts
import { init, track } from "agentrelay-sdk";

init({ apiKey: process.env.AGENTLENS_API_KEY! });
await track({ provider: "custom-provider", model: "model-name", latencyMs: 42, success: true });
```

`track` sends a `POST /v1/events` request using the configured project API key
in the `x-api-key` header. It returns a promise and throws `AgentLensError` for
bad configuration, timeouts, network failures, and non-success HTTP responses.
For non-2xx responses, `AgentLensHttpError` also exposes `status`,
`statusText`, `responseBody`, and `requestId`.

Keep the project key in server-side environment variables only. Do not import
or initialize this package in browser code in production. Local browser testing
is available with an explicit warning:

```ts
agentrelay.init({
  apiKey: process.env.AGENTLENS_API_KEY!,
  allowBrowser: true,
});
```

Browser mode is also enabled automatically when `NODE_ENV === "development"`.
In either case the SDK emits:

```text
[AgentLens] Browser mode enabled. Do not use ingestion keys in production.
```

## Automatic AI-service activity

`init` (and the simpler `agentrelay-sdk/register` import) automatically observes
`fetch` calls to supported provider API hosts:
OpenAI, Anthropic, Gemini, OpenRouter, Mistral, Groq, and Ollama. Existing
calls continue to use the same URL and request body; AgentLens sends a separate
metadata-only event after the provider request completes.

- Gemini models are read from the `/models/{model}:generateContent` URL.
- OpenRouter, Mistral, Groq, OpenAI, Anthropic, and Ollama models are read from
  the request body's `model` field.
- HTTP status, latency, method, sanitized request URL, endpoint, retry count
  (zero for one directly observed fetch attempt), and error category are sent.
- Usage counts and a cost are sent only when the provider response explicitly
  includes them. AgentLens does not maintain a stale hard-coded pricing table.

Prompt content, completions, headers, raw request bodies, URL query parameters,
and credentials are never sent. If AgentLens cannot determine a model, it does
not create an automatic event. Disable the observer when needed:

```ts
agentrelay.init({
  apiKey: process.env.AGENTLENS_API_KEY!,
  autoInstrumentFetch: false,
});
```

## Event fields

Required: `provider`, `model`, `latencyMs`, and `success`.

Optional: `statusCode`, `inputTokens`, `outputTokens`, `estimatedCost`,
`errorCategory`, `retryCount`, `requestUrl`, `endpoint`, `httpMethod`, and
`instrumentationType`. When a failed event omits `errorCategory`, AgentLens
derives one from the HTTP status when possible (for example, `429` becomes
`Rate Limit`).

The package copies only these fields into its HTTP payload, preventing an
accidental spread of prompts or provider request objects into telemetry.

## Build from this repository

```bash
cd packages/agentlens
npm install
npm run typecheck
npm run build
```

The build produces:

```text
dist/index.js    # ESM
dist/index.cjs   # CommonJS
dist/index.d.ts  # TypeScript declarations
```

## Verify against a local AgentLens API

Start the API at `http://localhost:8001`, sign in to the local AgentLens
dashboard, and create a project. Copy the one-time project ingestion key shown
after creation, then run the included package self-import example:

```bash
AGENTLENS_API_KEY=your_project_key npm run verify:local
```

The example imports `agentrelay-sdk` by package name, initializes it, and sends a
real event. It prints the accepted HTTP status and request ID without printing
the API key.
