import { describe, expect, it, vi } from "vitest";
import {
  BenchModelApiError,
  BenchModelConfigError,
  DEFAULT_BENCH_BASE_URL,
  OpenAiCompatibleModelClient,
  parseChatCompletionTurn,
  redactSecrets,
  resolveBenchModelConfig,
} from "./model-client.js";

const SECRET = "secret-test-key-1234567890";

function completionBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "fake-model",
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "phone_act", arguments: JSON.stringify({ action: "tap", ref: "e1" }) },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    ...overrides,
  };
}

describe("bench model config from env", () => {
  it("names CLOPSIE_BENCH_API_KEY when the key is missing and makes no network call", () => {
    const fetchFn = vi.fn(async () => new Response("unreachable"));
    expect(() => resolveBenchModelConfig({})).toThrow(BenchModelConfigError);
    expect(() => resolveBenchModelConfig({})).toThrow(/CLOPSIE_BENCH_API_KEY/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("names CLOPSIE_BENCH_MODEL when the model is missing", () => {
    expect(() => resolveBenchModelConfig({ CLOPSIE_BENCH_API_KEY: SECRET })).toThrow(/CLOPSIE_BENCH_MODEL/);
  });

  it("defaults the base URL and strips a trailing slash", () => {
    expect(resolveBenchModelConfig({ CLOPSIE_BENCH_API_KEY: SECRET, CLOPSIE_BENCH_MODEL: "m1" })).toEqual({
      apiKey: SECRET,
      baseUrl: DEFAULT_BENCH_BASE_URL,
      model: "m1",
    });
    expect(
      resolveBenchModelConfig({
        CLOPSIE_BENCH_API_KEY: SECRET,
        CLOPSIE_BENCH_MODEL: "m1",
        CLOPSIE_BENCH_BASE_URL: "https://example.test/v1/",
      }).baseUrl,
    ).toBe("https://example.test/v1");
  });
});

describe("OpenAI-compatible model client", () => {
  it("posts chat completions with the bearer key and parses usage and tool calls from the API response", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify(completionBody()), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const client = new OpenAiCompatibleModelClient(
      { apiKey: SECRET, baseUrl: "https://example.test/v1", model: "m1" },
      { fetchFn },
    );
    const turn = await client.complete({
      messages: [{ role: "user", content: "open settings" }],
      tools: [{ type: "function", function: { name: "phone_act", parameters: { type: "object" } } }],
    });

    expect(turn.usage).toEqual({ promptTokens: 100, completionTokens: 20, totalTokens: 120 });
    expect(turn.toolCalls).toEqual([
      { id: "call_1", name: "phone_act", arguments: { action: "tap", ref: "e1" } },
    ]);
    expect(turn.finishReason).toBe("tool_calls");

    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://example.test/v1/chat/completions");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${SECRET}`);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe("m1");
    expect(body.messages).toEqual([{ role: "user", content: "open settings" }]);
  });

  it("rejects a completion without API usage instead of estimating tokens", () => {
    const body = completionBody();
    delete body.usage;
    expect(() => parseChatCompletionTurn(body)).toThrow(/usage/);
  });

  it("rejects malformed tool-call arguments", () => {
    const body = completionBody({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            content: null,
            tool_calls: [{ id: "c1", type: "function", function: { name: "phone_act", arguments: "{nope" } }],
          },
        },
      ],
    });
    expect(() => parseChatCompletionTurn(body)).toThrow(/arguments/);
  });

  it("redacts the literal configured key even when a provider echoes it without a prefix", async () => {
    const fetchFn = vi.fn(async () => new Response(`invalid credential ${SECRET}`, { status: 401 }));
    const client = new OpenAiCompatibleModelClient(
      { apiKey: SECRET, baseUrl: "https://example.test/v1", model: "m1" },
      { fetchFn },
    );
    const error = await client
      .complete({ messages: [{ role: "user", content: "hi" }] })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BenchModelApiError);
    expect((error as Error).message).not.toContain(SECRET);
    expect((error as Error).message).toContain("[REDACTED]");
  });

  it("redacts the API key from provider error responses", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(`401 for Bearer ${SECRET} / CLOPSIE_BENCH_API_KEY=${SECRET}`, { status: 401 }),
    );
    const client = new OpenAiCompatibleModelClient(
      { apiKey: SECRET, baseUrl: "https://example.test/v1", model: "m1" },
      { fetchFn },
    );
    const error = await client
      .complete({ messages: [{ role: "user", content: "hi" }] })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BenchModelApiError);
    const message = (error as Error).message;
    expect(message).toContain("401");
    expect(message).toContain("[REDACTED]");
    expect(message).not.toContain(SECRET);
  });
});

describe("redactSecrets", () => {
  it("redacts bearer tokens, sk- keys, and bench env assignments", () => {
    const text = `Authorization: Bearer abc.def-123 sk-live-123456789 CLOPSIE_BENCH_API_KEY=hunter2secret`;
    const redacted = redactSecrets(text);
    expect(redacted).not.toContain("abc.def-123");
    expect(redacted).not.toContain("sk-live-123456789");
    expect(redacted).not.toContain("hunter2secret");
    expect(redacted).toContain("[REDACTED]");
  });
});
