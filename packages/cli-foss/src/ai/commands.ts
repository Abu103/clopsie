import { readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import {
  assertAnalysisInputAllowed,
  type AnalysisInput,
  type AnalysisResult,
  type ConnectionTestResult,
  type FetchLike,
} from "@clopsie/ai-catalog";
import type { AiCommand } from "../args.js";
import {
  analyzeCliInput,
  buildProviderConfig,
  CLI_SECRET_REF,
  resolveProviderEndpoint,
  resolveProviderProtocol,
  testCliProvider,
} from "./adapters.js";
import {
  filterModels,
  filterProviders,
  loadCatalog,
  resolveModel,
  resolveProvider,
  summarizeProvider,
  summarizeProviderDetail,
  type CatalogModel,
  type CatalogProvider,
} from "./catalog.js";
import { configFilePath, parseHeaderArgument, readConfig, writeConfig, type AiConfig } from "./config.js";
import { analysisFormatForPath, ANALYSIS_FORMAT_ERROR } from "./input.js";
import { keyEnvSource, providerKeyEnvName, resolveApiKey, type Env } from "./keys.js";
import { errorMessage, redactHeaders, redactSecrets } from "./redact.js";

export interface AiCommandContext {
  env?: Env;
  platform?: NodeJS.Platform;
  cwd?: string;
  write?: (text: string) => void;
  promptSecret?: (providerId: string, envName: string) => Promise<string>;
  fetch?: FetchLike;
  now?: () => Date;
}

function emit(context: AiCommandContext, text: string): void {
  if (context.write) context.write(text);
  else process.stdout.write(text);
}

function sanitizeConfigureHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const [validName, validValue] = parseHeaderArgument(`${name}=${value}`);
    clean[validName] = validValue;
  }
  return Object.keys(clean).length === 0 ? undefined : clean;
}

async function configuredContext(context: AiCommandContext): Promise<{
  config: AiConfig;
  provider: CatalogProvider;
  model: CatalogModel;
}> {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  const config = await readConfig(env, platform);
  if (!config) {
    throw new Error("AI provider is not configured. Run: clopsie ai configure <provider> --model <id>");
  }
  const catalog = loadCatalog();
  const provider = resolveProvider(catalog, config.provider);
  const model = resolveModel(provider, config.model);
  return { config, provider, model };
}

function keyStatusText(config: AiConfig | null, source: string | null): string {
  if (source) return `available from ${source} (memory only)`;
  if (config) {
    return `not found; set ${providerKeyEnvName(config.provider)} or CLOPSIE_API_KEY, or use an interactive hidden prompt`;
  }
  return "not found; set CLOPSIE_API_KEY_<PROVIDER> or CLOPSIE_API_KEY, or use an interactive hidden prompt";
}

function looksLikeBinaryContent(content: string): boolean {
  if (content.includes("\u0000")) return true;
  const trimmed = content.trimStart();
  if (/^data:(?:video|audio)\//i.test(trimmed)) return true;
  if (/^data:application\/octet-stream/i.test(trimmed)) return true;
  const head = content.slice(0, 32);
  return head.slice(4, 8) === "ftyp" && !/^[\x20-\x7e]+$/.test(head.slice(0, 4));
}

function prepareAnalysisInput(format: "arec" | "text", content: string, filename: string): AnalysisInput {
  if (looksLikeBinaryContent(content)) {
    throw new Error(`${filename} looks binary or video-like; only visible text or AREC JSON metadata is accepted`);
  }
  if (format === "arec") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content) as unknown;
    } catch {
      throw new Error(`${filename} must contain AREC JSON metadata; non-JSON and binary files are rejected`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${filename} must contain an AREC metadata JSON object`);
    }
    return { kind: "arec-metadata", metadata: parsed as Record<string, unknown> };
  }
  if (content.trim() === "") throw new Error(`${filename} does not contain visible text`);
  return { kind: "text", text: content };
}

async function runProviders(command: Extract<AiCommand, { action: "providers" }>, context: AiCommandContext): Promise<number> {
  const providers = filterProviders(loadCatalog(), command.search);
  if (command.json) {
    emit(context, `${JSON.stringify(providers.map(summarizeProvider))}\n`);
  } else {
    for (const provider of providers) {
      emit(context, `${provider.id}\t${provider.name}\t${provider.models.length} models${provider.api ? `\t${provider.api}` : ""}\n`);
    }
  }
  return 0;
}

async function runModels(command: Extract<AiCommand, { action: "models" }>, context: AiCommandContext): Promise<number> {
  const catalog = loadCatalog();
  const provider = resolveProvider(catalog, command.provider);
  const models = filterModels(provider, command.search);
  if (command.json) {
    emit(context, `${JSON.stringify({ provider: summarizeProviderDetail(provider), models })}\n`);
  } else {
    for (const model of models) emit(context, `${model.id}\t${model.name}\n`);
  }
  return 0;
}

async function runConfigure(command: Extract<AiCommand, { action: "configure" }>, context: AiCommandContext): Promise<number> {
  const catalog = loadCatalog();
  const provider = resolveProvider(catalog, command.provider);
  const model = resolveModel(provider, command.model);
  const protocol = resolveProviderProtocol(provider, command.protocol);
  const endpoint = resolveProviderEndpoint(provider, protocol, command.endpoint);
  const headers = sanitizeConfigureHeaders(command.headers);
  const normalized = buildProviderConfig(
    provider,
    {
      provider: provider.id,
      model: model.id,
      protocol,
      endpoint,
      ...(headers === undefined ? {} : { headers }),
    },
    CLI_SECRET_REF,
  );
  const config: AiConfig = {
    provider: provider.id,
    model: normalized.model,
    protocol: normalized.protocol,
    endpoint: normalized.endpoint,
    ...(normalized.headers === undefined ? {} : { headers: normalized.headers }),
    updatedAt: (context.now?.() ?? new Date()).toISOString(),
  };
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  const path = await writeConfig(config, env, platform);
  emit(context, `Configured ${provider.id}/${model.id} (${normalized.protocol}) in ${path}\n`);
  emit(
    context,
    `API keys are read from ${providerKeyEnvName(provider.id)} or CLOPSIE_API_KEY, or a hidden prompt at run time, and are never stored in config.\n`,
  );
  return 0;
}

async function runStatus(command: Extract<AiCommand, { action: "status" }>, context: AiCommandContext): Promise<number> {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  const config = await readConfig(env, platform);
  const configPath = configFilePath(env, platform);
  const source = keyEnvSource(env, config?.provider);
  const redactedHeaders: Record<string, string> = config?.headers ? redactHeaders(config.headers) : {};
  const redactedEndpoint = config?.endpoint ? redactSecrets(config.endpoint) : null;
  if (command.json) {
    const payload = {
      configured: config !== null,
      configPath,
      provider: config?.provider ?? null,
      model: config?.model ?? null,
      endpoint: redactedEndpoint,
      protocol: config?.protocol ?? null,
      headers: redactedHeaders,
      apiKey: {
        available: source !== null,
        source,
        providerEnv: config ? providerKeyEnvName(config.provider) : null,
        genericEnv: "CLOPSIE_API_KEY",
      },
    };
    emit(context, `${JSON.stringify(payload)}\n`);
    return 0;
  }

  emit(context, `Config: ${configPath}\n`);
  if (!config) {
    emit(context, "AI provider: not configured\n");
    emit(context, "Run: clopsie ai configure <provider> --model <id>\n");
    emit(context, `API key: ${keyStatusText(null, source)}\n`);
    return 0;
  }
  emit(context, `AI provider: ${config.provider}\n`);
  emit(context, `Model: ${config.model}\n`);
  emit(context, `Endpoint: ${redactedEndpoint ?? "(provider default)"}\n`);
  emit(context, `Protocol: ${config.protocol ?? "(auto)"}\n`);
  const headerEntries = Object.entries(redactedHeaders).map(([name, value]) => `${name}=${value}`);
  emit(context, `Headers: ${headerEntries.length > 0 ? headerEntries.join(", ") : "(none)"}\n`);
  emit(context, `API key: ${keyStatusText(config, source)}\n`);
  return 0;
}

async function runTest(command: Extract<AiCommand, { action: "test" }>, context: AiCommandContext): Promise<number> {
  const { config, provider, model } = await configuredContext(context);
  const env = context.env ?? process.env;
  const key = await resolveApiKey(provider.id, { env, promptSecret: context.promptSecret });
  let result: ConnectionTestResult;
  try {
    result = await testCliProvider(provider, config, key.value, { fetch: context.fetch });
  } catch (error) {
    const message = redactSecrets(errorMessage(error), [key.value]);
    if (command.json) {
      emit(context, `${JSON.stringify({ ok: false, provider: provider.id, model: model.id, error: message })}\n`);
    } else {
      emit(context, `Connection test failed for ${provider.id}/${model.id}: ${message}\n`);
    }
    return 1;
  }

  const reply = redactSecrets(result.reply, [key.value]);
  const endpoint = redactSecrets(result.endpoint, [key.value]);
  const responseModel = redactSecrets(result.responseModel, [key.value]);
  const finishReason = result.finishReason === undefined ? undefined : redactSecrets(result.finishReason, [key.value]);
  const payload = {
    ok: result.ok,
    provider: provider.id,
    model: model.id,
    protocol: result.protocol,
    endpoint,
    latencyMs: result.latencyMs,
    reply,
    responseModel,
    ...(result.usage === undefined ? {} : { usage: result.usage }),
    ...(finishReason === undefined ? {} : { finishReason }),
  };
  if (command.json) {
    emit(context, `${JSON.stringify(payload)}\n`);
  } else {
    emit(context, `Connection test passed for ${provider.id}/${model.id}: ${reply}\n`);
  }
  return 0;
}

async function runAnalyze(command: Extract<AiCommand, { action: "analyze" }>, context: AiCommandContext): Promise<number> {
  const format = analysisFormatForPath(command.file);
  if (!format) throw new Error(ANALYSIS_FORMAT_ERROR);
  const inputPath = resolve(context.cwd ?? process.cwd(), command.file);
  let content: string;
  try {
    content = await readFile(inputPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new Error(`could not read analysis input ${command.file}: ${code ?? "read failed"}`);
  }
  const input = prepareAnalysisInput(format, content, command.file);
  assertAnalysisInputAllowed(input);
  const { config, provider, model } = await configuredContext(context);
  const env = context.env ?? process.env;
  const key = await resolveApiKey(provider.id, { env, promptSecret: context.promptSecret });
  let result: AnalysisResult;
  try {
    result = await analyzeCliInput(provider, config, key.value, input, { fetch: context.fetch });
  } catch (error) {
    throw new Error(redactSecrets(errorMessage(error), [key.value]));
  }
  const text = redactSecrets(result.text, [key.value]);
  const responseModel = redactSecrets(result.model, [key.value]);
  const finishReason = result.finishReason === undefined ? undefined : redactSecrets(result.finishReason, [key.value]);
  const payload = {
    ok: true,
    provider: provider.id,
    model: model.id,
    filename: basename(inputPath),
    protocol: result.protocol,
    inputKind: result.inputKind,
    inputCharacters: result.inputCharacters,
    text,
    responseModel,
    ...(result.usage === undefined ? {} : { usage: result.usage }),
    ...(finishReason === undefined ? {} : { finishReason }),
  };
  if (command.json) {
    emit(context, `${JSON.stringify(payload)}\n`);
  } else {
    emit(context, text.endsWith("\n") ? text : `${text}\n`);
  }
  return 0;
}

export async function runAiCommand(command: AiCommand, context: AiCommandContext = {}): Promise<number> {
  switch (command.action) {
    case "providers":
      return runProviders(command, context);
    case "models":
      return runModels(command, context);
    case "configure":
      return runConfigure(command, context);
    case "status":
      return runStatus(command, context);
    case "test":
      return runTest(command, context);
    case "analyze":
      return runAnalyze(command, context);
  }
  throw new Error("unknown ai action");
}
