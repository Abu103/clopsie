import { beforeEach, describe, expect, it } from "vitest";
import {
  clearRememberedSecrets,
  redactHeaders,
  redactKnownSecrets,
  redactSecrets,
  redactWithSecret,
  rememberSecret,
  REDACTED,
} from "../src/ai/redact.js";

describe("secret redaction", () => {
  beforeEach(() => clearRememberedSecrets());

  it("replaces explicit secrets", () => {
    const key = "sk-test-secret-123456";
    const text = redactSecrets(`request failed with key ${key}`, [key]);
    expect(text).not.toContain(key);
    expect(text).toContain(REDACTED);
  });

  it("replaces remembered secrets in later error text", () => {
    const key = "super-secret-key-value";
    rememberSecret(key);
    expect(redactKnownSecrets(`failure: ${key} rejected`)).not.toContain(key);
    expect(redactWithSecret(`another ${key}`, key)).not.toContain(key);
  });

  it("redacts common credential patterns without a known list", () => {
    expect(redactSecrets("Authorization: Bearer abcdef123456")).not.toContain("abcdef123456");
    expect(redactSecrets("token sk-abcdefgh1234")).not.toContain("sk-abcdefgh1234");
    expect(redactSecrets("https://example.test/v1?api_key=secret123&x=1")).not.toContain("secret123");
    expect(redactSecrets("api_key=secret456")).not.toContain("secret456");
    expect(redactSecrets("https://user:password@example.test/v1")).not.toContain("password");
  });

  it("redacts credential-like headers while keeping ordinary headers readable", () => {
    const headers = redactHeaders({
      "X-Title": "Clopsie",
      Authorization: "Bearer hidden-token",
      "X-Api-Key": "hidden-key",
      "X-Request-Id": "abc123",
    });
    expect(headers["X-Title"]).toBe("Clopsie");
    expect(headers["X-Request-Id"]).toBe("abc123");
    expect(headers.Authorization).toBe(REDACTED);
    expect(headers["X-Api-Key"]).toBe(REDACTED);
  });

  it("keeps secrets out of repeated redaction", () => {
    const key = "sk-repeat-secret";
    rememberSecret(key);
    expect(redactKnownSecrets(`x ${key} x ${key}`)).toBe(`x ${REDACTED} x ${REDACTED}`);
  });
});
