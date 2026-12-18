import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AiCommand } from "../src/args.js";
import { clearRememberedSecrets } from "../src/ai/redact.js";
import { loadCatalog, type CatalogProvider } from "../src/ai/catalog.js";
import { runAiCommand, type AiCommandContext } from "../src/ai/commands.js";
import { readConfig, writeConfig } from "../src/ai/config.js";
import { providerKeyEnvName, type Env } from "../src/ai/keys.js";

const catalog = loadCatalog();
const provider: CatalogProvider = catalog.find((item) => item.id === "anthropic") ?? catalog[0];
const model = provider.models[0];
const SECRET = "sk-cli-test-secret-0123456789";

interface Capture {
  chunks: string[];
  output: () => string;
}

function capture(): Capture {
  const chunks: string[] = [];
  return { chunks, output: () => chunks.join("") };
}

function baseEnv(dir: string, extra: Env = {}): Env {
  return { CLOPSIE_CONFIG_DIR: dir, ...extra };
}

function makeContext(env: Env, extra: Partial<AiCommandContext> = {}): { context: AiCommandContext; cap: Capture } {
  const cap = capture();
  return {
    cap,
    context: {
      env,
      platform: "linux",
      write: (text) => cap.chunks.push(text),
      now: () => new Date("2026-01-02T03:04:05.000Z"),
      ...extra,
    },
  };
}

const configureCommand: AiCommand = {
  kind: "ai",
  action: "configure",
  provider: provider.id,
  model: model.id,
  headers: {},
};

let dir: string;
beforeEach(async () => {
  clearRememberedSecrets();
  dir = await mkdtemp(join(tmpdir(), "clopsie-cli-ai-"));
});
afterEach(async () => {
  clearRememberedSecrets();
  await rm(dir, { recursive: true, force: true });
});

describe("ai configure and status", () => {
  it("writes config without keys and reports status without leaking them", async () => {
    const env = baseEnv(dir, { [providerKeyEnvName(provider.id)]: SECRET });
    const { context, cap } = makeContext(env);
    expect(await runAiCommand(configureCommand, context)).toBe(0);
    expect(cap.output()).not.toContain(SECRET);

    const raw = await readFile(join(dir, "config.json"), "utf8");
    const stored = JSON.parse(raw) as Record<string, unknown>;
    expect(stored.provider).toBe(provider.id);
    expect(stored.model).toBe(model.id);
    expect(raw).not.toContain(SECRET);
    expect(stored.apiKey).toBeUndefined();
    expect(await readConfig(env)).toMatchObject({ provider: provider.id, model: model.id });

    const status = makeContext(env);
    expect(await runAiCommand({ kind: "ai", action: "status", json: true }, status.context)).toBe(0);
    const json = JSON.parse(status.cap.output()) as {
      configured: boolean;
      provider: string;
      model: string;
      apiKey: { available: boolean; source: string | null };
    };
    expect(json.configured).toBe(true);
    expect(json.provider).toBe(provider.id);
    expect(json.model).toBe(model.id);
    expect(json.apiKey).toEqual({
      available: true,
      source: providerKeyEnvName(provider.id),
      providerEnv: providerKeyEnvName(provider.id),
      genericEnv: "CLOPSIE_API_KEY",
    });
    expect(status.cap.output()).not.toContain(SECRET);
  });

  it("stores optional endpoint, protocol, and safe headers", async () => {
    const env = baseEnv(dir);
    const { context, cap } = makeContext(env);
    await runAiCommand(
      {
        ...configureCommand,
        endpoint: "https://api.example.test/v1",
        protocol: "anthropic",
        headers: { "X-Title": "Clopsie" },
      },
      context,
    );
    expect(cap.output()).toContain(join(dir, "config.json"));
    expect(await readConfig(env)).toMatchObject({
      provider: provider.id,
      model: model.id,
      endpoint: "https://api.example.test/v1",
      protocol: "anthropic",
      headers: { "X-Title": "Clopsie" },
    });
  });

  it("rejects credential headers and invalid options before writing", async () => {
    const env = baseEnv(dir);
    const { context } = makeContext(env);
    await expect(
      runAiCommand({ ...configureCommand, headers: { Authorization: "Bearer secret" } }, context),
    ).rejects.toThrow("not allowed in config");
    await expect(runAiCommand({ ...configureCommand, endpoint: "ftp://example.test" }, context)).rejects.toThrow(
      "http or https",
    );
    await expect(runAiCommand({ ...configureCommand, protocol: "bad protocol" }, context)).rejects.toThrow(
      "short identifier",
    );
    expect(await readConfig(env)).toBeNull();
  });

  it("reports unconfigured status", async () => {
    const env = baseEnv(dir);
    const { context, cap } = makeContext(env);
    expect(await runAiCommand({ kind: "ai", action: "status", json: true }, context)).toBe(0);
    const json = JSON.parse(cap.output()) as { configured: boolean; apiKey: { available: boolean } };
    expect(json.configured).toBe(false);
    expect(json.apiKey.available).toBe(false);
  });

  it("strips legacy keys and redacts legacy credential headers in status", async () => {
    await writeConfig({ provider: provider.id, model: model.id }, baseEnv(dir));
    const configPath = join(dir, "config.json");
    const stored = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
    stored.apiKey = "legacy-secret-key";
    stored.endpoint = "https://example.test/v1?api_key=endpoint-secret";
    stored.headers = { Authorization: "Bearer header-secret", "X-Title": "Clopsie" };
    await writeFile(configPath, JSON.stringify(stored));

    const env = baseEnv(dir);
    const status = makeContext(env);
    await runAiCommand({ kind: "ai", action: "status", json: true }, status.context);
    const output = status.cap.output();
    expect(output).not.toContain("legacy-secret-key");
    expect(output).not.toContain("endpoint-secret");
    expect(output).not.toContain("header-secret");
    expect(output).toContain("[REDACTED]");
    expect((JSON.parse(output) as { headers: Record<string, string> }).headers["X-Title"]).toBe("Clopsie");

    const textStatus = makeContext(env);
    await runAiCommand({ kind: "ai", action: "status", json: false }, textStatus.context);
    expect(textStatus.cap.output()).not.toContain("legacy-secret-key");
    expect(textStatus.cap.output()).not.toContain("header-secret");
    expect(textStatus.cap.output()).not.toContain("endpoint-secret");
    expect(await readConfig(env)).not.toHaveProperty("apiKey");
  });
});

describe("ai providers and models commands", () => {
  it("lists providers and models as text and json", async () => {
    const env = baseEnv(dir);
    const providers = makeContext(env);
    await runAiCommand({ kind: "ai", action: "providers", search: "anthro", json: true }, providers.context);
    const parsedProviders = JSON.parse(providers.cap.output()) as Array<{ id: string; modelCount: number }>;
    expect(parsedProviders.some((item) => item.id === "anthropic" && item.modelCount > 0)).toBe(true);

    const models = makeContext(env);
    await runAiCommand(
      { kind: "ai", action: "models", provider: "ANTHROPIC", search: model.id, json: true },
      models.context,
    );
    const parsedModels = JSON.parse(models.cap.output()) as {
      provider: { id: string };
      models: Array<{ id: string }>;
    };
    expect(parsedModels.provider.id).toBe("anthropic");
    expect(parsedModels.models.some((item) => item.id === model.id)).toBe(true);

    const text = makeContext(env);
    await runAiCommand({ kind: "ai", action: "models", provider: provider.id, json: false }, text.context);
    expect(text.cap.output()).toContain(`${model.id}\t${model.name}`);
  });

  it("rejects unknown providers and models cleanly", async () => {
    const env = baseEnv(dir);
    const { context } = makeContext(env);
    await expect(
      runAiCommand({ kind: "ai", action: "models", provider: "no-such-provider", json: false }, context),
    ).rejects.toThrow("unknown provider");
    await expect(
      runAiCommand({ ...configureCommand, model: "no-such-model" }, context),
    ).rejects.toThrow("unknown model");
  });
});

describe("ai test and analyze integration points", () => {
  it("fails with an informative message when adapters are not exported yet", async () => {
    const env = baseEnv(dir, { [providerKeyEnvName(provider.id)]: SECRET });
    await runAiCommand(configureCommand, makeContext(env).context);
    let prompted = false;
    const { context } = makeContext(env, {
      adapterModule: {},
      promptSecret: async () => {
        prompted = true;
        return "unused";
      },
    });
    const error = await runAiCommand({ kind: "ai", action: "test", json: true }, context).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("not yet available");
    expect((error as Error).message).toContain("ai test");
    expect((error as Error).message).not.toContain(SECRET);
    expect(prompted).toBe(false);

    await expect(runAiCommand({ kind: "ai", action: "test", json: false }, context)).rejects.toThrow(/not yet available/);
  });

  it("requires configuration before running test or analyze", async () => {
    const env = baseEnv(dir);
    const { context } = makeContext(env);
    await expect(runAiCommand({ kind: "ai", action: "test", json: false }, context)).rejects.toThrow(
      "not configured",
    );
    await writeFile(join(dir, "note.txt"), "hello");
    await expect(
      runAiCommand({ kind: "ai", action: "analyze", file: join(dir, "note.txt"), json: false }, context),
    ).rejects.toThrow("not configured");
  });

  it("calls injected connection-test adapter exports and redacts echoed keys", async () => {
    const env = baseEnv(dir, { [providerKeyEnvName(provider.id)]: SECRET });
    await runAiCommand(
      { ...configureCommand, endpoint: "https://api.example.test/v1", protocol: "anthropic", headers: { "X-Title": "Clopsie" } },
      makeContext(env).context,
    );
    let receivedKey = "";
    let receivedOptions: unknown;
    const adapterModule = {
      testProviderConnection: async (
        request: { apiKey: string; provider: { id: string }; endpoint?: string; headers?: Record<string, string> },
        options: unknown,
      ) => {
        receivedKey = request.apiKey;
        receivedOptions = options;
        expect(request.provider.id).toBe(provider.id);
        expect(request.endpoint).toBe("https://api.example.test/v1");
        expect(request.headers).toEqual({ "X-Title": "Clopsie" });
        return { ok: true, message: `connected using ${request.apiKey}`, latencyMs: 14 };
      },
    };
    const { context, cap } = makeContext(env, { adapterModule });
    const code = await runAiCommand({ kind: "ai", action: "test", json: true }, context);
    expect(code).toBe(0);
    expect(receivedKey).toBe(SECRET);
    expect(receivedOptions).toMatchObject({ fetch: expect.any(Function) });
    const output = cap.output();
    expect(output).not.toContain(SECRET);
    const json = JSON.parse(output) as { ok: boolean; provider: string; model: string; message: string; latencyMs: number };
    expect(json.ok).toBe(true);
    expect(json.provider).toBe(provider.id);
    expect(json.model).toBe(model.id);
    expect(json.latencyMs).toBe(14);
    expect(json.message).toBe("connected using [REDACTED]");
  });

  it("returns a failure exit code when a connection test fails", async () => {
    const env = baseEnv(dir, { CLOPSIE_API_KEY: SECRET });
    await runAiCommand(configureCommand, makeContext(env).context);
    const adapterModule = {
      testConnection: async () => ({ ok: false, message: "provider rejected credentials" }),
    };
    const { context, cap } = makeContext(env, { adapterModule });
    expect(await runAiCommand({ kind: "ai", action: "test", json: false }, context)).toBe(1);
    expect(cap.output()).toContain("Connection test failed");
    expect(cap.output()).not.toContain(SECRET);
  });

  it("uses a hidden prompt fallback when no env key is present", async () => {
    const env = baseEnv(dir);
    await runAiCommand(configureCommand, makeContext(env).context);
    let promptProvider = "";
    let promptEnv = "";
    let receivedKey = "";
    const adapterModule = {
      testConnection: async (request: { apiKey: string }) => {
        receivedKey = request.apiKey;
        return { ok: true, message: "ok" };
      },
    };
    const { context, cap } = makeContext(env, {
      adapterModule,
      promptSecret: async (id: string, envName: string) => {
        promptProvider = id;
        promptEnv = envName;
        return SECRET;
      },
    });
    expect(await runAiCommand({ kind: "ai", action: "test", json: false }, context)).toBe(0);
    expect(promptProvider).toBe(provider.id);
    expect(promptEnv).toBe(providerKeyEnvName(provider.id));
    expect(receivedKey).toBe(SECRET);
    expect(cap.output()).not.toContain(SECRET);
  });

  it("analyzes .txt and .arec text inputs through adapter exports with redaction", async () => {
    const env = baseEnv(dir, { [providerKeyEnvName(provider.id)]: SECRET });
    await runAiCommand(configureCommand, makeContext(env).context);
    const inputPath = join(dir, "note.txt");
    await writeFile(inputPath, "visible recording notes");
    let seenRequest: { content?: string; filename?: string; format?: string; apiKey?: string } = {};
    const adapterModule = {
      analyzeInput: async (request: { content: string; filename: string; format: string; apiKey: string }) => {
        seenRequest = request;
        return { text: `summary of ${request.content}`, meta: { apiKey: request.apiKey } };
      },
    };
    const { context, cap } = makeContext(env, { adapterModule });
    expect(await runAiCommand({ kind: "ai", action: "analyze", file: inputPath, json: true }, context)).toBe(0);
    expect(seenRequest).toMatchObject({
      content: "visible recording notes",
      filename: "note.txt",
      format: "text",
      apiKey: SECRET,
    });
    const output = cap.output();
    expect(output).not.toContain(SECRET);
    const json = JSON.parse(output) as {
      ok: boolean;
      provider: string;
      model: string;
      filename: string;
      analysis: { text: string; meta: { apiKey: string } };
    };
    expect(json.ok).toBe(true);
    expect(json.provider).toBe(provider.id);
    expect(json.model).toBe(model.id);
    expect(json.filename).toBe("note.txt");
    expect(json.analysis.text).toBe("summary of visible recording notes");
    expect(json.analysis.meta.apiKey).toBe("[REDACTED]");
  });

  it("rejects video inputs and missing files without calling adapters", async () => {
    const env = baseEnv(dir, { CLOPSIE_API_KEY: SECRET });
    await runAiCommand(configureCommand, makeContext(env).context);
    let called = false;
    const adapterModule = {
      analyzeInput: async () => {
        called = true;
        return { text: "should not run" };
      },
    };
    const { context } = makeContext(env, { adapterModule });
    await expect(
      runAiCommand({ kind: "ai", action: "analyze", file: join(dir, "clip.mp4"), json: false }, context),
    ).rejects.toThrow("only .arec or .txt");
    await expect(
      runAiCommand({ kind: "ai", action: "analyze", file: join(dir, "missing.txt"), json: false }, context),
    ).rejects.toThrow("could not read analysis input");
    expect(called).toBe(false);
  });
});
