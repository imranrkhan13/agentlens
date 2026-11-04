/**
 * Automatic provider failover for OpenAI-compatible chat and completion calls.
 *
 * Failing (network errors, 5xx, 408, 429) or slow provider requests are retried
 * against another provider whose API key is present in the environment. The
 * original provider call site is never changed: the fallback rewrites the
 * request target and the response is returned to the caller as-is.
 */

import { sanitizeRequestUrl } from "./provider-inference.js";

export type FailoverProviderName = "openai" | "groq" | "mistral" | "openrouter" | "gemini";

type FailoverTarget = {
  name: FailoverProviderName;
  providerLabel: string;
  host: string;
  pathPrefix: string;
  keyEnv: string;
  defaultModel?: string;
};

const FAILOVER_TARGETS: FailoverTarget[] = [
  {
    name: "openai",
    providerLabel: "OpenAI",
    host: "api.openai.com",
    pathPrefix: "/v1",
    keyEnv: "OPENAI_API_KEY",
    defaultModel: "gpt-4o-mini",
  },
  {
    name: "groq",
    providerLabel: "Groq",
    host: "api.groq.com",
    pathPrefix: "/openai/v1",
    keyEnv: "GROQ_API_KEY",
    defaultModel: "llama-3.3-70b-versatile",
  },
  {
    name: "mistral",
    providerLabel: "Mistral",
    host: "api.mistral.ai",
    pathPrefix: "/v1",
    keyEnv: "MISTRAL_API_KEY",
    defaultModel: "mistral-small-latest",
  },
  {
    name: "openrouter",
    providerLabel: "OpenRouter",
    host: "openrouter.ai",
    pathPrefix: "/api/v1",
    keyEnv: "OPENROUTER_API_KEY",
  },
  {
    name: "gemini",
    providerLabel: "Gemini",
    host: "generativelanguage.googleapis.com",
    pathPrefix: "/v1beta/openai",
    keyEnv: "GEMINI_API_KEY",
    defaultModel: "gemini-2.0-flash",
  },
];

type FailoverStep = {
  target: FailoverTarget;
  userModel?: string;
};

export type FailoverConfig = {
  /** Ordered fallback steps taken when the original provider call fails or is slow. */
  chain: FailoverStep[];
  /** Requests still in flight after this many milliseconds are replaced. 0 disables slow replacement. */
  slowMs: number;
};

type ProviderHealth = {
  successes: number;
  failures: number;
  totalLatencyMs: number;
};

type FailoverSource = {
  /** Path kind of the original OpenAI-compatible request. */
  kind: "chat" | "completions";
  /** The model requested by the caller. */
  model: string;
  /** Raw request body as a string; the caller retains ownership of parsed content. */
  body: string;
  /** Path name of the original provider, used to avoid self-failover. */
  originalProviderLabel: string;
};

function readEnvironment(): Record<string, string | undefined> {
  const runtime = globalThis as typeof globalThis & {
    process?: { env?: Record<string, string | undefined> };
  };
  return runtime.process?.env ?? {};
}

function targetByName(name: string): FailoverTarget | undefined {
  return FAILOVER_TARGETS.find((target) => target.name === name.toLowerCase());
}

function parseStep(token: string): FailoverStep | undefined {
  const parts = token.toLowerCase().split(/[:/]/, 2);
  const name = parts[0];
  const model = parts[1];
  if (!name) return undefined;
  const target = targetByName(name);
  if (!target) return undefined;
  return model ? { target, userModel: model } : { target };
}

/** Build the failover chain and slow threshold from environment variables. */
export function readFailoverConfig(): FailoverConfig {
  const environment = readEnvironment();
  const slowRaw = environment.AGENTLENS_SLOW_MS?.trim();
  const slowParsed = slowRaw === undefined ? 30_000 : Number(slowRaw);
  const slowMs = Number.isFinite(slowParsed) && slowParsed >= 0 ? slowParsed : 0;

  const disabled = /^(0|false|no|off)$/i.test(environment.AGENTLENS_AUTO_FALLBACK?.trim() ?? "");
  if (disabled) return { chain: [], slowMs: 0 };

  let chain: FailoverStep[];
  const explicit = environment.AGENTLENS_FALLBACK?.trim();
  if (explicit) {
    chain = explicit
      .split(",")
      .map((token) => parseStep(token.trim()))
      .filter((step): step is FailoverStep => Boolean(step));
  } else {
    const available = FAILOVER_TARGETS.filter((target) => environment[target.keyEnv]?.trim());
    chain = available.map((target) => ({ target }));
  }
  return { chain, slowMs: chain.length === 0 ? 0 : slowMs };
}

const healthByProvider = new Map<string, ProviderHealth>();

/** Record the observed outcome of a provider attempt for automatic ranking. */
export function recordProviderHealth(providerLabel: string, success: boolean, latencyMs: number): void {
  if (!providerLabel) return;
  const health = healthByProvider.get(providerLabel) ?? { successes: 0, failures: 0, totalLatencyMs: 0 };
  if (success) health.successes += 1;
  else health.failures += 1;
  health.totalLatencyMs += Math.max(0, latencyMs);
  healthByProvider.set(providerLabel, health);
}

function healthScore(providerLabel: string): number {
  const health = healthByProvider.get(providerLabel);
  if (!health || health.successes + health.failures === 0) return 1;
  const attempts = health.successes + health.failures;
  const successRate = health.successes / attempts;
  const averageLatencyMs = health.totalLatencyMs / attempts;
  // Bonus for observed samples so a long healthy history does not get outrun
  // by a single lucky success.
  return successRate * 2 + Math.min(1, 1_000 / (averageLatencyMs || 1)) / 2;
}

/** Reorder the automatic chain, healthiest provider with a key first, skipping the original. */
export function orderFailoverChain(config: FailoverConfig, originalProviderLabel: string | undefined): FailoverStep[] {
  if (config.chain.length === 0) return [];
  const environment = readEnvironment();
  if (environment.AGENTLENS_FALLBACK?.trim()) return config.chain;
  return config.chain
    .filter((step) => step.target.providerLabel !== originalProviderLabel && environment[step.target.keyEnv]?.trim())
    .map((step) => ({ step, score: healthScore(step.target.providerLabel) }))
    .sort((left, right) => right.score - left.score)
    .map((entry) => entry.step);
}

/** Parse a provider request into an OpenAI-compatible failover source, when possible. */
export function parseFailoverSource(
  metadata: { provider: string; requestUrl: string; httpMethod: string },
  body: BodyInit | null | undefined,
): FailoverSource | undefined {
  if (metadata.httpMethod !== "POST" || typeof body !== "string") return undefined;
  const path = sanitizeRequestUrl(metadata.requestUrl)?.split("?")[0] ?? "";
  if (!/\/chat\/completions$/.test(path) && !/\/completions$/.test(path)) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return undefined;
  }
  const model = payload && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>).model
    : undefined;
  if (typeof model !== "string" || !model.trim()) return undefined;
  return {
    kind: /\/chat\/completions$/.test(path) ? "chat" : "completions",
    model: model.trim(),
    body,
    originalProviderLabel: metadata.provider,
  };
}

/**
 * Build the fetch arguments for one fallback attempt. Only chat/completions
 * endpoints and the model field are rewritten; conversation content stays
 * byte-identical to the original request.
 */
export function buildFailoverArgs(
  step: FailoverStep,
  source: FailoverSource,
  environment: Record<string, string | undefined>,
): { url: string; body: string; authorization: string; model: string } | undefined {
  const apiKey = environment[step.target.keyEnv]?.trim();
  if (!apiKey) return undefined;
  const model = step.userModel ?? step.target.defaultModel ?? source.model;
  let replacementBody: string | undefined;
  try {
    const payload = JSON.parse(source.body) as Record<string, unknown>;
    payload.model = model;
    replacementBody = JSON.stringify(payload);
  } catch {
    return undefined;
  }
  return {
    url: `https://${step.target.host}${step.target.pathPrefix}${source.kind === "chat" ? "/chat/completions" : "/completions"}`,
    body: replacementBody,
    authorization: `Bearer ${apiKey}`,
    model,
  };
}

/** Determine whether a completed response should trigger failover. */
export function isFailoverResponse(response: Response): boolean {
  if (response.ok) return false;
  return response.status >= 500 || response.status === 408 || response.status === 429;
}
