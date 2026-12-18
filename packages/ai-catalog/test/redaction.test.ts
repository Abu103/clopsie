import { describe, expect, it } from "vitest";
import {
  assertNoSecretsInConfig,
  createEnvSecretProvider,
  createMemorySecretProvider,
  findSecretFields,
  MemorySecretProvider,
  REDACTED,
  redactHeaders,
  redactText,
  redactUrl,
  redactValue,
  resolveSecret,
  serializeProviderConfig,
} from "../src/index.js";

describe("redaction helpers", () => {
  it("redacts explicit secrets and common key patterns", () => {
    const secret = "sk-live-super-secret-1234567890";
    const text = [
      `Authorization: Bearer ${secret}`,
      "x-api-key: abcdef1234567890",
      "google AIzaSyA1234567890abcdefghijklmnopqrstu",
      "url https://example.test/v1?api_key=plain-query-secret&x=1",
      "api key is sk-another-secret-0987654321",
    ].join("\n");
    const redacted = redactText(text, [secret]);
    expect(redacted).not.toContain(secret);
    expect(redacted).not.toContain("abcdef1234567890");
    expect(redacted).not.toContain("AIzaSyA1234567890");
    expect(redacted).not.toContain("plain-query-secret");
    expect(redacted).not.toContain("sk-another-secret");
    expect(redacted).toContain(REDACTED);
  });

  it("redacts URL credentials and query keys while preserving the route", () => {
    const redacted = redactUrl("https://user:pass@example.test:8443/v1/chat/completions?api_key=secret-key-123&x=1", [
      "secret-key-123",
    ]);
    expect(redacted).toContain("https://example.test:8443/v1/chat/completions");
    expect(redacted).toContain("x=1");
    expect(redacted).not.toContain("user:pass");
    expect(redacted).not.toContain("secret-key-123");
    expect(redactUrl("not a url with sk-leaked-secret-12345678")).not.toContain("sk-leaked-secret");
  });

  it("redacts sensitive headers and leaves harmless headers readable", () => {
    const headers = redactHeaders(
      {
        Authorization: "Bearer abcdef1234567890",
        "x-api-key": "secret-value",
        "x-goog-api-key": "google-value",
        "X-Custom": "sk-custom-header-secret-123456",
        "X-Safe": "visible",
      },
      ["secret-value"],
    );
    expect(headers.Authorization).toBe(REDACTED);
    expect(headers["x-api-key"]).toBe(REDACTED);
    expect(headers["x-goog-api-key"]).toBe(REDACTED);
    expect(headers["X-Custom"]).toBe(REDACTED);
    expect(headers["X-Safe"]).toBe("visible");
  });

  it("deep-redacts values but keeps secretRef names", () => {
    const key = "sk-deep-secret-1234567890";
    const input = {
      secretRef: "OPENAI_API_KEY",
      apiKey: key,
      nested: {
        headers: { Authorization: `Bearer ${key}`, "X-Safe": "ok" },
        note: `key was ${key}`,
        client_secret: "value",
      },
      list: [key, { token: "value" }],
    };
    const redacted = redactValue(input, [key]) as Record<string, unknown>;
    expect(redacted.secretRef).toBe("OPENAI_API_KEY");
    expect(redacted.apiKey).toBe(REDACTED);
    expect(JSON.stringify(redacted)).not.toContain(key);
    expect(JSON.stringify(redacted)).not.toContain("value");
    expect((redacted.nested as Record<string, unknown>).headers).toEqual({
      Authorization: REDACTED,
      "X-Safe": "ok",
    });
  });
});

describe("credential policy helpers", () => {
  it("rejects persisted keys in config objects", () => {
    expect(findSecretFields({ apiKey: "x" })).toEqual(["$.apiKey"]);
    expect(findSecretFields({ secretRef: "OPENAI_API_KEY", model: "gpt-4o" })).toEqual([]);
    expect(() => assertNoSecretsInConfig({ apiKey: "sk-config-secret-123456" })).toThrow(/secret fields/);
    expect(() =>
      assertNoSecretsInConfig({ secretRef: "OPENAI_API_KEY", headers: { Authorization: "Bearer abcdef123456" } }),
    ).toThrow(/Authorization/);
    expect(() =>
      assertNoSecretsInConfig({ secretRef: "OPENAI_API_KEY", headers: { "X-Auth": "Bearer abcdef123456" } }),
    ).toThrow(/secret-like value/);
    expect(() => assertNoSecretsInConfig({ secretRef: "sk-secret-in-ref-12345678" })).toThrow();
  });

  it("serializes only secret-free config with a secret reference", () => {
    const config = {
      protocol: "openai-chat-completions",
      endpoint: "https://api.example.test/v1",
      model: "demo",
      secretRef: "DEMO_API_KEY",
      headers: { "X-App": "clopsie" },
    };
    const serialized = serializeProviderConfig(config);
    expect(JSON.parse(serialized)).toEqual(config);
    expect(serialized).not.toContain("sk-");
    expect(() => serializeProviderConfig({ ...config, apiKey: "sk-forbidden-12345678" })).toThrow();
  });

  it("keeps memory secrets out of JSON and enumerable state", () => {
    const secret = "sk-memory-only-1234567890";
    const provider = new MemorySecretProvider({ OPENAI_API_KEY: secret });
    expect(provider.getSecret("OPENAI_API_KEY")).toBe(secret);
    expect(provider.hasSecret("OPENAI_API_KEY")).toBe(true);
    expect(provider.refs).toEqual(["OPENAI_API_KEY"]);
    expect(provider.size).toBe(1);
    expect(JSON.stringify(provider)).toBe('{"kind":"memory","refs":["OPENAI_API_KEY"]}');
    expect(JSON.stringify(provider)).not.toContain(secret);
    expect(Object.keys(provider)).toEqual([]);

    provider.setSecret("OTHER_KEY", "another-secret");
    expect(provider.deleteSecret("OTHER_KEY")).toBe(true);
    provider.clear();
    expect(provider.size).toBe(0);
    expect(() => provider.setSecret("", "value")).toThrow();
    expect(() => provider.setSecret("KEY", "")).toThrow();
  });

  it("resolves secrets from an explicitly supplied provider only", async () => {
    const provider = createMemorySecretProvider({ DEMO_KEY: "  sk-resolved-secret-123456  " });
    await expect(resolveSecret(provider, "DEMO_KEY")).resolves.toBe("sk-resolved-secret-123456");
    await expect(resolveSecret(provider, undefined)).resolves.toBeUndefined();
    await expect(resolveSecret(provider, "MISSING_KEY")).rejects.toMatchObject({ code: "missing-credential" });
    await expect(resolveSecret(undefined, "DEMO_KEY")).rejects.toMatchObject({ code: "missing-credential" });

    const envProvider = createEnvSecretProvider({ ENV_KEY: "sk-env-secret-123456" });
    await expect(resolveSecret(envProvider, "ENV_KEY")).resolves.toBe("sk-env-secret-123456");
    await expect(resolveSecret(envProvider, "ABSENT")).rejects.toMatchObject({ code: "missing-credential" });

    const failingProvider = {
      getSecret(): string {
        throw new Error("vault failed with sk-leaked-vault-secret-123456");
      },
    };
    let caught: unknown;
    try {
      await resolveSecret(failingProvider, "REF");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = caught instanceof Error ? caught.message : "";
    expect(message).toContain("secret provider failed");
    expect(message).not.toContain("sk-leaked-vault-secret");
  });
});
