/**
 * Privacy-safe telemetry for any AI provider. This SDK deliberately accepts
 * metadata only: prompts, completions, request bodies, headers, and secrets
 * are never part of the telemetry payload.
 */

import {
  buildFailoverArgs,
  isFailoverResponse,
  orderFailoverChain,
  parseFailoverSource,
  readFailoverConfig,
  recordProviderHealth,
  type FailoverConfig,
} from "./failover.js";
import {
  extractProviderResponseUsage,
  inferErrorCategory,
  inspectProviderRequest,
  sanitizeRequestUrl,
} from "./provider-inference.js";

const DEFAULT_ENDPOINT = "http://localhost:8001";
const DEFAULT_TIMEOUT_MS = 5_000;

export type InstrumentationType = "native" | "generic";

export interface AgentLensConfig {
  /** A project ingestion key. Keep it in a server-side environment variable. */
  apiKey: string;
  /** AgentLens API root, without `/v1`. Defaults to http://localhost:8001. */
  endpoint?: string;
  /** Maximum time to wait for the AgentLens ingestion API. Defaults to 5000 ms. */
  timeoutMs?: number;
  /**
   * Allow browser telemetry during local development. Never enable this in
   * production because project ingestion keys must remain server-side.
   */
  allowBrowser?: boolean;
  /** Observe supported provider fetch calls without changing their call sites. Defaults to true. */
  autoInstrumentFetch?: boolean;
}

export interface TelemetryEvent {
  /** The provider reported by your SDK or custom model endpoint. */
  provider: string;
  /** The model reported by your SDK or custom model endpoint. */
  model: string;
  latencyMs: number;
  success: boolean;
  statusCode?: number;
  inputTokens?: number;
  outputTokens?: number;
  estimatedCost?: number;
  errorCategory?: string;
  retryCount?: number;
  /** Sanitized provider request URL. Query parameters and fragments are removed. */
  requestUrl?: string;
  /** Provider API origin or explicitly reported endpoint. */
  endpoint?: string;
  /** HTTP method used for the provider call. */
  httpMethod?: string;
  /** Use `generic` for custom telemetry. Native adapters set this themselves. */
  instrumentationType?: InstrumentationType;
}

export interface TelemetryDelivery {
  /** HTTP status returned by the ingestion API. */
  status: number;
  /** AgentLens request ID, when the API returned one. */
  requestId?: string;
}

export class AgentLensError extends Error {
  override readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "AgentLensError";
    this.cause = options?.cause;
  }
}

export class AgentLensHttpError extends AgentLensError {
  readonly status: number;
  readonly statusText: string;
  readonly responseBody: string;
  readonly requestId?: string;

  constructor(options: {
    url: string;
    status: number;
    statusText: string;
    responseBody: string;
    requestId?: string;
  }) {
    const responseSummary = options.responseBody
      ? ` Response: ${options.responseBody}`
      : " The server did not provide a response body.";
    const requestId = options.requestId ? ` Request ID: ${options.requestId}.` : "";
    super(
      `AgentLens telemetry request failed: POST ${options.url} returned ${options.status} ${options.statusText}.${responseSummary}${requestId}`,
    );
    this.name = "AgentLensHttpError";
    this.status = options.status;
    this.statusText = options.statusText;
    this.responseBody = options.responseBody;
    this.requestId = options.requestId;
  }
}

type ActiveConfig = {
  apiKey: string;
  endpoint: string;
  timeoutMs: number;
  allowBrowser: boolean;
  autoInstrumentFetch: boolean;
  failover: FailoverConfig;
};

type EventPayload = {
  provider: string;
  model: string;
  latencyMs: number;
  success: boolean;
  statusCode?: number;
  inputTokens?: number;
  outputTokens?: number;
  estimatedCost?: number;
  errorCategory?: string;
  retryCount?: number;
  requestUrl?: string;
  endpoint?: string;
  httpMethod?: string;
  instrumentationType: InstrumentationType;
};

let activeConfig: ActiveConfig | undefined;
let originalFetch: typeof globalThis.fetch | undefined;
let instrumentedFetch: typeof globalThis.fetch | undefined;

function isDevelopmentRuntime(): boolean {
  const runtime = globalThis as typeof globalThis & {
    process?: { env?: { NODE_ENV?: string } };
  };
  return runtime.process?.env?.NODE_ENV === "development";
}

function assertServerRuntime(allowBrowser = false, warnInBrowser = false): void {
  if (typeof window !== "undefined") {
    if (allowBrowser || isDevelopmentRuntime()) {
      if (warnInBrowser) {
        console.warn("[AgentLens] Browser mode enabled. Do not use ingestion keys in production.");
      }
    } else {
      throw new AgentLensError(
        "AgentLens ingestion keys must only be used in server-side code, never in browser code.",
      );
    }
  }

  if (typeof globalThis.fetch !== "function") {
    throw new AgentLensError(
      "AgentLens requires a Fetch implementation. Use Node.js 18 or newer, or provide a compatible global fetch.",
    );
  }
}

function readRequiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new AgentLensError(`AgentLens ${name} must be a non-empty string.`);
  }
  return value.trim();
}

function normalizeEndpoint(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (cause) {
    throw new AgentLensError(
      "AgentLens endpoint must be a valid absolute http or https URL, for example http://localhost:8001.",
      { cause },
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new AgentLensError("AgentLens endpoint must use the http or https protocol.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new AgentLensError("AgentLens endpoint must be a plain API root URL without credentials, query parameters, or a hash.");
  }

  const pathname = parsed.pathname.replace(/\/+$/, "");
  if (pathname === "/v1" || pathname.endsWith("/v1")) {
    throw new AgentLensError(
      "AgentLens endpoint must be the API root, not a /v1 URL. Use http://localhost:8001 instead of http://localhost:8001/v1.",
    );
  }

  parsed.pathname = pathname || "/";
  return parsed.toString().replace(/\/$/, "");
}

function assertPositiveTimeout(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new AgentLensError("AgentLens timeoutMs must be a positive finite number.");
  }
  return value;
}

function readOptionalBoolean(value: unknown, name: string, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  if (typeof value !== "boolean") {
    throw new AgentLensError(`AgentLens ${name} must be a boolean when supplied.`);
  }
  return value;
}

/** Configure the process-wide AgentLens telemetry client. */
export function init(config?: AgentLensConfig): void {
  const effectiveConfig: Partial<AgentLensConfig> = config ?? readEnvironmentConfig();
  assertServerRuntime(effectiveConfig?.allowBrowser === true, true);
  if (!effectiveConfig || typeof effectiveConfig !== "object") {
    throw new AgentLensError("AgentLens init requires a configuration object.");
  }

  activeConfig = {
    apiKey: readRequiredString(effectiveConfig.apiKey, "apiKey"),
    endpoint: normalizeEndpoint(effectiveConfig.endpoint ?? DEFAULT_ENDPOINT),
    timeoutMs: effectiveConfig.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : assertPositiveTimeout(effectiveConfig.timeoutMs),
    allowBrowser: readOptionalBoolean(effectiveConfig.allowBrowser, "allowBrowser", false),
    autoInstrumentFetch: readOptionalBoolean(effectiveConfig.autoInstrumentFetch, "autoInstrumentFetch", true),
    failover: readFailoverConfig(),
  };
  installFetchInstrumentation();
}

function readEnvironmentConfig(): Partial<AgentLensConfig> {
  const environment = readProcessEnvironment();
  const apiKey = environment.AGENTLENS_API_KEY?.trim();
  const endpoint = environment.AGENTLENS_ENDPOINT?.trim();
  if (!apiKey) {
    throw new AgentLensError(
      "AgentLens init was called without a configuration object and AGENTLENS_API_KEY is not set.",
    );
  }
  return {
    apiKey,
    ...(endpoint ? { endpoint } : {}),
  };
}

function readProcessEnvironment(): Record<string, string | undefined> {
  return (globalThis as typeof globalThis & { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
}

function assertFiniteNumber(value: unknown, name: string, minimum = 0): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum) {
    throw new AgentLensError(`AgentLens ${name} must be a finite number greater than or equal to ${minimum}.`);
  }
}

function assertOptionalInteger(value: unknown, name: string, minimum = 0): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < minimum)) {
    throw new AgentLensError(`AgentLens ${name} must be an integer greater than or equal to ${minimum}.`);
  }
}

function normalizeOptionalRequestUrl(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new AgentLensError(`AgentLens ${name} must be a non-empty http or https URL when supplied.`);
  }
  const sanitized = sanitizeRequestUrl(value.trim());
  if (!sanitized) {
    throw new AgentLensError(`AgentLens ${name} must be a valid http or https URL when supplied.`);
  }
  return sanitized;
}

function normalizeOptionalEndpoint(value: unknown): string | undefined {
  const sanitized = normalizeOptionalRequestUrl(value, "endpoint");
  return sanitized?.replace(/\/$/, "");
}

function normalizeOptionalHttpMethod(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[A-Za-z]+$/.test(value.trim())) {
    throw new AgentLensError("AgentLens httpMethod must contain only HTTP method letters when supplied.");
  }
  return value.trim().toUpperCase();
}

function buildPayload(event: TelemetryEvent): EventPayload {
  if (!event || typeof event !== "object") {
    throw new AgentLensError("AgentLens track requires a telemetry event object.");
  }

  const provider = readRequiredString(event.provider, "telemetry provider");
  const model = readRequiredString(event.model, "telemetry model");
  assertFiniteNumber(event.latencyMs, "latencyMs");

  if (typeof event.success !== "boolean") {
    throw new AgentLensError("AgentLens success must be a boolean.");
  }
  if (event.statusCode !== undefined && (!Number.isInteger(event.statusCode) || event.statusCode < 100 || event.statusCode > 599)) {
    throw new AgentLensError("AgentLens statusCode must be an integer between 100 and 599.");
  }
  if (event.inputTokens !== undefined) assertOptionalInteger(event.inputTokens, "inputTokens");
  if (event.outputTokens !== undefined) assertOptionalInteger(event.outputTokens, "outputTokens");
  if (event.retryCount !== undefined) assertOptionalInteger(event.retryCount, "retryCount");
  if (event.estimatedCost !== undefined) assertFiniteNumber(event.estimatedCost, "estimatedCost");

  if (event.errorCategory !== undefined && (typeof event.errorCategory !== "string" || !event.errorCategory.trim())) {
    throw new AgentLensError("AgentLens errorCategory must be a non-empty string when supplied.");
  }
  if (event.instrumentationType !== undefined && event.instrumentationType !== "native" && event.instrumentationType !== "generic") {
    throw new AgentLensError("AgentLens instrumentationType must be either native or generic.");
  }

  const requestUrl = normalizeOptionalRequestUrl(event.requestUrl, "requestUrl");
  const endpoint = normalizeOptionalEndpoint(event.endpoint) ?? (requestUrl ? new URL(requestUrl).origin : undefined);
  const httpMethod = normalizeOptionalHttpMethod(event.httpMethod);
  const errorCategory = event.errorCategory?.trim() ?? (!event.success ? inferErrorCategory(event.statusCode) : undefined);

  // Copy only supported metadata, so arbitrary request objects cannot leak
  // prompts, completions, authorization headers, or provider request bodies.
  return {
    provider,
    model,
    latencyMs: event.latencyMs,
    success: event.success,
    ...(event.statusCode === undefined ? {} : { statusCode: event.statusCode }),
    ...(event.inputTokens === undefined ? {} : { inputTokens: event.inputTokens }),
    ...(event.outputTokens === undefined ? {} : { outputTokens: event.outputTokens }),
    ...(event.estimatedCost === undefined ? {} : { estimatedCost: event.estimatedCost }),
    ...(errorCategory === undefined ? {} : { errorCategory }),
    ...(event.retryCount === undefined ? {} : { retryCount: event.retryCount }),
    ...(requestUrl === undefined ? {} : { requestUrl }),
    ...(endpoint === undefined ? {} : { endpoint }),
    ...(httpMethod === undefined ? {} : { httpMethod }),
    instrumentationType: event.instrumentationType ?? "generic",
  };
}

function elapsedMilliseconds(startedAt: number): number {
  const now = typeof performance !== "undefined" ? performance.now() : Date.now();
  return Math.max(0, now - startedAt);
}

function startTimestamp(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function isAgentLensIngestionRequest(requestUrl: string, config: ActiveConfig): boolean {
  return sanitizeRequestUrl(requestUrl) === sanitizeRequestUrl(`${config.endpoint}/v1/events`);
}

async function readResponseUsage(response: Response) {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) return {};
  try {
    return extractProviderResponseUsage(await response.clone().json());
  } catch {
    // The provider response remains untouched; usage metadata is optional.
    return {};
  }
}

function reportAutomaticTelemetry(event: TelemetryEvent, config: ActiveConfig): void {
  try {
    void deliver(buildPayload(event), config).catch((error: unknown) => {
      console.warn("[AgentLens] Automatic telemetry delivery failed.", error);
    });
  } catch (error) {
    console.warn("[AgentLens] Automatic telemetry enrichment failed.", error);
  }
}

type AttemptOutcome =
  | { kind: "response"; response: Response; latencyMs: number }
  | { kind: "error"; error: unknown; latencyMs: number; userAborted: boolean }
  | { kind: "slow"; latencyMs: number };

/**
 * Run one provider request, with an optional slow-request abort. When the
 * slow timer fires first, the request is aborted and the fetch rejection is
 * surfaced as a `slow` outcome instead of a hard error.
 */
async function attemptProviderCall(
  perform: (requestInit: RequestInit) => Promise<Response>,
  init: RequestInit | undefined,
  slowMs: number,
): Promise<AttemptOutcome> {
  const userSignal = init?.signal ?? undefined;
  const controller = new AbortController();
  let signal: AbortSignal = controller.signal;
  let slowCapable = true;
  if (userSignal) {
    if (typeof AbortSignal.any === "function") {
      signal = AbortSignal.any([userSignal, controller.signal]);
    } else {
      slowCapable = false;
    }
  }
  let slowFired = false;
  const timer = slowMs > 0 && slowCapable
    ? setTimeout(() => {
        slowFired = true;
        controller.abort();
      }, slowMs)
    : undefined;
  const startedAt = startTimestamp();

  try {
    const response = await perform({ ...(init ?? {}), signal });
    return { kind: "response", response, latencyMs: elapsedMilliseconds(startedAt) };
  } catch (error) {
    if (slowFired && userSignal?.aborted !== true) {
      return { kind: "slow", latencyMs: elapsedMilliseconds(startedAt) };
    }
    return {
      kind: "error",
      error,
      latencyMs: elapsedMilliseconds(startedAt),
      userAborted: userSignal?.aborted === true,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type ObservedAttempt = {
  provider: string;
  model: string;
  latencyMs: number;
  requestUrl: string;
  endpoint: string;
  httpMethod: string;
  retryCount: number;
};

function reportResponseTelemetry(response: Response, attempt: ObservedAttempt, config: ActiveConfig): void {
  void readResponseUsage(response)
    .then((usage) => {
      reportAutomaticTelemetry(
        {
          provider: attempt.provider,
          model: attempt.model,
          latencyMs: attempt.latencyMs,
          success: response.ok,
          statusCode: response.status,
          retryCount: attempt.retryCount,
          requestUrl: attempt.requestUrl,
          endpoint: attempt.endpoint,
          httpMethod: attempt.httpMethod,
          ...usage,
          instrumentationType: "native",
        },
        config,
      );
    })
    .catch((error: unknown) => {
      console.warn("[AgentLens] Automatic telemetry enrichment failed.", error);
    });
}

function reportFailureTelemetry(
  attempt: ObservedAttempt,
  errorCategory: string,
  config: ActiveConfig,
): void {
  reportAutomaticTelemetry(
    {
      provider: attempt.provider,
      model: attempt.model,
      latencyMs: attempt.latencyMs,
      success: false,
      errorCategory,
      retryCount: attempt.retryCount,
      requestUrl: attempt.requestUrl,
      endpoint: attempt.endpoint,
      httpMethod: attempt.httpMethod,
      instrumentationType: "native",
    },
    config,
  );
}

function fallbackHeaders(init: RequestInit | undefined, authorization: string): Headers {
  const headers = new Headers(init?.headers ?? undefined);
  headers.delete("x-api-key");
  headers.delete("x-goog-api-key");
  headers.delete("anthropic-version");
  headers.set("authorization", authorization);
  return headers;
}

function describeOriginalFailure(outcome: Extract<AttemptOutcome, { kind: "error" | "slow" }>, provider: string): string {
  return outcome.kind === "slow"
    ? `was slow (${Math.round(outcome.latencyMs)} ms)`
    : `failed (${inferErrorCategory(undefined, outcome.error) ?? "Request Error"})`;
}

function responseFailureReason(provider: string, response: Response): string {
  return `failed (HTTP ${response.status})`;
}

async function observeSingleAttempt(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  metadata: NonNullable<ReturnType<typeof inspectProviderRequest>>,
  config: ActiveConfig,
): Promise<Response> {
  const startedAt = startTimestamp();
  try {
    const response = await originalFetch!(input, init);
    const latency = elapsedMilliseconds(startedAt);
    recordProviderHealth(metadata.provider, response.ok, latency);
    reportResponseTelemetry(
      response,
      {
        provider: metadata.provider,
        model: metadata.model!,
        latencyMs: latency,
        retryCount: 0,
        requestUrl: metadata.requestUrl,
        endpoint: metadata.endpoint,
        httpMethod: metadata.httpMethod,
      },
      config,
    );
    return response;
  } catch (error) {
    const latency = elapsedMilliseconds(startedAt);
    recordProviderHealth(metadata.provider, false, latency);
    reportFailureTelemetry(
      {
        provider: metadata.provider,
        model: metadata.model!,
        latencyMs: latency,
        retryCount: 0,
        requestUrl: metadata.requestUrl,
        endpoint: metadata.endpoint,
        httpMethod: metadata.httpMethod,
      },
      inferErrorCategory(undefined, error) ?? "Network",
      config,
    );
    throw error;
  }
}

async function observeFailoverAttempts(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  metadata: NonNullable<ReturnType<typeof inspectProviderRequest>>,
  config: ActiveConfig,
  source: NonNullable<ReturnType<typeof parseFailoverSource>>,
): Promise<Response> {
  const chain = orderFailoverChain(config.failover, metadata.provider);
  const environment = readProcessEnvironment();
  const startedAt = startTimestamp();
  const original = await attemptProviderCall(
    (requestInit) => originalFetch!(input, requestInit),
    init,
    config.failover.slowMs,
  );
  const originalAttempt: ObservedAttempt = {
    provider: metadata.provider,
    model: source.model,
    latencyMs: 0,
    requestUrl: metadata.requestUrl,
    endpoint: metadata.endpoint,
    httpMethod: metadata.httpMethod,
    retryCount: 0,
  };
  originalAttempt.latencyMs = original.latencyMs;

  if (original.kind === "response") {
    recordProviderHealth(metadata.provider, original.response.ok, original.latencyMs);
    reportResponseTelemetry(original.response, originalAttempt, config);
    if (original.response.ok || chain.length === 0 || !isFailoverResponse(original.response)) {
      return original.response;
    }
  } else if (original.kind === "error") {
    recordProviderHealth(metadata.provider, false, original.latencyMs);
    reportFailureTelemetry(
      originalAttempt,
      inferErrorCategory(undefined, original.error) ?? "Network",
      config,
    );
    if (original.userAborted || chain.length === 0) throw original.error;
  } else {
    recordProviderHealth(metadata.provider, false, original.latencyMs);
    reportFailureTelemetry(originalAttempt, "Timeout", config);
    if (chain.length === 0) {
      throw new AgentLensError(
        `AgentLens replaced a slow ${metadata.provider} request after ${Math.round(original.latencyMs)} ms, but no fallback provider was configured.`,
      );
    }
  }

  const originalReason =
    original.kind === "response"
      ? responseFailureReason(metadata.provider, original.response)
      : describeOriginalFailure(original, metadata.provider);

  let lastResponse: Response | undefined = original.kind === "response" ? original.response : undefined;
  const originalError: unknown = original.kind === "error" ? original.error : undefined;

  for (const step of chain) {
    const args = buildFailoverArgs(step, source, environment);
    if (!args) continue;
    const attempt = await attemptProviderCall(
      (requestInit) =>
        originalFetch!(args.url, {
          ...(requestInit ?? {}),
          method: "POST",
          headers: fallbackHeaders(init, args.authorization),
          body: args.body,
        }),
      undefined,
      config.failover.slowMs,
    );
    const fallbackAttempt: ObservedAttempt = {
      provider: step.target.providerLabel,
      model: args.model,
      latencyMs: attempt.latencyMs,
      requestUrl: args.url,
      endpoint: `https://${step.target.host}`,
      httpMethod: "POST",
      retryCount: 0,
    };

    if (attempt.kind === "response") {
      recordProviderHealth(step.target.providerLabel, attempt.response.ok, attempt.latencyMs);
      reportResponseTelemetry(attempt.response, fallbackAttempt, config);
      if (attempt.response.ok) {
        console.info(`[AgentLens] ${metadata.provider} ${originalReason}; served by ${step.target.providerLabel} (${args.model}).`);
        return attempt.response;
      }
      lastResponse = attempt.response;
      if (!isFailoverResponse(attempt.response)) {
        console.warn(`[AgentLens] Fallback ${step.target.providerLabel} returned HTTP ${attempt.response.status}; no further failover.`);
        return attempt.response;
      }
      continue;
    }

    if (attempt.kind === "error") {
      recordProviderHealth(step.target.providerLabel, false, attempt.latencyMs);
      reportFailureTelemetry(fallbackAttempt, inferErrorCategory(undefined, attempt.error) ?? "Network", config);
    } else {
      recordProviderHealth(step.target.providerLabel, false, attempt.latencyMs);
      reportFailureTelemetry(fallbackAttempt, "Timeout", config);
    }
  }

  console.warn(`[AgentLens] ${metadata.provider} ${originalReason}; failover did not succeed.`);
  if (originalError !== undefined) throw originalError;
  if (lastResponse) return lastResponse;
  throw new AgentLensError("AgentLens failover could not complete any provider request.");
}

function installFetchInstrumentation(): void {
  if (!activeConfig?.autoInstrumentFetch || instrumentedFetch || typeof globalThis.fetch !== "function") return;

  originalFetch = globalThis.fetch.bind(globalThis);
  instrumentedFetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const config = activeConfig;
    const metadata = config ? inspectProviderRequest(input, init) : undefined;
    if (!config || !metadata || !metadata.model || isAgentLensIngestionRequest(metadata.requestUrl, config)) {
      return originalFetch!(input, init);
    }

    const source = config.failover.chain.length > 0 ? parseFailoverSource(metadata, init?.body) : undefined;
    if (!source) {
      return observeSingleAttempt(input, init, metadata, config);
    }
    return observeFailoverAttempts(input, init, metadata, config, source);
  }) as typeof globalThis.fetch;

  try {
    globalThis.fetch = instrumentedFetch;
  } catch (cause) {
    originalFetch = undefined;
    instrumentedFetch = undefined;
    throw new AgentLensError("AgentLens could not install automatic fetch instrumentation in this runtime.", { cause });
  }
}

async function readResponseBody(response: Response): Promise<string> {
  const body = await response.text();
  const limit = 2_000;
  return body.length > limit ? `${body.slice(0, limit)}… [truncated]` : body;
}

async function deliver(payload: EventPayload, config: ActiveConfig): Promise<TelemetryDelivery> {
  const url = `${config.endpoint}/v1/events`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    let response: Response;
    try {
      response = await globalThis.fetch(url, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          "x-api-key": config.apiKey,
        },
        body: JSON.stringify(payload),
      });
    } catch (cause) {
      if (controller.signal.aborted) {
        throw new AgentLensError(`AgentLens telemetry request timed out after ${config.timeoutMs} ms while posting to ${url}.`, { cause });
      }
      throw new AgentLensError(`AgentLens could not reach ${url}. Verify the endpoint and network connection.`, { cause });
    }

    const requestId = response.headers.get("x-request-id") ?? undefined;
    if (!response.ok) {
      throw new AgentLensHttpError({
        url,
        status: response.status,
        statusText: response.statusText || "Unknown status",
        responseBody: await readResponseBody(response),
        requestId,
      });
    }

    return { status: response.status, requestId };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Send metadata for any AI provider or custom model endpoint.
 *
 * This function returns a promise and rejects with a descriptive AgentLensError
 * when delivery cannot be completed. Await it (or explicitly handle the
 * promise) when recording telemetry is part of your application's workflow.
 */
export async function track(event: TelemetryEvent): Promise<TelemetryDelivery> {
  assertServerRuntime(activeConfig?.allowBrowser ?? false);
  if (!activeConfig) {
    throw new AgentLensError("Call agentrelay.init() before agentrelay.track().");
  }
  return deliver(buildPayload(event), activeConfig);
}

const agentrelay = { init, track };

export default agentrelay;

// Zero-config start: `npm install agentrelay-sdk`, set AGENTLENS_API_KEY (and any
// provider keys you want available for failover), and the default client
// instruments provider calls without an explicit init() call. Set
// AGENTLENS_AUTO_INIT=false to require an explicit init() instead.
if (typeof window === "undefined" && !/^(0|false|no|off)$/i.test(readProcessEnvironment().AGENTLENS_AUTO_INIT ?? "")) {
  try {
    init();
  } catch {
    // AGENTLENS_API_KEY is not set yet or the runtime rejects
    // instrumentation; an explicit init() can still be called later.
  }
}
