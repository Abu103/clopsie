import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  configDirectory,
  configFilePath,
  parseHeaderArgument,
  readConfig,
  sanitizeConfig,
  validateEndpoint,
  validateProtocol,
  writeConfig,
} from "../src/ai/config.js";

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "clopsie-cli-config-"));
}

describe("config paths", () => {
  it("uses CLOPSIE_CONFIG_DIR as an override", () => {
    expect(configDirectory({ CLOPSIE_CONFIG_DIR: "/custom/clopsie" })).toBe(resolve("/custom/clopsie"));
    expect(configFilePath({ CLOPSIE_CONFIG_DIR: "/custom/clopsie" })).toBe(join(resolve("/custom/clopsie"), "config.json"));
  });

  it("uses the Clopsie path on Windows and Unix-like systems", () => {
    expect(configDirectory({ APPDATA: "/appdata" }, "win32")).toBe(join("/appdata", "Clopsie"));
    expect(configDirectory({ XDG_CONFIG_HOME: "/xdg" }, "linux")).toBe(join("/xdg", "clopsie"));
  });
});

describe("config validation and persistence", () => {
  it("round-trips a valid config and never writes api keys", async () => {
    const dir = await tempDir();
    try {
      const env = { CLOPSIE_CONFIG_DIR: dir };
      const path = await writeConfig(
        {
          provider: "anthropic",
          model: "claude-opus-4-6",
          endpoint: "https://api.example.test/v1",
          protocol: "anthropic-messages",
          headers: { "X-Title": "Clopsie" },
          updatedAt: "2026-01-02T03:04:05.000Z",
        },
        env,
      );
      const raw = await readFile(path, "utf8");
      expect(raw).not.toContain("apiKey");
      expect(await readConfig(env)).toEqual({
        provider: "anthropic",
        model: "claude-opus-4-6",
        endpoint: "https://api.example.test/v1",
        protocol: "anthropic-messages",
        headers: { "X-Title": "Clopsie" },
        updatedAt: "2026-01-02T03:04:05.000Z",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns null when no config exists", async () => {
    const dir = await tempDir();
    try {
      expect(await readConfig({ CLOPSIE_CONFIG_DIR: dir })).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("drops credential fields from hand-edited config files", async () => {
    const dir = await tempDir();
    try {
      await writeFile(
        join(dir, "config.json"),
        JSON.stringify({ provider: "openai", model: "gpt-5", apiKey: "hand-edited-secret", extra: 1 }),
      );
      const config = await readConfig({ CLOPSIE_CONFIG_DIR: dir });
      expect(config).toEqual({ provider: "openai", model: "gpt-5" });
      expect(JSON.stringify(config)).not.toContain("hand-edited-secret");
      expect(sanitizeConfig({ provider: "p", model: "m", apiKey: "x" })).toEqual({ provider: "p", model: "m" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports malformed config without echoing file contents", async () => {
    const dir = await tempDir();
    try {
      await writeFile(join(dir, "config.json"), "{ not json secret-token-123");
      await expect(readConfig({ CLOPSIE_CONFIG_DIR: dir })).rejects.toThrow("not valid JSON");
      try {
        await readConfig({ CLOPSIE_CONFIG_DIR: dir });
      } catch (error) {
        expect(String(error)).not.toContain("secret-token-123");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("option validation", () => {
  it("validates endpoints", () => {
    expect(validateEndpoint("https://api.example.test/v1")).toBe("https://api.example.test/v1");
    expect(validateEndpoint("http://localhost:11434/v1")).toBe("http://localhost:11434/v1");
    expect(validateEndpoint("http://127.0.0.1:11434/v1")).toBe("http://127.0.0.1:11434/v1");
    expect(validateEndpoint("http://[::1]:11434/v1")).toBe("http://[::1]:11434/v1");
    expect(() => validateEndpoint("ftp://example.test")).toThrow("http or https");
    expect(() => validateEndpoint("http://api.example.test/v1")).toThrow("loopback");
    expect(() => validateEndpoint("http://127.0.0.2/v1")).toThrow("loopback");
    expect(() => validateEndpoint("not a url")).toThrow("valid http(s) URL");
    expect(() => validateEndpoint("https://user:pass@example.test/v1")).toThrow("embedded credentials");
    expect(() => validateEndpoint("https://example.test/v1?api_key=secret")).toThrow("embed credentials");
  });

  it("validates protocol names and aliases", () => {
    expect(validateProtocol("OpenAI-Compatible")).toBe("openai-chat-completions");
    expect(validateProtocol("anthropic")).toBe("anthropic-messages");
    expect(validateProtocol("google-gemini-generate-content")).toBe("google-gemini-generate-content");
    expect(validateProtocol("gemini")).toBe("google-gemini-generate-content");
    expect(() => validateProtocol("bad protocol")).toThrow("--protocol must be one of");
  });

  it("parses safe headers and rejects credential headers", () => {
    expect(parseHeaderArgument("X-Title=Clopsie")).toEqual(["X-Title", "Clopsie"]);
    expect(parseHeaderArgument("X-Note=a=b=c")).toEqual(["X-Note", "a=b=c"]);
    expect(() => parseHeaderArgument("no-equals")).toThrow("name=value");
    expect(() => parseHeaderArgument("Bad Name=value")).toThrow("invalid header name");
    expect(() => parseHeaderArgument("X-Empty=")).toThrow("needs a value");
    expect(() => parseHeaderArgument("X-Line=a\nb")).toThrow("single line");
    for (const header of ["Authorization=Bearer token", "X-Api-Key=secret", "Cookie=a=b", "X-Auth-Token=abc"]) {
      expect(() => parseHeaderArgument(header)).toThrow("not allowed in config");
    }
  });
});
