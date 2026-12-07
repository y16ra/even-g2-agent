import {
  ANSWER_FAILED,
  ANSWER_UNCONFIGURED,
  DELEGATE_ACK,
  DELEGATE_FAILED,
  DELEGATE_UNCONFIGURED,
  DEFAULT_DELEGATE_BOT_WORDS,
  DEFAULT_DELEGATE_REQUEST_WORDS,
  DEFAULT_DELEGATE_TRIGGERS,
  DEFAULT_RESULT_TRIGGERS,
  assistantText,
  bearerToken,
  chatCompletionsUrl,
  clipSecretish,
  completionBody,
  decideUtterance,
  delegationRequestId,
  fitToLens,
  formatResults,
  isHttpUrl,
  lastUserText,
  normalizeUtterance,
  parseMaxChars,
  parseTriggerList,
  parseWordList,
  redactForLog,
  requestedModel,
  resolveRoute,
  systemPrompt,
  tokenMatches,
  upstreamMessages,
  wantsStream,
} from "./protocol";
import { loadLatest, saveResult, validRequestId, validResultText, type ResultsBinding } from "./store";

export interface AgentEnv {
  EVEN_AGENT_TOKEN: string;
  RESULTS_TOKEN: string;
  UPSTREAM_BASE_URL: string;
  UPSTREAM_API_KEY: string;
  UPSTREAM_MODEL: string;
  GROK_WEBHOOK_URL: string;
  GROK_WEBHOOK_KEY: string;
  DELEGATE_TRIGGERS?: string;
  DELEGATE_BOT_WORDS?: string;
  DELEGATE_REQUEST_WORDS?: string;
  RESULT_TRIGGERS?: string;
  MAX_REPLY_CHARS?: string;
  RESULTS: ResultsBinding;
}

export interface Logger {
  (level: "info" | "error", event: string, fields: Record<string, unknown>): void;
}

export interface HandlerDeps {
  fetch: typeof fetch;
  now: () => number;
  logger: Logger;
}

const UPSTREAM_TIMEOUT_MS = 20_000;
const WEBHOOK_TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 1_000_000;

function defaultLogger(level: "info" | "error", event: string, fields: Record<string, unknown>): void {
  const line = JSON.stringify({ event, ...fields });
  if (level === "error") console.error(line);
  else console.log(line);
}

function json(status: number, body: unknown, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...spreadHeaders(headers) },
  });
}

function spreadHeaders(headers?: HeadersInit): Record<string, string> {
  if (!headers) return {};
  return Object.fromEntries(new Headers(headers).entries());
}

function errorBody(message: string, type: string): Record<string, unknown> {
  return { error: { message, type } };
}

function chatResponse(content: string, model: string, nowMs: number): Response {
  const body = completionBody(content, model, `chatcmpl-${crypto.randomUUID()}`, Math.floor(nowMs / 1000));
  return json(200, body);
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function readLimitedBody(request: Request): Promise<string | "too_large"> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return "too_large";
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let output = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return "too_large";
    }
    output += decoder.decode(value, { stream: true });
  }
  output += decoder.decode();
  return output;
}

function headerNames(request: Request): string[] {
  return [...request.headers.keys()].sort();
}

export function agentEnvFromBindings(env: Env): AgentEnv {
  return {
    EVEN_AGENT_TOKEN: env.EVEN_AGENT_TOKEN,
    RESULTS_TOKEN: env.RESULTS_TOKEN,
    UPSTREAM_BASE_URL: env.UPSTREAM_BASE_URL,
    UPSTREAM_API_KEY: env.UPSTREAM_API_KEY,
    UPSTREAM_MODEL: env.UPSTREAM_MODEL,
    GROK_WEBHOOK_URL: env.GROK_WEBHOOK_URL,
    GROK_WEBHOOK_KEY: env.GROK_WEBHOOK_KEY,
    DELEGATE_TRIGGERS: env.DELEGATE_TRIGGERS,
    DELEGATE_BOT_WORDS: env.DELEGATE_BOT_WORDS,
    DELEGATE_REQUEST_WORDS: env.DELEGATE_REQUEST_WORDS,
    RESULT_TRIGGERS: env.RESULT_TRIGGERS,
    MAX_REPLY_CHARS: env.MAX_REPLY_CHARS,
    RESULTS: {
      get: (key) => env.RESULTS.get(key),
      put: (key, value) => env.RESULTS.put(key, value),
      delete: (key) => env.RESULTS.delete(key),
    },
  };
}

export function createHandler(overrides?: Partial<HandlerDeps>): (request: Request, env: AgentEnv) => Promise<Response> {
  const deps: HandlerDeps = {
    // Bind the global fetch: calling it as deps.fetch() would pass `deps` as `this`, which Workers rejects.
    fetch: overrides?.fetch ?? ((input, init) => fetch(input, init)),
    now: overrides?.now ?? Date.now,
    logger: overrides?.logger ?? defaultLogger,
  };
  // EvenCore often posts the same utterance twice, a few milliseconds apart.
  // Sharing the in-flight response keeps one isolate from calling the model or webhook twice.
  const inflight = new Map<string, Promise<Response>>();

  async function share(key: string, produce: () => Promise<Response>): Promise<Response> {
    const existing = inflight.get(key);
    if (existing) {
      deps.logger("info", "deduped", { preview: key.slice(0, 80) });
      return (await existing).clone();
    }
    const gate = deferred<Response>();
    inflight.set(key, gate.promise);
    void produce().then(gate.resolve, (error: unknown) => {
      deps.logger("error", "unhandled", {
        message: error instanceof Error ? error.message : "unknown",
      });
      gate.resolve(json(500, errorBody("internal error", "server_error")));
    });
    try {
      return (await gate.promise).clone();
    } finally {
      if (inflight.get(key) === gate.promise) inflight.delete(key);
    }
  }

  return async function handle(request: Request, env: AgentEnv): Promise<Response> {
    const url = new URL(request.url);
    const match = resolveRoute(request.method, url.pathname);
    switch (match.route) {
      case "health":
        return json(200, { ok: true, service: "even-g2-agent" });
      case "chat":
        return handleChat(request, env, deps, share);
      case "chat_probe":
        return handleChatProbe(request, env, deps);
      case "models":
        return handleModels(request, env, deps);
      case "model":
        return handleModel(request, env, deps, match.id);
      case "results":
        return handleResults(request, env, deps);
      case "method_not_allowed":
        return json(405, errorBody("method not allowed", "invalid_request_error"), { allow: match.allow });
      case "not_found":
        return json(404, errorBody("not found", "not_found"));
      default: {
        const unreachable: never = match;
        return unreachable;
      }
    }
  };
}

async function requireEvenAgent(
  request: Request,
  env: AgentEnv,
  deps: HandlerDeps,
): Promise<Response | undefined> {
  const path = new URL(request.url).pathname;
  if (!env.EVEN_AGENT_TOKEN) {
    deps.logger("error", "auth_unconfigured", { path });
    return json(500, errorBody("server auth is not configured", "server_error"));
  }
  const provided = bearerToken(request.headers.get("authorization"));
  const authorized = provided !== "" && (await tokenMatches(provided, env.EVEN_AGENT_TOKEN));
  if (!authorized) {
    deps.logger("info", "auth_rejected", { path, reason: provided === "" ? "missing" : "mismatch" });
    return json(401, errorBody("Unauthorized", "authentication_error"));
  }
  return undefined;
}

function advertisedModelId(env: AgentEnv): string {
  const configured = env.UPSTREAM_MODEL.trim();
  return configured || "openclaw";
}

function modelObject(id: string, nowMs: number): { id: string; object: "model"; created: number; owned_by: "even-g2-agent" } {
  return { id, object: "model", created: Math.floor(nowMs / 1000), owned_by: "even-g2-agent" };
}

async function handleModels(request: Request, env: AgentEnv, deps: HandlerDeps): Promise<Response> {
  const denied = await requireEvenAgent(request, env, deps);
  if (denied) return denied;
  const model = modelObject(advertisedModelId(env), deps.now());
  return json(200, { object: "list", data: [model] });
}

async function handleModel(request: Request, env: AgentEnv, deps: HandlerDeps, id: string): Promise<Response> {
  const denied = await requireEvenAgent(request, env, deps);
  if (denied) return denied;
  const advertised = advertisedModelId(env);
  if (id !== advertised) return json(404, errorBody("not found", "not_found"));
  return json(200, modelObject(advertised, deps.now()));
}

async function handleChatProbe(request: Request, env: AgentEnv, deps: HandlerDeps): Promise<Response> {
  const denied = await requireEvenAgent(request, env, deps);
  if (denied) return denied;
  return json(200, { ok: true, object: "chat.completion" });
}

async function handleChat(
  request: Request,
  env: AgentEnv,
  deps: HandlerDeps,
  share: (key: string, produce: () => Promise<Response>) => Promise<Response>,
): Promise<Response> {
  const denied = await requireEvenAgent(request, env, deps);
  if (denied) return denied;

  const raw = await readLimitedBody(request);
  if (raw === "too_large") return json(413, errorBody("body too large", "invalid_request_error"));

  let body: unknown;
  try {
    body = raw === "" ? {} : JSON.parse(raw);
  } catch {
    deps.logger("info", "chat_request", {
      headerNames: headerNames(request),
      userAgent: request.headers.get("user-agent"),
      openclawAgentId: request.headers.get("x-openclaw-agent-id"),
      parseError: true,
      bodyPreview: clipSecretish(raw),
    });
    return json(400, errorBody("invalid JSON", "invalid_request_error"));
  }

  deps.logger("info", "chat_request", {
    headerNames: headerNames(request),
    userAgent: request.headers.get("user-agent"),
    contentType: request.headers.get("content-type"),
    openclawAgentId: request.headers.get("x-openclaw-agent-id"),
    stream: wantsStream(body),
    body: redactForLog(body),
  });

  const text = lastUserText(body);
  if (!text) return json(400, errorBody("no user message", "invalid_request_error"));

  const model = requestedModel(body);
  return share(normalizeUtterance(text), () => produceChat(body, text, model, env, deps));
}

async function produceChat(
  body: unknown,
  text: string,
  model: string,
  env: AgentEnv,
  deps: HandlerDeps,
): Promise<Response> {
  const maxChars = parseMaxChars(env.MAX_REPLY_CHARS);
  const decision = decideUtterance(
    text,
    parseTriggerList(env.DELEGATE_TRIGGERS, DEFAULT_DELEGATE_TRIGGERS),
    parseTriggerList(env.RESULT_TRIGGERS, DEFAULT_RESULT_TRIGGERS),
    parseWordList(env.DELEGATE_BOT_WORDS, DEFAULT_DELEGATE_BOT_WORDS),
    parseWordList(env.DELEGATE_REQUEST_WORDS, DEFAULT_DELEGATE_REQUEST_WORDS),
  );
  switch (decision.type) {
    case "delegate":
      return delegate(text, model, env, deps);
    case "result":
      return readResults(model, env, deps, maxChars);
    case "answer":
      return answer(body, model, env, deps, maxChars);
    default: {
      const unreachable: never = decision;
      return unreachable;
    }
  }
}

async function delegate(text: string, model: string, env: AgentEnv, deps: HandlerDeps): Promise<Response> {
  const nowMs = deps.now();
  if (!isHttpUrl(env.GROK_WEBHOOK_URL) || !env.GROK_WEBHOOK_KEY) {
    deps.logger("error", "webhook_unconfigured", {});
    return chatResponse(DELEGATE_UNCONFIGURED, model, nowMs);
  }
  const requestId = await delegationRequestId(text, nowMs);
  const receivedAt = new Date(nowMs).toISOString();
  const payload = { text: text.slice(0, 4000), requestId, receivedAt };
  try {
    const response = await deps.fetch(env.GROK_WEBHOOK_URL, {
      method: "POST",
      redirect: "manual", // Workers rejects "error"; a 3xx is !ok and handled as a failure.
      headers: {
        authorization: `Bearer ${env.GROK_WEBHOOK_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
    if (!response.ok) {
      deps.logger("error", "webhook_rejected", { status: response.status, requestId });
      return chatResponse(DELEGATE_FAILED, model, nowMs);
    }
    deps.logger("info", "webhook_accepted", { requestId });
    return chatResponse(DELEGATE_ACK, model, nowMs);
  } catch (error) {
    deps.logger("error", "webhook_failed", {
      requestId,
      message: error instanceof Error ? error.message : "unknown",
    });
    return chatResponse(DELEGATE_FAILED, model, nowMs);
  }
}

async function readResults(model: string, env: AgentEnv, deps: HandlerDeps, maxChars: number): Promise<Response> {
  try {
    const records = await loadLatest(env.RESULTS, 2);
    const content = formatResults(
      records.map((record) => record.text),
      maxChars,
    );
    return chatResponse(content, model, deps.now());
  } catch (error) {
    deps.logger("error", "results_read_failed", {
      message: error instanceof Error ? error.message : "unknown",
    });
    return chatResponse("結果を読めなかった。少し待ってね", model, deps.now());
  }
}

async function answer(
  body: unknown,
  model: string,
  env: AgentEnv,
  deps: HandlerDeps,
  maxChars: number,
): Promise<Response> {
  const nowMs = deps.now();
  if (!isHttpUrl(env.UPSTREAM_BASE_URL) || !env.UPSTREAM_API_KEY || !env.UPSTREAM_MODEL.trim()) {
    deps.logger("error", "upstream_unconfigured", {});
    return chatResponse(ANSWER_UNCONFIGURED, model, nowMs);
  }
  const url = chatCompletionsUrl(env.UPSTREAM_BASE_URL);
  try {
    const response = await deps.fetch(url, {
      method: "POST",
      redirect: "manual", // Workers rejects "error"; a 3xx is !ok and handled as a failure.
      headers: {
        authorization: `Bearer ${env.UPSTREAM_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: env.UPSTREAM_MODEL,
        stream: false,
        messages: upstreamMessages(body, systemPrompt(maxChars)),
      }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const raw = await response.text();
    if (!response.ok) {
      deps.logger("error", "upstream_error", { status: response.status, detail: clipSecretish(raw).slice(0, 300) });
      return chatResponse(ANSWER_FAILED, model, nowMs);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      deps.logger("error", "upstream_not_json", {});
      return chatResponse(ANSWER_FAILED, model, nowMs);
    }
    const text = assistantText(parsed);
    if (!text) {
      deps.logger("error", "upstream_empty", {});
      return chatResponse(ANSWER_FAILED, model, nowMs);
    }
    return chatResponse(fitToLens(text, maxChars), model, nowMs);
  } catch (error) {
    deps.logger("error", "upstream_failed", {
      message: error instanceof Error ? error.message : "unknown",
    });
    return chatResponse(ANSWER_FAILED, model, nowMs);
  }
}

async function handleResults(request: Request, env: AgentEnv, deps: HandlerDeps): Promise<Response> {
  if (!env.RESULTS_TOKEN) {
    deps.logger("error", "results_auth_unconfigured", {});
    return json(500, errorBody("server auth is not configured", "server_error"));
  }
  const provided = bearerToken(request.headers.get("authorization"));
  const authorized = provided !== "" && (await tokenMatches(provided, env.RESULTS_TOKEN));
  if (!authorized) {
    deps.logger("info", "auth_rejected", { path: "/results", reason: provided === "" ? "missing" : "mismatch" });
    return json(401, errorBody("Unauthorized", "authentication_error"));
  }

  const raw = await readLimitedBody(request);
  if (raw === "too_large") return json(413, errorBody("body too large", "invalid_request_error"));
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, errorBody("invalid JSON", "invalid_request_error"));
  }
  if (typeof body !== "object" || body === null) {
    return json(400, errorBody("invalid JSON", "invalid_request_error"));
  }
  const record = body as { requestId?: unknown; text?: unknown };
  if (!validRequestId(record.requestId)) {
    return json(400, errorBody("requestId is required", "invalid_request_error"));
  }
  if (!validResultText(record.text)) {
    return json(400, errorBody("text is required", "invalid_request_error"));
  }
  const storedAt = new Date(deps.now()).toISOString();
  try {
    await saveResult(env.RESULTS, { requestId: record.requestId, text: record.text.trim(), storedAt });
  } catch (error) {
    deps.logger("error", "results_write_failed", {
      message: error instanceof Error ? error.message : "unknown",
    });
    return json(500, errorBody("could not store result", "server_error"));
  }
  deps.logger("info", "result_stored", { requestId: record.requestId, textLength: record.text.trim().length });
  return json(200, { ok: true, requestId: record.requestId });
}

const handle = createHandler();

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, agentEnvFromBindings(env));
  },
};
