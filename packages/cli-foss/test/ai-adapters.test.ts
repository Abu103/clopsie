import { describe, expect, it } from "vitest";
import {
  analyzeCliInput,
  buildProviderConfig,
  CLI_SECRET_REF,
  createCliSecretProvider,
  defaultEndpointForProtocol,
  resolveProviderEndpoint,
  resolveProviderProtocol,
  testCliProvider,
} from "../src/ai/adapters.js";
import type { CatalogProvider } from "../src/ai/catalog.js";

const anthropicLike: CatalogProvider = {
  id: "anthropic",
  name: "Anthropic",
  npm: "@ai-sdk/anthropic",
  models: [{ id: "claude-opus-4-6", name: "Claude Opus 4.6" }],
};
const googleLike: CatalogProvider = {
  id: "google",
  name: "Google",
  npm: "@ai-sdk/google",
  models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
};
const openaiLike: CatalogProvider = {
  id: "302ai",
  name: "302.AI",
  api: "https://api.302.ai/v1",
  npm: "@ai-sdk/openai-compatible",
  models: [{ id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }],
};

describe("AI provider config mapping", () => {
  it("infers protocols from catalog provider metadata and honors explicit protocols", () => {
    expect(resolveProviderProtocol(anthropicLike)).toBe("anthropic-messages");
    expect(resolveProviderProtocol(googleLike)).toBe("google-gemini-generate-content");
    expect(resolveProviderProtocol(openaiLike)).toBe("openai-chat-completions");
    expect(resolveProviderProtocol(openaiLike, "anthropic")).toBe("anthropic-messages");
    expect(() => resolveProviderProtocol(openaiLike, "carrier-pigeon")).toThrow("--protocol must be one of");
  });

  it("maps protocol defaults and catalog/editable endpoints", () => {
    expect(defaultEndpointForProtocol("openai-chat-completions")).toBe("https://api.openai.com/v1");
    expect(defaultEndpointForProtocol("anthropic-messages")).toBe("https://api.anthropic.com");
    expect(defaultEndpointForProtocol("google-gemini-generate-content")).toBe("https://generativelanguage.googleapis.com");
    expect(resolveProviderEndpoint(openaiLike, "openai-chat-completions")).toBe("https://api.302.ai/v1");
    expect(resolveProviderEndpoint(anthropicLike, "anthropic-messages")).toBe("https://api.anthropic.com");
    expect(
      resolveProviderEndpoint(anthropicLike, "anthropic-messages", "https://api.example.test/v1"),
    ).toBe("https://api.example.test/v1");
    expect(() => resolveProviderEndpoint(anthropicLike, "anthropic-messages", "ftp://example.test")).toThrow(
      "http or https",
    );
    expect(() => resolveProviderEndpoint(anthropicLike, "anthropic-messages", "http://api.example.test/v1")).toThrow(
      "loopback",
    );
    expect(
      resolveProviderEndpoint(anthropicLike, "anthropic-messages", "http://localhost:11434/v1"),
    ).toBe("http://localhost:11434/v1");
  });

  it("builds a validated ProviderConfig with a secret reference and no key", () => {
    const config = buildProviderConfig(anthropicLike, {
      provider: "anthropic",
      model: "claude-opus-4-6",
      endpoint: "https://api.example.test/v1",
      protocol: "anthropic-messages",
      headers: { "X-Title": "Clopsie" },
    });
    expect(config).toEqual({
      protocol: "anthropic-messages",
      endpoint: "https://api.example.test/v1",
      model: "claude-opus-4-6",
      secretRef: CLI_SECRET_REF,
      headers: { "X-Title": "Clopsie" },
    });
    expect(config).not.toHaveProperty("apiKey");
    expect(() =>
      buildProviderConfig(anthropicLike, {
        provider: "anthropic",
        model: "claude-opus-4-6",
        endpoint: "https://api.example.test/v1",
        protocol: "anthropic-messages",
        headers: { Authorization: "Bearer secret-value" },
      }),
    ).toThrow("must not contain API keys or secret fields");
  });

  it("keeps the resolved key in a memory-only secret provider", () => {
    const secrets = createCliSecretProvider("sk-direct-secret");
    try {
      expect(secrets.getSecret(CLI_SECRET_REF)).toBe("sk-direct-secret");
      expect(JSON.stringify(secrets)).not.toContain("sk-direct-secret");
    } finally {
      secrets.clear();
    }
    expect(secrets.getSecret(CLI_SECRET_REF)).toBeUndefined();
  });

  it("calls the real catalog adapter exports with injected fetch and the secret reference", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchStub = async (
      url: string,
      init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
    ) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body ?? "{}") as Record<string, unknown> });
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => JSON.stringify({ content: [{ type: "text", text: "OK" }] }),
      };
    };
    const config = {
      provider: "anthropic",
      model: "claude-opus-4-6",
      endpoint: "https://api.example.test/v1",
      protocol: "anthropic-messages",
    };
    const result = await testCliProvider(anthropicLike, config, "sk-direct-secret", {
      fetch: fetchStub as never,
    });
    expect(result.ok).toBe(true);
    expect(result.reply).toBe("OK");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.example.test/v1/messages");
    expect(calls[0].headers["x-api-key"]).toBe("sk-direct-secret");

    const analyzeResult = await analyzeCliInput(
      anthropicLike,
      config,
      "sk-direct-secret",
      { kind: "text", text: "visible text" },
      { fetch: fetchStub as never },
    );
    expect(analyzeResult.text).toBe("OK");
    expect(analyzeResult.inputKind).toBe("text");
    expect(calls).toHaveLength(2);
    expect(String(calls[1].body.system)).toContain("only visible text or AREC metadata");
  });
});
