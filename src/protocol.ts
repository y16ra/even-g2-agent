export const DEFAULT_DELEGATE_TRIGGERS = [
  "ボットに",
  "Botに",
  "ボット依頼",
  "グロックボット",
  "Grok Bot",
  "GrokBot",
  "Grokに頼",
  "グロックに頼",
  "Grokにお願い",
  "グロックにお願い",
] as const;

export const DEFAULT_DELEGATE_BOT_WORDS = ["ボット", "ぼっと", "bot", "グロック", "ぐろっく", "grok"] as const;

export const DEFAULT_DELEGATE_REQUEST_WORDS = [
  "頼",
  "たの",
  "依頼",
  "お願い",
  "おねがい",
  "やって",
  "して",
  "調べて",
  "登録",
] as const;

export const DEFAULT_RESULT_TRIGGERS = [
  "結果は",
  "さっきのどうなった",
  "さっきの結果",
  "依頼の結果",
  "進捗は",
  "結果を教えて",
  "結果教えて",
] as const;

export const DEFAULT_MAX_CHARS = 200;

export const DELEGATE_ACK = "Grok Botに頼んだよ。あとで『結果は？』と聞いてね";
export const NO_RESULT_YET = "まだ結果は来てないよ";
export const DELEGATE_FAILED = "Grok Botに渡せなかった。あとでもう一度頼んでね";
export const DELEGATE_UNCONFIGURED = "Grok Botの宛先が未設定だよ";
export const ANSWER_FAILED = "うまく答えられなかった。もう一度言ってね";
export const ANSWER_UNCONFIGURED = "回答用のモデル設定が足りないよ";

const SENSITIVE_KEY = /^(authorization|api[-_]?key|token|secret|password|access[-_]?token)$/i;
const NEGATION_AFTER = /^(ない|ません|しない)/;

export interface ChatMessage {
  role: string;
  content: unknown;
}

export type RouteMatch =
  | { route: "health" }
  | { route: "chat" }
  | { route: "chat_probe" }
  | { route: "models" }
  | { route: "model"; id: string }
  | { route: "results" }
  | { route: "method_not_allowed"; allow: "GET" | "POST" | "GET, POST" }
  | { route: "not_found" };

export type UtteranceDecision =
  | { type: "delegate" }
  | { type: "result" }
  | { type: "answer" };

export function resolveRoute(method: string, pathname: string): RouteMatch {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/health") {
    return method === "GET" ? { route: "health" } : { route: "method_not_allowed", allow: "GET" };
  }
  if (path === "/v1/chat/completions" || path === "/chat/completions") {
    if (method === "POST") return { route: "chat" };
    if (method === "GET") return { route: "chat_probe" };
    return { route: "method_not_allowed", allow: "GET, POST" };
  }
  if (path === "/v1/models") {
    return method === "GET" ? { route: "models" } : { route: "method_not_allowed", allow: "GET" };
  }
  const modelMatch = /^\/v1\/models\/([^/]+)$/.exec(path);
  if (modelMatch?.[1]) {
    if (method !== "GET") return { route: "method_not_allowed", allow: "GET" };
    try {
      return { route: "model", id: decodeURIComponent(modelMatch[1]) };
    } catch {
      return { route: "not_found" };
    }
  }
  if (path === "/results") {
    return method === "POST" ? { route: "results" } : { route: "method_not_allowed", allow: "POST" };
  }
  return { route: "not_found" };
}

export function parseTriggerList(raw: string | undefined, defaults: readonly string[]): string[] {
  return parseSeparatedList(raw, defaults, 2);
}

export function parseWordList(raw: string | undefined, defaults: readonly string[]): string[] {
  return parseSeparatedList(raw, defaults, 1);
}

function parseSeparatedList(raw: string | undefined, defaults: readonly string[], minLength: number): string[] {
  if (raw === undefined || raw.trim() === "") return [...defaults];
  const items = raw
    .split(/[|\n]/)
    .map((item) => item.trim())
    .filter((item) => item.length >= minLength);
  return items.length > 0 ? items : [...defaults];
}

export function parseMaxChars(raw: string | undefined): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_CHARS;
  return Math.min(400, Math.max(40, Math.floor(parsed)));
}

export function normalizeUtterance(text: string): string {
  return text.normalize("NFKC").replace(/[\s\u3000]+/g, "").toLowerCase();
}

function stripEdgePunctuation(text: string): string {
  return text.replace(/^[？?！!。.…、,]+|[？?！!。.…、,]+$/g, "");
}

export function containsTrigger(text: string, triggers: string[]): boolean {
  const normalized = normalizeUtterance(text);
  return triggers.some((trigger) => {
    const needle = normalizeUtterance(trigger);
    if (needle.length < 2) return false;
    let from = 0;
    while (from < normalized.length) {
      const at = normalized.indexOf(needle, from);
      if (at < 0) return false;
      const after = normalized.slice(at + needle.length);
      if (!NEGATION_AFTER.test(after)) return true;
      from = at + needle.length;
    }
    return false;
  });
}

export function isResultQuery(text: string, triggers: string[]): boolean {
  const normalized = stripEdgePunctuation(normalizeUtterance(text));
  return triggers.some((trigger) => {
    const needle = stripEdgePunctuation(normalizeUtterance(trigger));
    if (needle.length < 2) return false;
    return normalized === needle || normalized.startsWith(needle);
  });
}

export function matchesBotAndRequest(
  text: string,
  botWords: readonly string[],
  requestWords: readonly string[],
): boolean {
  const normalized = normalizeUtterance(text);
  const hasWord = (words: readonly string[]): boolean =>
    words.some((word) => {
      const needle = normalizeUtterance(word);
      return needle.length > 0 && normalized.includes(needle);
    });
  return hasWord(botWords) && hasWord(requestWords);
}

export function decideUtterance(
  text: string,
  delegateTriggers: string[],
  resultTriggers: string[],
  botWords: readonly string[] = DEFAULT_DELEGATE_BOT_WORDS,
  requestWords: readonly string[] = DEFAULT_DELEGATE_REQUEST_WORDS,
): UtteranceDecision {
  if (isResultQuery(text, resultTriggers)) return { type: "result" };
  if (containsTrigger(text, delegateTriggers) || matchesBotAndRequest(text, botWords, requestWords)) {
    return { type: "delegate" };
  }
  return { type: "answer" };
}

export function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (typeof part === "object" && part !== null && "text" in part) {
        const text = (part as { text?: unknown }).text;
        return typeof text === "string" ? text : "";
      }
      return "";
    })
    .join(" ");
}

export function lastUserText(body: unknown): string {
  if (typeof body !== "object" || body === null) return "";
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (typeof message !== "object" || message === null) continue;
    const record = message as { role?: unknown; content?: unknown };
    if (record.role !== "user") continue;
    return contentToText(record.content).trim();
  }
  return "";
}

export function wantsStream(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const stream = (body as { stream?: unknown }).stream;
  return stream === true || stream === "true";
}

export function requestedModel(body: unknown): string {
  if (typeof body !== "object" || body === null) return "openclaw";
  const model = (body as { model?: unknown }).model;
  return typeof model === "string" && model.trim() !== "" ? model : "openclaw";
}

export function upstreamMessages(body: unknown, system: string): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: "system", content: system }];
  if (typeof body !== "object" || body === null) return messages;
  const raw = (body as { messages?: unknown }).messages;
  if (!Array.isArray(raw)) return messages;
  for (const message of raw) {
    if (typeof message !== "object" || message === null) continue;
    const record = message as { role?: unknown; content?: unknown };
    if (record.role !== "user" && record.role !== "assistant") continue;
    const text = contentToText(record.content).trim();
    if (!text) continue;
    messages.push({ role: record.role, content: text });
  }
  return messages;
}

export function systemPrompt(maxChars: number): string {
  return [
    "あなたはEven Realities G2スマートグラスの音声アシスタントです。",
    "画面は576x288の白黒で、長い文は途中で切れます。",
    `返答は普通の日本語で、全体を${maxChars}文字以内にしてください。`,
    "マークダウン、箇条書き、絵文字、顔文字は使わないでください。",
    "前置きと締めの挨拶は書かず、最初の文で結論を言ってください。",
  ].join("");
}

export function chatCompletionsUrl(base: string): string {
  const trimmed = base.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  return `${trimmed}/chat/completions`;
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const EMOJI = /\p{Extended_Pictographic}|\uFE0F|\u200D/gu;

export function fitToLens(text: string, maxChars: number): string {
  let cleaned = text.replace(/```[\s\S]*?```/g, " ");
  cleaned = cleaned.replace(/`([^`]*)`/g, "$1");
  cleaned = cleaned.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  cleaned = cleaned.replace(/[*_~#>]+/g, "");
  cleaned = cleaned.replace(/^\s*[-•*+]\s+/gm, "");
  cleaned = cleaned.replace(EMOJI, "");
  cleaned = cleaned.replace(/[ \t]+\n/g, "\n");
  cleaned = cleaned.replace(/\n{3,}/g, "\n\n");
  cleaned = cleaned.replace(/[ \t]{2,}/g, " ");
  cleaned = cleaned.trim();
  return shorten(cleaned, maxChars);
}

function shorten(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const cut = chars.slice(0, maxChars).join("");
  const marks = ["。", "？", "?", "！", "!", "\n"];
  let boundary = -1;
  for (const mark of marks) {
    const at = cut.lastIndexOf(mark);
    if (at > boundary) boundary = at;
  }
  if (boundary >= maxChars * 0.5) return cut.slice(0, boundary + 1).trim();
  const space = Math.max(cut.lastIndexOf(" "), cut.lastIndexOf("、"));
  if (space > maxChars * 0.5) return `${cut.slice(0, space).trim()}...`;
  return `${cut.trim()}...`;
}

export function formatResults(texts: string[], maxChars: number): string {
  if (texts.length === 0) return NO_RESULT_YET;
  const newest = fitToLens(texts[0] ?? "", maxChars);
  if (texts.length === 1) return newest;
  const note = `ほか${texts.length - 1}件`;
  if (Array.from(newest).length + Array.from(note).length + 1 <= maxChars) {
    return `${newest} ${note}`;
  }
  return newest;
}

export function completionBody(content: string, model: string, id: string, created: number): Record<string, unknown> {
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

export function assistantText(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (typeof first !== "object" || first === null) return null;
  const message = (first as { message?: unknown }).message;
  if (typeof message !== "object" || message === null) return null;
  const text = contentToText((message as { content?: unknown }).content).trim();
  return text === "" ? null : text;
}

export function redactForLog(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[max-depth]";
  if (typeof value === "string") return clipSecretish(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 40).map((item) => redactForLog(item, depth + 1));
  if (typeof value === "object" && value !== null) {
    const output: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      output[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : redactForLog(inner, depth + 1);
    }
    return output;
  }
  return String(value);
}

export function clipSecretish(value: string): string {
  const clipped = value.length > 500 ? `${value.slice(0, 500)}…[+${value.length - 500}]` : value;
  return clipped.replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
}

export async function delegationRequestId(text: string, nowMs: number): Promise<string> {
  const bucket = Math.floor(nowMs / 10_000);
  const payload = new TextEncoder().encode(`${normalizeUtterance(text)}|${bucket}`);
  const digest = await crypto.subtle.digest("SHA-256", payload);
  const hex = [...new Uint8Array(digest)]
    .slice(0, 12)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `req_${hex}`;
}

export async function tokenMatches(provided: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return fixedWidthEqual(providedHash, expectedHash);
}

function fixedWidthEqual(providedHash: ArrayBuffer, expectedHash: ArrayBuffer): boolean {
  // Workers exposes SubtleCrypto.timingSafeEqual. Node's webcrypto (used by the unit tests) does not.
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (left: ArrayBuffer, right: ArrayBuffer) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(providedHash, expectedHash);
  }
  const left = new Uint8Array(providedHash);
  const right = new Uint8Array(expectedHash);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

export function bearerToken(header: string | null): string {
  if (!header) return "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1] ?? "";
}
