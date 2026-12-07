import { describe, expect, test } from "vitest";
import { DELEGATE_ACK, DELEGATE_FAILED, NO_RESULT_YET } from "../src/protocol";
import { createHandler, type AgentEnv, type Logger } from "../src/index";
import type { ResultsBinding } from "../src/store";

const EVEN_TOKEN = "even-agent-token";
const RESULTS_TOKEN = "results-token";
const UPSTREAM_KEY = "upstream-key-should-not-leak";
const WEBHOOK_KEY = "webhook-key-should-not-leak";

class MemoryResults implements ResultsBinding {
  private readonly values = new Map<string, string>();

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.values.get(key) ?? null);
  }

  put(key: string, value: string): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }

  delete(key: string): Promise<void> {
    this.values.delete(key);
    return Promise.resolve();
  }
}

function testEnv(overrides?: Partial<AgentEnv>): AgentEnv {
  return {
    EVEN_AGENT_TOKEN: EVEN_TOKEN,
    RESULTS_TOKEN,
    UPSTREAM_BASE_URL: "https://api.x.ai/v1",
    UPSTREAM_API_KEY: UPSTREAM_KEY,
    UPSTREAM_MODEL: "grok-4.7",
    GROK_WEBHOOK_URL: "https://bot.example/hook",
    GROK_WEBHOOK_KEY: WEBHOOK_KEY,
    RESULTS: new MemoryResults(),
    ...overrides,
  };
}

function chatRequest(content: string, path = "/v1/chat/completions", token = EVEN_TOKEN, extra?: Record<string, unknown>): Request {
  return new Request(`https://glasses.example${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "user-agent": "EvenCore/1.0",
      "x-openclaw-agent-id": "main",
    },
    body: JSON.stringify({
      model: "openclaw",
      messages: [{ role: "user", content }],
      ...extra,
    }),
  });
}

interface CapturedCall {
  url: string;
  init: RequestInit | undefined;
}

function installFetch(handler: (url: string, init: RequestInit | undefined) => Promise<Response> | Response): {
  calls: CapturedCall[];
  fetch: typeof fetch;
} {
  const calls: CapturedCall[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return Promise.resolve(handler(url, init));
  };
  return { calls, fetch: fetchImpl };
}

function captureLogs(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const logger: Logger = (level, event, fields) => {
    lines.push(JSON.stringify({ level, event, ...fields }));
  };
  return { logger, lines };
}

describe("HTTP routes", () => {
  test("GET /health does not require a token", async () => {
    const handler = createHandler();
    const response = await handler(new Request("https://glasses.example/health"), testEnv());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, service: "even-g2-agent" });
  });

  test("rejects a missing or wrong Even AI token", async () => {
    const handler = createHandler();
    const missing = await handler(chatRequest("天気は？", "/v1/chat/completions", ""), testEnv());
    const wrong = await handler(chatRequest("天気は？", "/chat/completions", "nope"), testEnv());
    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
  });

  test("answers on both chat paths and ignores stream:true", async () => {
    const upstream = installFetch(() =>
      Response.json({ choices: [{ message: { content: "**晴れ**だよ 😊" } }] }),
    );
    const { logger, lines } = captureLogs();
    const handler = createHandler({ fetch: upstream.fetch, now: () => 1_700_000_000_000, logger });
    const response = await handler(
      chatRequest("今日の天気は？", "/chat/completions", EVEN_TOKEN, { stream: true }),
      testEnv(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    const body = (await response.json()) as {
      object: string;
      model: string;
      choices: { message: { content: string } }[];
    };
    expect(body.object).toBe("chat.completion");
    expect(body.model).toBe("openclaw");
    expect(body.choices[0]?.message.content).toBe("晴れだよ");
    expect(upstream.calls).toHaveLength(1);
    const init = upstream.calls[0]?.init;
    const sent = JSON.parse(String(init?.body)) as {
      model: string;
      stream: boolean;
      messages: { role: string; content: string }[];
    };
    expect(upstream.calls[0]?.url).toBe("https://api.x.ai/v1/chat/completions");
    expect(sent.model).toBe("grok-4.7");
    expect(sent.stream).toBe(false);
    expect(sent.messages[0]?.role).toBe("system");
    expect(sent.messages[0]?.content).toContain("200文字");
    expect(sent.messages[1]).toEqual({ role: "user", content: "今日の天気は？" });
    const authorization = new Headers(init?.headers).get("authorization");
    expect(authorization).toBe(`Bearer ${UPSTREAM_KEY}`);
    const logged = lines.join("\n");
    expect(logged).toContain("EvenCore/1.0");
    expect(logged).toContain("openclaw");
    expect(logged).not.toContain(EVEN_TOKEN);
    expect(logged).not.toContain(UPSTREAM_KEY);
  });

  test("forwards a delegation and does not call the LLM", async () => {
    const upstream = installFetch((url) => {
      if (url === "https://bot.example/hook") return new Response("ok", { status: 200 });
      return new Response("llm should not be called", { status: 500 });
    });
    const handler = createHandler({
      fetch: upstream.fetch,
      now: () => Date.parse("2026-10-20T03:43:00.000Z"),
    });
    const response = await handler(chatRequest("Botに頼んで、明日の予定を調べて"), testEnv());
    expect(response.status).toBe(200);
    const body = (await response.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe(DELEGATE_ACK);
    expect(upstream.calls).toHaveLength(1);
    expect(upstream.calls[0]?.url).toBe("https://bot.example/hook");
    const headers = new Headers(upstream.calls[0]?.init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${WEBHOOK_KEY}`);
    const payload = JSON.parse(String(upstream.calls[0]?.init?.body)) as {
      text: string;
      requestId: string;
      receivedAt: string;
    };
    expect(payload).toEqual({
      text: "Botに頼んで、明日の予定を調べて",
      requestId: expect.any(String),
      receivedAt: "2026-10-20T03:43:00.000Z",
    });
    expect(payload.requestId.startsWith("req_")).toBe(true);
  });

  test("tells the glasses when the webhook does not accept the task", async () => {
    const upstream = installFetch(() => new Response("no", { status: 500 }));
    const handler = createHandler({ fetch: upstream.fetch, now: () => 1_700_000_000_000 });
    const response = await handler(chatRequest("グロックにお願い、メールを見て"), testEnv());
    const body = (await response.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe(DELEGATE_FAILED);
  });

  test("stores a result and reads it back from a short question", async () => {
    const env = testEnv();
    const upstream = installFetch(() => new Response("llm should not be called", { status: 500 }));
    const handler = createHandler({ fetch: upstream.fetch, now: () => Date.parse("2026-10-20T04:00:00.000Z") });

    const denied = await handler(
      new Request("https://glasses.example/results", {
        method: "POST",
        headers: { authorization: `Bearer ${EVEN_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ requestId: "req_abc", text: "漏れてはいけない" }),
      }),
      env,
    );
    expect(denied.status).toBe(401);

    const stored = await handler(
      new Request("https://glasses.example/results", {
        method: "POST",
        headers: { authorization: `Bearer ${RESULTS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ requestId: "req_abc", text: "明日は10時に歯医者だよ" }),
      }),
      env,
    );
    expect(stored.status).toBe(200);
    await expect(stored.json()).resolves.toEqual({ ok: true, requestId: "req_abc" });

    const emptyEnv = testEnv();
    const empty = await handler(chatRequest("さっきのどうなった"), emptyEnv);
    const emptyBody = (await empty.json()) as { choices: { message: { content: string } }[] };
    expect(emptyBody.choices[0]?.message.content).toBe(NO_RESULT_YET);

    const found = await handler(chatRequest("結果は？"), env);
    const foundBody = (await found.json()) as { choices: { message: { content: string } }[] };
    expect(foundBody.choices[0]?.message.content).toBe("明日は10時に歯医者だよ");
    expect(upstream.calls).toHaveLength(0);
  });

  test("returns the newest result and a short count of the previous one", async () => {
    const env = testEnv();
    const handler = createHandler({ now: () => 1_700_000_000_000 });
    await handler(
      new Request("https://glasses.example/results", {
        method: "POST",
        headers: { authorization: `Bearer ${RESULTS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ requestId: "req_old", text: "古い結果" }),
      }),
      env,
    );
    await handler(
      new Request("https://glasses.example/results", {
        method: "POST",
        headers: { authorization: `Bearer ${RESULTS_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ requestId: "req_new", text: "新しい結果" }),
      }),
      env,
    );
    const response = await handler(chatRequest("さっきの結果"), env);
    const body = (await response.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe("新しい結果 ほか1件");
  });

  test("shares one upstream call when the same utterance arrives twice", async () => {
    let calls = 0;
    const upstream = installFetch(async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return Response.json({ choices: [{ message: { content: "同じ答え" } }] });
    });
    const handler = createHandler({ fetch: upstream.fetch, now: () => 1_700_000_000_000 });
    const [first, second] = await Promise.all([
      handler(chatRequest("天気は？"), testEnv()),
      handler(chatRequest("天気は？"), testEnv()),
    ]);
    expect(calls).toBe(1);
    const firstBody = (await first.json()) as { choices: { message: { content: string } }[] };
    const secondBody = (await second.json()) as { choices: { message: { content: string } }[] };
    expect(firstBody.choices[0]?.message.content).toBe("同じ答え");
    expect(secondBody.choices[0]?.message.content).toBe("同じ答え");
  });

  test("rejects a chat body that is not JSON or has no user message", async () => {
    const handler = createHandler();
    const invalid = await handler(
      new Request("https://glasses.example/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${EVEN_TOKEN}`, "content-type": "application/json" },
        body: "{",
      }),
      testEnv(),
    );
    const empty = await handler(
      new Request("https://glasses.example/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${EVEN_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "openclaw", messages: [] }),
      }),
      testEnv(),
    );
    expect(invalid.status).toBe(400);
    expect(empty.status).toBe(400);
  });

  test("default fetch is invoked unbound and does not follow redirects", async () => {
    const original = globalThis.fetch;
    let receiver: unknown;
    globalThis.fetch = function (this: unknown, _input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      receiver = this;
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      expect(init?.redirect).toBe("manual");
      return Promise.resolve(Response.json({ choices: [{ message: { content: "晴れ" } }] }));
    } as typeof fetch;
    try {
      const handler = createHandler({ now: () => 1_700_000_000_000 });
      const response = await handler(chatRequest("今日の天気は？"), testEnv());
      expect(response.status).toBe(200);
      const body = (await response.json()) as { choices: { message: { content: string } }[] };
      expect(body.choices[0]?.message.content).toBe("晴れ");
      expect(receiver === undefined || receiver === globalThis).toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("GET /v1/models lists the configured model for an Even probe", async () => {
    const upstream = installFetch(() => Response.json({}));
    const handler = createHandler({ fetch: upstream.fetch, now: () => 1_700_000_000_000 });
    const headers = { authorization: `Bearer ${EVEN_TOKEN}`, "user-agent": "EvenCore/1.0" };
    const missing = await handler(new Request("https://glasses.example/v1/models", { headers: { "user-agent": "EvenCore/1.0" } }), testEnv());
    const wrong = await handler(
      new Request("https://glasses.example/v1/models", { headers: { authorization: "Bearer nope" } }),
      testEnv(),
    );
    const list = await handler(new Request("https://glasses.example/v1/models", { headers }), testEnv());
    const one = await handler(new Request("https://glasses.example/v1/models/grok-4.7", { headers }), testEnv());
    const other = await handler(new Request("https://glasses.example/v1/models/openclaw", { headers }), testEnv());
    const posted = await handler(new Request("https://glasses.example/v1/models", { method: "POST", headers }), testEnv());
    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(list.status).toBe(200);
    await expect(list.json()).resolves.toEqual({
      object: "list",
      data: [{ id: "grok-4.7", object: "model", created: 1_700_000_000, owned_by: "even-g2-agent" }],
    });
    expect(one.status).toBe(200);
    await expect(one.json()).resolves.toEqual({
      id: "grok-4.7",
      object: "model",
      created: 1_700_000_000,
      owned_by: "even-g2-agent",
    });
    expect(other.status).toBe(404);
    expect(posted.status).toBe(405);
    expect(posted.headers.get("allow")).toBe("GET");
    expect(upstream.calls).toHaveLength(0);
  });

  test("GET /v1/chat/completions acknowledges the probe and does not run a chat", async () => {
    const upstream = installFetch(() => Response.json({ choices: [{ message: { content: "should not run" } }] }));
    const handler = createHandler({ fetch: upstream.fetch, now: () => 1_700_000_000_000 });
    const probe = await handler(
      new Request("https://glasses.example/v1/chat/completions", {
        method: "GET",
        headers: { authorization: `Bearer ${EVEN_TOKEN}`, "user-agent": "EvenCore/1.0" },
      }),
      testEnv(),
    );
    const unauthenticated = await handler(new Request("https://glasses.example/v1/chat/completions"), testEnv());
    const otherMethod = await handler(
      new Request("https://glasses.example/chat/completions", {
        method: "PUT",
        headers: { authorization: `Bearer ${EVEN_TOKEN}` },
      }),
      testEnv(),
    );
    const posted = await handler(chatRequest("今日の天気は？"), testEnv());
    expect(probe.status).toBe(200);
    await expect(probe.json()).resolves.toEqual({ ok: true, object: "chat.completion" });
    expect(unauthenticated.status).toBe(401);
    expect(otherMethod.status).toBe(405);
    expect(otherMethod.headers.get("allow")).toBe("GET, POST");
    expect(posted.status).toBe(200);
    expect(upstream.calls).toHaveLength(1);
  });

  test("unknown paths and the wrong method stay out of the chat handler", async () => {
    const handler = createHandler();
    const missing = await handler(new Request("https://glasses.example/v1"), testEnv());
    const wrongMethod = await handler(new Request("https://glasses.example/health", { method: "POST" }), testEnv());
    expect(missing.status).toBe(404);
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("GET");
  });
});
