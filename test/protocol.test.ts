import { describe, expect, test } from "vitest";
import {
  DEFAULT_DELEGATE_BOT_WORDS,
  DEFAULT_DELEGATE_REQUEST_WORDS,
  DEFAULT_DELEGATE_TRIGGERS,
  DEFAULT_RESULT_TRIGGERS,
  chatCompletionsUrl,
  containsTrigger,
  decideUtterance,
  delegationRequestId,
  fitToLens,
  formatResults,
  isResultQuery,
  lastUserText,
  parseTriggerList,
  redactForLog,
  tokenMatches,
} from "../src/protocol";

describe("routing helpers", () => {
  test("takes the last user message, including content parts", () => {
    const text = lastUserText({
      model: "openclaw",
      messages: [
        { role: "user", content: "古い発話" },
        { role: "assistant", content: "さっきの答え" },
        {
          role: "user",
          content: [
            { type: "text", text: "今日の" },
            { type: "text", text: "天気は？" },
          ],
        },
      ],
    });
    expect(text).toBe("今日の 天気は？");
  });

  test("delegate trigger matches inside a sentence and ignores negation", () => {
    expect(containsTrigger("明日の予定をグロックに頼んで調べて", [...DEFAULT_DELEGATE_TRIGGERS])).toBe(true);
    expect(containsTrigger("Ｂｏｔに頼んで", [...DEFAULT_DELEGATE_TRIGGERS])).toBe(true);
    expect(containsTrigger("Botにない", [...DEFAULT_DELEGATE_TRIGGERS])).toBe(false);
    expect(containsTrigger("天気を教えて", [...DEFAULT_DELEGATE_TRIGGERS])).toBe(false);
  });

  test("delegates loose speech that has a bot word and a request word in either order", () => {
    const triggers = [...DEFAULT_DELEGATE_TRIGGERS];
    const results = [...DEFAULT_RESULT_TRIGGERS];
    const bots = [...DEFAULT_DELEGATE_BOT_WORDS];
    const requests = [...DEFAULT_DELEGATE_REQUEST_WORDS];
    for (const text of ["ボットに接続テスト依頼して", "接続テストをグロックボットにお願い", "ぐろっくで明日の予定調べて"]) {
      expect(decideUtterance(text, triggers, results, bots, requests).type).toBe("delegate");
    }
    expect(decideUtterance("今日の天気は？", triggers, results, bots, requests).type).toBe("answer");
    expect(decideUtterance("ボットって何？", triggers, results, bots, requests).type).toBe("answer");
  });

  test("a leading result phrase wins over delegation words", () => {
    const decision = decideUtterance(
      "結果は？ボットに依頼して",
      [...DEFAULT_DELEGATE_TRIGGERS],
      [...DEFAULT_RESULT_TRIGGERS],
      [...DEFAULT_DELEGATE_BOT_WORDS],
      [...DEFAULT_DELEGATE_REQUEST_WORDS],
    );
    expect(decision.type).toBe("result");
  });

  test("result query matches a leading phrase, not a longer question", () => {
    expect(isResultQuery("結果は？", [...DEFAULT_RESULT_TRIGGERS])).toBe(true);
    expect(isResultQuery("  さっきのどうなった ", [...DEFAULT_RESULT_TRIGGERS])).toBe(true);
    expect(isResultQuery("今日の天気の結果は？", [...DEFAULT_RESULT_TRIGGERS])).toBe(false);
  });

  test("delegation wins when both kinds of phrase appear", () => {
    const decision = decideUtterance(
      "Botに頼んで結果をまとめて",
      [...DEFAULT_DELEGATE_TRIGGERS],
      [...DEFAULT_RESULT_TRIGGERS],
    );
    expect(decision.type).toBe("delegate");
  });

  test("custom trigger list replaces the defaults", () => {
    const triggers = parseTriggerList("カスタムで頼む|別の言葉", DEFAULT_DELEGATE_TRIGGERS);
    expect(containsTrigger("これはカスタムで頼む", triggers)).toBe(true);
    expect(containsTrigger("Botに頼んで", triggers)).toBe(false);
  });

  test("fits a glasses reply by dropping markdown and emoji", () => {
    const fitted = fitToLens("**結論** 晴れだよ ☀️ `code` [詳細](https://example.com)", 200);
    expect(fitted).toBe("結論 晴れだよ code 詳細");
    expect(fitted).not.toContain("*");
    expect(fitted).not.toContain("http");
  });

  test("truncates on a Japanese sentence boundary", () => {
    const fitted = fitToLens("これは最初の結論です。続きは長くて切れます。さらに続きます。", 20);
    expect(fitted).toBe("これは最初の結論です。");
  });

  test("mentions older results only when they still fit", () => {
    expect(formatResults([], 200)).toBe("まだ結果は来てないよ");
    expect(formatResults(["歯医者は10時"], 200)).toBe("歯医者は10時");
    expect(formatResults(["歯医者は10時", "もう一件"], 200)).toBe("歯医者は10時 ほか1件");
  });

  test("redacts secret-looking fields and bearer tokens", () => {
    const redacted = redactForLog({
      model: "openclaw",
      api_key: "sk-secret",
      messages: [{ role: "user", content: "token is Bearer super-secret-value" }],
    });
    expect(JSON.stringify(redacted)).not.toContain("sk-secret");
    expect(JSON.stringify(redacted)).not.toContain("super-secret-value");
    expect(JSON.stringify(redacted)).toContain("openclaw");
  });

  test("joins an OpenAI-compatible base URL once", () => {
    expect(chatCompletionsUrl("https://api.x.ai/v1")).toBe("https://api.x.ai/v1/chat/completions");
    expect(chatCompletionsUrl("https://api.openai.com/v1/chat/completions/")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
  });

  test("reuses a delegation id within the same 10 second bucket", async () => {
    const first = await delegationRequestId("Botに頼んで調べて", 1_700_000_000_000);
    const second = await delegationRequestId("Botに頼んで調べて", 1_700_000_005_000);
    const later = await delegationRequestId("Botに頼んで調べて", 1_700_000_010_000);
    expect(first).toBe(second);
    expect(later).not.toBe(first);
    expect(first.startsWith("req_")).toBe(true);
  });

  test("compares tokens without trusting length", async () => {
    expect(await tokenMatches("same-token", "same-token")).toBe(true);
    expect(await tokenMatches("short", "same-token")).toBe(false);
  });
});
