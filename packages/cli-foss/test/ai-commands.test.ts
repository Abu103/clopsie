import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FetchLike, FetchLikeResponse } from "@clopsie/ai-catalog";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AiCommand } from "../src/args.js";
import { defaultEndpointForProtocol, resolveProviderProtocol } from "../src/ai/adapters.js";
import { loadCatalog, type CatalogProvider } from "../src/ai/catalog.js";
import { runAiCommand, type AiCommandContext } from "../src/ai/commands.js";
import { readConfig, writeConfig } from "../src/ai/config.js";
import { providerKeyEnvName, type Env } from "../src/ai/keys.js";
import { clearRememberedSecrets } from "../src/ai/redact.js";

const catalog = loadCatalog();
const provider: CatalogProvider = catalog.find((item) => item.id === "anthropic") ?? catalog[0];
const model = provider.models[0];
const SECRET = "sk-cli-test-secret-0123456789";
const expectedProtocol = resolveProviderProtocol(provider);
const expectedEndpoint = provider.api ?? defaultEndpointForProtocol(expectedProtocol);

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

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function jsonResponse(payload: unknown, status = 200, statusText = status === 200 ? "OK" : "Error"): FetchLikeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)),
  };
}

function anthropicReply(text = "OK"): FetchLikeResponse {
  return jsonResponse({ content: [{ type: "text", text }] });
}

function recordingFetch(
  calls: CapturedRequest[],
  responder: () => FetchLikeResponse = () => anthropicReply(),
): FetchLike {
  return async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
    });
    return responder();
  };
}

const configureCommand: AiCommand = {
  kind: "ai",
  action: "configure",
  provider: provider.id,
  model: model.id,
  headers: {},
};

const configuredAnthropicCommand: AiCommand = {
  ...configureCommand,
  endpoint: "https://api.example.test/v1",
  protocol: "anthropic-messages",
  headers: { "X-Title": "Clopsie" },
};

async function configureForTests(env: Env): Promise<void> {
  await runAiCommand(configuredAnthropicCommand, makeContext(env).context);
}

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
    expect(stored.protocol).toBe(expectedProtocol);
    expect(stored.endpoint).toBe(expectedEndpoint);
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
    await runAiCommand(configuredAnthropicCommand, context);
    expect(cap.output()).toContain(join(dir, "config.json"));
    expect(await readConfig(env)).toMatchObject({
      provider: provider.id,
      model: model.id,
      endpoint: "https://api.example.test/v1",
      protocol: "anthropic-messages",
      headers: { "X-Title": "Clopsie" },
    });
  });

  it("infers protocol and default endpoint when not supplied", async () => {
    const env = baseEnv(dir);
    const { context } = makeContext(env);
    await runAiCommand(configureCommand, context);
    const config = await readConfig(env);
    expect(config?.protocol).toBe(expectedProtocol);
    expect(config?.endpoint).toBe(expectedEndpoint);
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
    await expect(runAiCommand({ ...configureCommand, endpoint: "http://api.example.test/v1" }, context)).rejects.toThrow(
      "loopback",
    );
    await expect(runAiCommand({ ...configureCommand, protocol: "bad protocol" }, context)).rejects.toThrow(
      "--protocol must be one of",
    );
    await expect(
      runAiCommand(
        { ...configureCommand, endpoint: "https://api.example.test/v1", headers: { "X-Title": "sk-secret-looking-value" } },
        context,
      ),
    ).rejects.toThrow("must not contain API keys or secret fields");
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

describe("ai test with real catalog adapters", () => {
  it("runs ai test through testProviderConnection with injected fetch", async () => {
    const env = baseEnv(dir, { [providerKeyEnvName(provider.id)]: SECRET });
    await configureForTests(env);
    const calls: CapturedRequest[] = [];
    const { context, cap } = makeContext(env, { fetch: recordingFetch(calls, () => anthropicReply("OK")) });
    const code = await runAiCommand({ kind: "ai", action: "test", json: true }, context);
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.example.test/v1/messages");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].headers["x-api-key"]).toBe(SECRET);
    expect(calls[0].headers["X-Title"]).toBe("Clopsie");
    expect(JSON.stringify(calls[0].body)).toContain("Connection test");

    const output = cap.output();
    expect(output).not.toContain(SECRET);
    const json = JSON.parse(output) as {
      ok: boolean;
      provider: string;
      model: string;
      protocol: string;
      endpoint: string;
      latencyMs: number;
      reply: string;
      responseModel: string;
    };
    expect(json.ok).toBe(true);
    expect(json.provider).toBe(provider.id);
    expect(json.model).toBe(model.id);
    expect(json.protocol).toBe("anthropic-messages");
    expect(json.endpoint).toBe("https://api.example.test/v1/messages");
    expect(typeof json.latencyMs).toBe("number");
    expect(json.reply).toBe("OK");
    expect(json.responseModel).toBe(model.id);
  });

  it("reports connection failures with exit code 1 and redacted errors", async () => {
    const env = baseEnv(dir, { [providerKeyEnvName(provider.id)]: SECRET });
    await configureForTests(env);
    const calls: CapturedRequest[] = [];
    const failingFetch = recordingFetch(calls, () =>
      jsonResponse({ error: { message: `invalid API key ${SECRET}` } }, 401, "Unauthorized"),
    );
    const jsonRun = makeContext(env, { fetch: failingFetch });
    expect(await runAiCommand({ kind: "ai", action: "test", json: true }, jsonRun.context)).toBe(1);
    const output = jsonRun.cap.output();
    expect(output).not.toContain(SECRET);
    const parsed = JSON.parse(output) as { ok: boolean; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain("HTTP 401");
    expect(parsed.error).toContain("authentication failed");

    const textRun = makeContext(env, { fetch: failingFetch });
    expect(await runAiCommand({ kind: "ai", action: "test", json: false }, textRun.context)).toBe(1);
    expect(textRun.cap.output()).toContain("Connection test failed");
    expect(textRun.cap.output()).not.toContain(SECRET);
    expect(calls).toHaveLength(2);
  });

  it("uses a hidden prompt fallback when no env key is present", async () => {
    const env = baseEnv(dir);
    await configureForTests(env);
    const calls: CapturedRequest[] = [];
    let promptProvider = "";
    let promptEnv = "";
    const { context, cap } = makeContext(env, {
      fetch: recordingFetch(calls),
      promptSecret: async (id: string, envName: string) => {
        promptProvider = id;
        promptEnv = envName;
        return SECRET;
      },
    });
    expect(await runAiCommand({ kind: "ai", action: "test", json: false }, context)).toBe(0);
    expect(promptProvider).toBe(provider.id);
    expect(promptEnv).toBe(providerKeyEnvName(provider.id));
    expect(calls[0].headers["x-api-key"]).toBe(SECRET);
    expect(cap.output()).toContain("Connection test passed");
    expect(cap.output()).not.toContain(SECRET);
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
});

describe("ai analyze with real catalog adapters", () => {
  it("sends visible .txt content through analyzeInput with injected fetch", async () => {
    const env = baseEnv(dir, { [providerKeyEnvName(provider.id)]: SECRET });
    await configureForTests(env);
    const inputPath = join(dir, "note.txt");
    const content = "visible recording notes";
    await writeFile(inputPath, content);
    const calls: CapturedRequest[] = [];
    const { context, cap } = makeContext(env, {
      fetch: recordingFetch(calls, () => anthropicReply("Summary of notes")),
    });
    expect(await runAiCommand({ kind: "ai", action: "analyze", file: inputPath, json: true }, context)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.example.test/v1/messages");
    expect(calls[0].headers["x-api-key"]).toBe(SECRET);
    const bodyText = JSON.stringify(calls[0].body);
    expect(bodyText).toContain(content);
    expect(bodyText).toContain('<clopsie-input kind=\\"text\\">');

    const output = cap.output();
    expect(output).not.toContain(SECRET);
    const json = JSON.parse(output) as {
      ok: boolean;
      provider: string;
      model: string;
      filename: string;
      protocol: string;
      inputKind: string;
      inputCharacters: number;
      text: string;
      responseModel: string;
    };
    expect(json.ok).toBe(true);
    expect(json.provider).toBe(provider.id);
    expect(json.model).toBe(model.id);
    expect(json.filename).toBe("note.txt");
    expect(json.protocol).toBe("anthropic-messages");
    expect(json.inputKind).toBe("text");
    expect(json.inputCharacters).toBe(content.length);
    expect(json.text).toBe("Summary of notes");
    expect(json.responseModel).toBe(model.id);
  });

  it("sends .arec JSON files as arec-metadata and never reads video", async () => {
    const env = baseEnv(dir, { [providerKeyEnvName(provider.id)]: SECRET });
    await configureForTests(env);
    const arecPath = join(dir, "recording.arec");
    await writeFile(
      arecPath,
      JSON.stringify({
        metadata: { title: "Demo recording", recording_id: "rec-1", duration_ms: 2500 },
        status: { stage: "ready", message: "Ready" },
        transcript: { segments: [{ start_ms: 0, text: "hello from transcript" }] },
      }),
    );
    const calls: CapturedRequest[] = [];
    const { context, cap } = makeContext(env, {
      fetch: recordingFetch(calls, () => anthropicReply("AREC summary")),
    });
    expect(await runAiCommand({ kind: "ai", action: "analyze", file: arecPath, json: true }, context)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers["x-api-key"]).toBe(SECRET);
    const bodyText = JSON.stringify(calls[0].body);
    expect(bodyText).toContain("Demo recording");
    expect(bodyText).toContain("hello from transcript");
    expect(bodyText).toContain("arec-metadata");

    const json = JSON.parse(cap.output()) as { inputKind: string; text: string; filename: string };
    expect(json.inputKind).toBe("arec-metadata");
    expect(json.text).toBe("AREC summary");
    expect(json.filename).toBe("recording.arec");
    expect(cap.output()).not.toContain(SECRET);
  });

  it("rejects non-JSON AREC, binary inputs, video paths, and missing files before fetch", async () => {
    const env = baseEnv(dir, { CLOPSIE_API_KEY: SECRET });
    await configureForTests(env);
    const calls: CapturedRequest[] = [];
    const context = makeContext(env, { fetch: recordingFetch(calls) }).context;

    const badArec = join(dir, "bad.arec");
    await writeFile(badArec, "# not json metadata");
    await expect(
      runAiCommand({ kind: "ai", action: "analyze", file: badArec, json: false }, context),
    ).rejects.toThrow("AREC JSON metadata");

    const binaryArec = join(dir, "binary.arec");
    await writeFile(binaryArec, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]));
    await expect(
      runAiCommand({ kind: "ai", action: "analyze", file: binaryArec, json: false }, context),
    ).rejects.toThrow("binary or video-like");

    const binaryText = join(dir, "binary.txt");
    await writeFile(binaryText, Buffer.from([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0x77, 0x6f, 0x72, 0x6c, 0x64]));
    await expect(
      runAiCommand({ kind: "ai", action: "analyze", file: binaryText, json: false }, context),
    ).rejects.toThrow("binary or video-like");

    const videoMetadata = join(dir, "video-ref.arec");
    await writeFile(videoMetadata, JSON.stringify({ title: "Clip", videoPath: "recording.mp4" }));
    await expect(
      runAiCommand({ kind: "ai", action: "analyze", file: videoMetadata, json: false }, context),
    ).rejects.toThrow("MP4/video file paths are not accepted");

    await expect(
      runAiCommand({ kind: "ai", action: "analyze", file: join(dir, "clip.mp4"), json: false }, context),
    ).rejects.toThrow("only .arec or .txt");

    await expect(
      runAiCommand({ kind: "ai", action: "analyze", file: join(dir, "missing.txt"), json: false }, context),
    ).rejects.toThrow("could not read analysis input");
    expect(calls).toHaveLength(0);
  });

  it("redacts provider errors from analyzeInput", async () => {
    const env = baseEnv(dir, { [providerKeyEnvName(provider.id)]: SECRET });
    await configureForTests(env);
    const inputPath = join(dir, "note.txt");
    await writeFile(inputPath, "visible notes");
    const calls: CapturedRequest[] = [];
    const failingFetch = recordingFetch(calls, () =>
      jsonResponse({ error: { message: `server error with ${SECRET}` } }, 500, "Internal Server Error"),
    );
    const { context } = makeContext(env, { fetch: failingFetch });
    const error = await runAiCommand(
      { kind: "ai", action: "analyze", file: inputPath, json: false },
      context,
    ).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("HTTP 500");
    expect((error as Error).message).not.toContain(SECRET);
    expect(calls).toHaveLength(1);
  });
});
