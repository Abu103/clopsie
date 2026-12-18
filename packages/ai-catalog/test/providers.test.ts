import { describe, expect, it } from "vitest";
import {
  buildProviderRequest,
  buildProviderUrl,
  createMemorySecretProvider,
  executeProviderRequest,
  inferProviderProtocol,
  parseAnthropicMessagesResponse,
  parseGeminiGenerateContentResponse,
  parseOpenAiChatResponse,
  ProviderError,
  redactHttpRequest,
  testProviderConnection,
  validateProviderConfig,
  type FetchLike,
  type FetchLikeResponse,
  type ProviderConfig,
} from "../src/index.js";

function jsonResponse(status: number, body: unknown, statusText = ""): FetchLikeResponse {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    async text() {
      return text;
    },
  };
}

const API_KEY = "sk-test-secret-key-0123456789abcdef";

describe("provider request builders", () => {
  it("builds an OpenAI-compatible Chat Completions request", () => {
    const config: ProviderConfig = {
      protocol: "openai-chat-completions",
      endpoint: "https://api.openai.com/v1",
      model: "gpt-4.1-mini",
      headers: { "X-Test": "yes" },
      maxTokensField: "max_completion_tokens",
    };
    const request = buildProviderRequest(
      config,
      {
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "Hello" },
        ],
        maxOutputTokens: 64,
        temperature: 0.2,
      },
      API_KEY,
    );
    expect(request.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(request.headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(request.headers["X-Test"]).toBe("yes");
    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(body).toEqual({
      model: "gpt-4.1-mini",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hello" },
      ],
      max_completion_tokens: 64,
      temperature: 0.2,
    });
    expect(request.body).not.toContain(API_KEY);
    expect(redactHttpRequest(request).headers.Authorization).toBe("[REDACTED]");
    expect(JSON.stringify(redactHttpRequest(request))).not.toContain(API_KEY);
  });

  it("uses max_tokens by default and preserves full endpoint paths/query", () => {
    const request = buildProviderRequest(
      {
        protocol: "openai-chat-completions",
        endpoint: "https://example.test/openai/deployments/demo/chat/completions?api-version=2024-10-21",
        model: "demo",
        maxOutputTokens: 12,
      },
      { messages: [{ role: "user", content: "Ping" }] },
    );
    expect(request.url).toBe(
      "https://example.test/openai/deployments/demo/chat/completions?api-version=2024-10-21",
    );
    expect(request.headers.Authorization).toBeUndefined();
    expect(JSON.parse(request.body)).toMatchObject({ model: "demo", max_tokens: 12 });
    expect(
      buildProviderUrl({
        protocol: "openai-chat-completions",
        endpoint: "https://api.openai.com",
        model: "demo",
      }),
    ).toBe("https://api.openai.com/v1/chat/completions");
  });

  it("builds an Anthropic Messages request", () => {
    const request = buildProviderRequest(
      {
        protocol: "anthropic-messages",
        endpoint: "https://api.anthropic.com",
        model: "claude-sonnet-4-5",
        headers: { "anthropic-version": "2024-01-01" },
      },
      {
        messages: [
          { role: "system", content: "System guidance" },
          { role: "user", content: "Hello" },
          { role: "assistant", content: "Hi" },
          { role: "user", content: "Again" },
        ],
        maxOutputTokens: 128,
      },
      API_KEY,
    );
    expect(request.url).toBe("https://api.anthropic.com/v1/messages");
    expect(request.headers["x-api-key"]).toBe(API_KEY);
    expect(request.headers["anthropic-version"]).toBe("2024-01-01");
    expect(request.headers.Authorization).toBeUndefined();
    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(body).toEqual({
      model: "claude-sonnet-4-5",
      max_tokens: 128,
      messages: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi" },
        { role: "user", content: "Again" },
      ],
      system: "System guidance",
    });

    const defaultVersion = buildProviderRequest(
      { protocol: "anthropic-messages", endpoint: "https://api.anthropic.com/v1", model: "claude" },
      { messages: [{ role: "user", content: "Hello" }] },
    );
    expect(defaultVersion.headers["anthropic-version"]).toBe("2023-06-01");
    expect(defaultVersion.url).toBe("https://api.anthropic.com/v1/messages");
    expect(JSON.parse(defaultVersion.body).max_tokens).toBe(1024);
  });

  it("builds a Gemini generateContent request without putting the key in the URL", () => {
    const request = buildProviderRequest(
      {
        protocol: "google-gemini-generate-content",
        endpoint: "https://generativelanguage.googleapis.com",
        model: "gemini-2.5-pro",
      },
      {
        messages: [
          { role: "system", content: "System guidance" },
          { role: "user", content: "Hello" },
          { role: "assistant", content: "Hi" },
          { role: "user", content: "Again" },
        ],
        maxOutputTokens: 256,
        temperature: 0.1,
      },
      API_KEY,
    );
    expect(request.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent",
    );
    expect(request.url).not.toContain(API_KEY);
    expect(request.headers["x-goog-api-key"]).toBe(API_KEY);
    expect(request.headers.Authorization).toBeUndefined();
    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(body).toEqual({
      contents: [
        { role: "user", parts: [{ text: "Hello" }] },
        { role: "model", parts: [{ text: "Hi" }] },
        { role: "user", parts: [{ text: "Again" }] },
      ],
      systemInstruction: { parts: [{ text: "System guidance" }] },
      generationConfig: { temperature: 0.1, maxOutputTokens: 256 },
    });
    expect(
      buildProviderUrl({
        protocol: "google-gemini-generate-content",
        endpoint: "https://proxy.example/gemini/v1beta",
        model: "gemini-2.5-flash",
      }),
    ).toBe("https://proxy.example/gemini/v1beta/models/gemini-2.5-flash:generateContent");
    expect(
      buildProviderUrl({
        protocol: "google-gemini-generate-content",
        endpoint: "https://proxy.example/custom/models/{model}:generateContent",
        model: "gemini-2.5-flash",
      }),
    ).toBe("https://proxy.example/custom/models/gemini-2.5-flash:generateContent");
  });

  it("requires a resolved key when secretRef is configured and rejects unsafe config", () => {
    const config: ProviderConfig = {
      protocol: "openai-chat-completions",
      endpoint: "https://api.example.test/v1",
      model: "demo",
      secretRef: "DEMO_API_KEY",
    };
    expect(() =>
      buildProviderRequest(config, { messages: [{ role: "user", content: "Hi" }] }),
    ).toThrow(/credential "DEMO_API_KEY" was not resolved/);
    expect(() =>
      validateProviderConfig({ ...config, apiKey: API_KEY } as unknown),
    ).toThrow(/secret fields/);
    expect(() =>
      validateProviderConfig({ ...config, headers: { Authorization: `Bearer ${API_KEY}` } }),
    ).toThrow(/secret fields/);
    expect(() =>
      validateProviderConfig({ ...config, endpoint: "https://user:pass@example.test/v1" }),
    ).toThrow(/credentials/);
    expect(() =>
      validateProviderConfig({ ...config, endpoint: "https://example.test/v1?api_key=abc" }),
    ).toThrow();
    expect(() =>
      validateProviderConfig({ ...config, endpoint: "ftp://example.test/v1" }),
    ).toThrow(/http or https/);
    expect(() =>
      validateProviderConfig({ ...config, protocol: "unknown" as ProviderConfig["protocol"] }),
    ).toThrow(/unsupported provider protocol/);
    expect(() =>
      validateProviderConfig({ ...config, secretRef: "sk-secret-pasted-in-ref-123456" }),
    ).toThrow(/secretRef/);
  });

  it("infers a default protocol from catalog metadata", () => {
    expect(inferProviderProtocol({ id: "anthropic" })).toBe("anthropic-messages");
    expect(inferProviderProtocol({ id: "google", npm: "@ai-sdk/google" })).toBe(
      "google-gemini-generate-content",
    );
    expect(inferProviderProtocol({ id: "302ai", npm: "@ai-sdk/openai-compatible" })).toBe(
      "openai-chat-completions",
    );
  });
});

describe("response parsers", () => {
  it("parses OpenAI-compatible content and usage", () => {
    const parsed = parseOpenAiChatResponse({
      model: "gpt-4.1-mini",
      choices: [
        {
          message: { content: [{ type: "text", text: "Hello " }, { type: "text", text: "world" }] },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    });
    expect(parsed).toEqual({
      text: "Hello world",
      model: "gpt-4.1-mini",
      usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
      finishReason: "stop",
    });
  });

  it("parses Anthropic content blocks and usage", () => {
    const parsed = parseAnthropicMessagesResponse({
      model: "claude-sonnet-4-5",
      content: [
        { type: "text", text: "First" },
        { type: "tool_use", id: "x", name: "tool", input: {} },
        { type: "text", text: " second" },
      ],
      stop_reason: "end_turn",
      usage: { input_tokens: 12, output_tokens: 7 },
    });
    expect(parsed).toEqual({
      text: "First second",
      model: "claude-sonnet-4-5",
      usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 },
      finishReason: "end_turn",
    });
  });

  it("parses Gemini candidates, skips thought parts, and reads usage metadata", () => {
    const parsed = parseGeminiGenerateContentResponse({
      modelVersion: "gemini-2.5-pro",
      candidates: [
        {
          content: { parts: [{ text: "hidden", thought: true }, { text: "Visible answer" }] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
    });
    expect(parsed).toEqual({
      text: "Visible answer",
      model: "gemini-2.5-pro",
      usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
      finishReason: "STOP",
    });
  });

  it("throws safe invalid-response errors for malformed payloads", () => {
    expect(() => parseOpenAiChatResponse({ choices: [] })).toThrow(ProviderError);
    expect(() => parseOpenAiChatResponse({ choices: [] })).toThrow(/invalid/);
    expect(() => parseAnthropicMessagesResponse({ content: [] })).toThrow(/empty text/);
    expect(() => parseGeminiGenerateContentResponse({})).toThrow(/missing candidates/);
  });
});

describe("connection test and request execution", () => {
  const config: ProviderConfig = {
    protocol: "openai-chat-completions",
    endpoint: "https://api.example.test/v1",
    model: "demo-model",
    secretRef: "DEMO_KEY",
  };

  it("runs an explicit connection test through an injected fetch and secret provider", async () => {
    let capturedUrl = "";
    let capturedInit: { headers: Record<string, string>; body?: string } | undefined;
    const fakeFetch: FetchLike = async (url, init) => {
      capturedUrl = url;
      capturedInit = init;
      return jsonResponse(200, {
        model: "demo-model",
        choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      });
    };
    const secrets = createMemorySecretProvider({ DEMO_KEY: API_KEY });
    const result = await testProviderConnection(config, { fetch: fakeFetch, secretProvider: secrets });
    expect(result.ok).toBe(true);
    expect(result.protocol).toBe("openai-chat-completions");
    expect(result.model).toBe("demo-model");
    expect(result.endpoint).toBe("https://api.example.test/v1/chat/completions");
    expect(result.reply).toBe("OK");
    expect(result.responseModel).toBe("demo-model");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.usage).toEqual({ inputTokens: 5, outputTokens: 1, totalTokens: 6 });
    expect(JSON.stringify(result)).not.toContain(API_KEY);
    expect(capturedUrl).toBe("https://api.example.test/v1/chat/completions");
    expect(capturedInit?.headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(capturedInit?.body).toContain("Connection test");
    expect(JSON.parse(capturedInit?.body ?? "{}").max_tokens).toBe(32);
  });

  it("fails clearly when the secret is missing and never calls fetch", async () => {
    let called = false;
    const fakeFetch: FetchLike = async () => {
      called = true;
      return jsonResponse(200, {});
    };
    await expect(
      testProviderConnection(config, { fetch: fakeFetch, secretProvider: createMemorySecretProvider() }),
    ).rejects.toMatchObject({ code: "missing-credential" });
    await expect(testProviderConnection(config, { fetch: fakeFetch })).rejects.toMatchObject({
      code: "missing-credential",
    });
    expect(called).toBe(false);
  });

  it("supports local OpenAI-compatible endpoints without an API key", async () => {
    let headers: Record<string, string> | undefined;
    const fakeFetch: FetchLike = async (_url, init) => {
      headers = init.headers;
      return jsonResponse(200, { choices: [{ message: { content: "OK" } }] });
    };
    const result = await testProviderConnection(
      {
        protocol: "openai-chat-completions",
        endpoint: "http://127.0.0.1:11434/v1",
        model: "llama3",
      },
      { fetch: fakeFetch },
    );
    expect(result.ok).toBe(true);
    expect(headers?.Authorization).toBeUndefined();
  });

  it("redacts the API key from HTTP error messages", async () => {
    const fakeFetch: FetchLike = async () =>
      jsonResponse(
        401,
        { error: { message: `Incorrect API key provided: ${API_KEY}` } },
        "Unauthorized",
      );
    let caught: unknown;
    try {
      await testProviderConnection(config, {
        fetch: fakeFetch,
        secretProvider: createMemorySecretProvider({ DEMO_KEY: API_KEY }),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    const error = caught as ProviderError;
    expect(error.code).toBe("http-error");
    expect(error.status).toBe(401);
    expect(error.retryable).toBe(false);
    expect(error.message).toContain("HTTP 401");
    expect(error.message).toContain("[REDACTED]");
    expect(error.message).not.toContain(API_KEY);
    expect(JSON.stringify(error)).not.toContain(API_KEY);
    expect(String(error.stack ?? "")).not.toContain(API_KEY);
  });

  it("marks rate-limit and server errors retryable", async () => {
    for (const status of [429, 503]) {
      let caught: ProviderError | undefined;
      try {
        await testProviderConnection(config, {
          fetch: async () => jsonResponse(status, { error: { message: "busy" } }),
          secretProvider: createMemorySecretProvider({ DEMO_KEY: API_KEY }),
        });
      } catch (error) {
        caught = error as ProviderError;
      }
      expect(caught?.code).toBe("http-error");
      expect(caught?.status).toBe(status);
      expect(caught?.retryable).toBe(true);
    }
  });

  it("redacts keys from network errors and provider response text", async () => {
    let networkError: unknown;
    try {
      await executeProviderRequest(
        config,
        { messages: [{ role: "user", content: "Hi" }] },
        {
          secretProvider: createMemorySecretProvider({ DEMO_KEY: API_KEY }),
          fetch: async () => {
            throw new Error(`socket failed while sending ${API_KEY}`);
          },
        },
      );
    } catch (error) {
      networkError = error;
    }
    expect(networkError).toBeInstanceOf(ProviderError);
    const net = networkError as ProviderError;
    expect(net.code).toBe("network-error");
    expect(net.message).toContain("[REDACTED]");
    expect(net.message).not.toContain(API_KEY);

    const echoed = await executeProviderRequest(
      config,
      { messages: [{ role: "user", content: "Hi" }] },
      {
        secretProvider: createMemorySecretProvider({ DEMO_KEY: API_KEY }),
        fetch: async () =>
          jsonResponse(200, {
            model: "demo-model",
            choices: [{ message: { content: `echo ${API_KEY}` } }],
          }),
      },
    );
    expect(echoed.text).toContain("[REDACTED]");
    expect(echoed.text).not.toContain(API_KEY);
    expect(JSON.stringify(echoed)).not.toContain(API_KEY);
  });

  it("enforces an explicit timeout, aborts the request, and reports cleanly", async () => {
    let aborted = false;
    const fakeFetch: FetchLike = (_url, init) =>
      new Promise<FetchLikeResponse>((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          },
          { once: true },
        );
      });
    const started = Date.now();
    let caught: unknown;
    try {
      await testProviderConnection(config, {
        fetch: fakeFetch,
        secretProvider: createMemorySecretProvider({ DEMO_KEY: API_KEY }),
        timeoutMs: 25,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    const timeoutError = caught as ProviderError;
    expect(timeoutError.code).toBe("timeout");
    expect(timeoutError.message).toContain("timed out after 25 ms");
    expect(timeoutError.message).not.toContain(API_KEY);
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("reports invalid JSON and invalid response bodies without leaking keys", async () => {
    await expect(
      executeProviderRequest(
        config,
        { messages: [{ role: "user", content: "Hi" }] },
        {
          secretProvider: createMemorySecretProvider({ DEMO_KEY: API_KEY }),
          fetch: async () => jsonResponse(200, "not json"),
        },
      ),
    ).rejects.toMatchObject({ code: "invalid-response" });

    await expect(
      executeProviderRequest(
        config,
        { messages: [{ role: "user", content: "Hi" }] },
        {
          secretProvider: createMemorySecretProvider({ DEMO_KEY: API_KEY }),
          fetch: async () => jsonResponse(200, { choices: [] }),
        },
      ),
    ).rejects.toMatchObject({ code: "invalid-response" });
  });
});
