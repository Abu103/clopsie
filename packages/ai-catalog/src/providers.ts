import { ProviderError } from "./errors.js";
import {
  fetchWithRedirectLimit,
  isLoopbackHostname,
  MAX_HTTP_REDIRECTS,
  readResponseTextLimited,
  type FetchLike,
  type FetchLikeInit,
  type FetchLikeResponse,
} from "./http.js";
import {
  assertNoSecretsInConfig,
  redactHeaders,
  redactText,
  redactUrl,
  resolveSecret,
  type SecretProvider,
} from "./secrets.js";

export const PROVIDER_PROTOCOLS = [
  "openai-chat-completions",
  "anthropic-messages",
  "google-gemini-generate-content",
] as const;

export type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number];
export type MaxTokensField = "max_tokens" | "max_completion_tokens";
export type { FetchLike, FetchLikeInit, FetchLikeResponse };
export { isLoopbackHostname, MAX_HTTP_REDIRECTS };

export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 600_000;
export const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";

/** Editable provider connection settings. Never contains an API key value. */
export interface ProviderConfig {
  protocol: ProviderProtocol;
  /** Base endpoint or full endpoint URL, editable by the host/user. */
  endpoint: string;
  model: string;
  /** Name of a secret in the host SecretProvider, never the secret itself. */
  secretRef?: string;
  /** Extra non-secret headers; auth headers are rejected and added by adapters. */
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxOutputTokens?: number;
  temperature?: number;
  /** OpenAI-compatible token limit field. Defaults to `max_tokens`. */
  maxTokensField?: MaxTokensField;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ProviderUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface ParsedProviderResponse {
  text: string;
  model?: string;
  usage?: ProviderUsage;
  finishReason?: string;
}

export interface ProviderResponse {
  protocol: ProviderProtocol;
  model: string;
  text: string;
  usage?: ProviderUsage;
  finishReason?: string;
}

export interface ProviderCompletionRequest {
  messages: ChatMessage[];
  maxOutputTokens?: number;
  temperature?: number;
}

export interface ProviderHttpRequest {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
}

export interface ProviderRequestExecutionOptions {
  secretProvider?: SecretProvider;
  fetch?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ConnectionTestOptions extends ProviderRequestExecutionOptions {
  maxOutputTokens?: number;
}

export interface ConnectionTestResult {
  ok: true;
  protocol: ProviderProtocol;
  model: string;
  endpoint: string;
  latencyMs: number;
  reply: string;
  responseModel: string;
  usage?: ProviderUsage;
  finishReason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function requireNonEmptyString(value: unknown, context: string, code = "invalid-config"): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProviderError(`${context} must be a non-empty string`, { code });
  }
  return value.trim();
}

function validateProviderUrlPolicy(url: URL, raw: string, label: string): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ProviderError(`${label} must use http or https`, { code: "invalid-url" });
  }
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    throw new ProviderError(
      `${label} must use https; plain http is only allowed for loopback hosts (localhost, 127.0.0.1, ::1)`,
      { code: "invalid-url" },
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new ProviderError(`${label} must not contain credentials`, {
      code: "config-secret-not-allowed",
    });
  }
  if (/[?&](?:key|api_key|apikey|access_token|token|auth)=/i.test(raw)) {
    throw new ProviderError(`${label} must not contain API keys in query parameters`, {
      code: "config-secret-not-allowed",
    });
  }
  if (/\{(?:apiKey|key|token|secret)\}/i.test(raw)) {
    throw new ProviderError(`${label} must not use secret placeholders`, {
      code: "config-secret-not-allowed",
    });
  }
}

function parseEndpointUrl(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new ProviderError("provider config endpoint must be a valid HTTP or HTTPS URL", {
      code: "invalid-url",
    });
  }
  validateProviderUrlPolicy(url, endpoint, "provider config endpoint");
  return url;
}

function validateHeaderName(name: string): void {
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) {
    throw new ProviderError(`provider config header name "${name}" is invalid`, { code: "invalid-config" });
  }
}

function validateHeaderValue(value: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new ProviderError("provider config header values must not contain control characters", {
      code: "invalid-config",
    });
  }
}

function validatePositiveInteger(value: unknown, context: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0 || value > max) {
    throw new ProviderError(`${context} must be an integer between 1 and ${max}`, { code: "invalid-config" });
  }
  return value;
}

/** Validate untrusted provider config and return a normalized copy. */
export function validateProviderConfig(input: unknown): ProviderConfig {
  if (!isRecord(input)) {
    throw new ProviderError("provider config must be an object", { code: "invalid-config" });
  }
  assertNoSecretsInConfig(input, "provider config");

  const rawProtocol = input.protocol;
  if (typeof rawProtocol !== "string" || !(PROVIDER_PROTOCOLS as readonly string[]).includes(rawProtocol)) {
    throw new ProviderError(
      `unsupported provider protocol "${String(rawProtocol)}"; expected one of ${PROVIDER_PROTOCOLS.join(", ")}`,
      { code: "unsupported-protocol" },
    );
  }
  const protocol = rawProtocol as ProviderProtocol;

  const endpoint = requireNonEmptyString(input.endpoint, "provider config endpoint");
  parseEndpointUrl(endpoint);
  const model = requireNonEmptyString(input.model, "provider config model");

  let secretRef: string | undefined;
  const rawSecretRef = input.secretRef;
  if (rawSecretRef !== undefined) {
    const ref = requireNonEmptyString(rawSecretRef, "provider config secretRef");
    if (!/^[A-Za-z0-9_.:/-]{1,128}$/.test(ref)) {
      throw new ProviderError(
        "provider config secretRef must be a short credential name, not an API key",
        { code: "invalid-config" },
      );
    }
    secretRef = ref;
  }

  let headers: Record<string, string> | undefined;
  const rawHeaders = input.headers;
  if (rawHeaders !== undefined) {
    if (!isRecord(rawHeaders)) {
      throw new ProviderError("provider config headers must be an object of strings", {
        code: "invalid-config",
      });
    }
    const cleaned: Record<string, string> = {};
    for (const [name, rawValue] of Object.entries(rawHeaders)) {
      validateHeaderName(name);
      if (typeof rawValue !== "string" || rawValue.trim() === "") {
        throw new ProviderError(`provider config header "${name}" must be a non-empty string`, {
          code: "invalid-config",
        });
      }
      validateHeaderValue(rawValue);
      cleaned[name] = rawValue.trim();
    }
    headers = cleaned;
  }

  let timeoutMs: number | undefined;
  const rawTimeoutMs = input.timeoutMs;
  if (rawTimeoutMs !== undefined) {
    if (
      typeof rawTimeoutMs !== "number" ||
      !Number.isFinite(rawTimeoutMs) ||
      rawTimeoutMs <= 0 ||
      rawTimeoutMs > MAX_TIMEOUT_MS
    ) {
      throw new ProviderError(`provider config timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`, {
        code: "invalid-config",
      });
    }
    timeoutMs = rawTimeoutMs;
  }

  let maxOutputTokens: number | undefined;
  const rawMaxOutputTokens = input.maxOutputTokens;
  if (rawMaxOutputTokens !== undefined) {
    maxOutputTokens = validatePositiveInteger(rawMaxOutputTokens, "provider config maxOutputTokens", 200_000);
  }

  let temperature: number | undefined;
  const rawTemperature = input.temperature;
  if (rawTemperature !== undefined) {
    if (
      typeof rawTemperature !== "number" ||
      !Number.isFinite(rawTemperature) ||
      rawTemperature < 0 ||
      rawTemperature > 2
    ) {
      throw new ProviderError("provider config temperature must be a number between 0 and 2", {
        code: "invalid-config",
      });
    }
    temperature = rawTemperature;
  }

  let maxTokensField: MaxTokensField | undefined;
  const rawMaxTokensField = input.maxTokensField;
  if (rawMaxTokensField !== undefined) {
    if (rawMaxTokensField !== "max_tokens" && rawMaxTokensField !== "max_completion_tokens") {
      throw new ProviderError('provider config maxTokensField must be "max_tokens" or "max_completion_tokens"', {
        code: "invalid-config",
      });
    }
    maxTokensField = rawMaxTokensField;
  }

  return {
    protocol,
    endpoint,
    model,
    ...(secretRef === undefined ? {} : { secretRef }),
    ...(headers === undefined ? {} : { headers }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(maxTokensField === undefined ? {} : { maxTokensField }),
  };
}

function resolveProviderUrl(config: ProviderConfig): URL {
  if (config.protocol === "google-gemini-generate-content") {
    const expanded = config.endpoint.split("{model}").join(encodeURIComponent(config.model));
    const url = parseEndpointUrl(expanded);
    if (expanded.includes(":generateContent")) return url;
    const path = url.pathname.replace(/\/+$/, "");
    const encodedModel = encodeURIComponent(config.model);
    if (path === "") {
      url.pathname = `/v1beta/models/${encodedModel}:generateContent`;
    } else if (/\/models\/[^/]+$/.test(path)) {
      url.pathname = `${path}:generateContent`;
    } else if (path.endsWith("/models")) {
      url.pathname = `${path}/${encodedModel}:generateContent`;
    } else if (path.endsWith("/v1beta") || path.endsWith("/v1")) {
      url.pathname = `${path}/models/${encodedModel}:generateContent`;
    } else {
      url.pathname = `${path}/v1beta/models/${encodedModel}:generateContent`;
    }
    return url;
  }

  const url = parseEndpointUrl(config.endpoint);
  const path = url.pathname.replace(/\/+$/, "");
  if (config.protocol === "openai-chat-completions") {
    if (path.endsWith("/chat/completions")) {
      // Already a full endpoint.
    } else if (path === "") {
      url.pathname = "/v1/chat/completions";
    } else {
      url.pathname = `${path}/chat/completions`;
    }
    return url;
  }

  if (path.endsWith("/messages")) {
    // Already a full Messages endpoint.
  } else if (path === "") {
    url.pathname = "/v1/messages";
  } else if (path.endsWith("/v1")) {
    url.pathname = `${path}/messages`;
  } else {
    url.pathname = `${path}/v1/messages`;
  }
  return url;
}

/** Build the effective endpoint URL for an editable provider config. */
export function buildProviderUrl(config: ProviderConfig): string {
  return resolveProviderUrl(validateProviderConfig(config)).toString();
}

/**
 * Suggest a protocol from a models.dev catalog provider entry. The user can
 * always override the protocol, endpoint, model, and headers.
 */
export function inferProviderProtocol(input: { id?: string; npm?: string }): ProviderProtocol {
  const id = (input.id ?? "").trim().toLowerCase();
  const npm = (input.npm ?? "").trim().toLowerCase();
  if (npm.includes("anthropic") || id === "anthropic") return "anthropic-messages";
  if (npm.includes("google") || id === "google" || id === "gemini") {
    return "google-gemini-generate-content";
  }
  return "openai-chat-completions";
}

function buildHeaders(config: ProviderConfig, apiKey: string | undefined): Record<string, string> {
  const entries = new Map<string, [string, string]>();
  const set = (name: string, value: string): void => {
    entries.set(name.toLowerCase(), [name, value]);
  };
  set("Content-Type", "application/json");
  set("Accept", "application/json");
  for (const [name, value] of Object.entries(config.headers ?? {})) set(name, value);
  if (config.protocol === "anthropic-messages" && !entries.has("anthropic-version")) {
    set("anthropic-version", DEFAULT_ANTHROPIC_VERSION);
  }
  if (apiKey !== undefined) {
    if (config.protocol === "openai-chat-completions") set("Authorization", `Bearer ${apiKey}`);
    else if (config.protocol === "anthropic-messages") set("x-api-key", apiKey);
    else set("x-goog-api-key", apiKey);
  }
  return Object.fromEntries([...entries.values()]);
}

function validateMessages(messages: unknown): ChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ProviderError("provider request must include at least one message", {
      code: "invalid-config",
    });
  }
  return messages.map((raw, index) => {
    if (!isRecord(raw)) {
      throw new ProviderError(`provider request message[${index}] must be an object`, {
        code: "invalid-config",
      });
    }
    const role = raw.role;
    if (role !== "system" && role !== "user" && role !== "assistant") {
      throw new ProviderError(
        `provider request message[${index}].role must be system, user, or assistant`,
        { code: "invalid-config" },
      );
    }
    if (typeof raw.content !== "string" || raw.content.trim() === "") {
      throw new ProviderError(`provider request message[${index}].content must be a non-empty string`, {
        code: "invalid-config",
      });
    }
    return { role, content: raw.content };
  });
}

/**
 * Pure request builder for all three protocols. Pass the resolved API key (not
 * a config field); the returned request is only for direct fetch use and must
 * not be logged raw. Use `redactHttpRequest` for diagnostics.
 */
export function buildProviderRequest(
  configInput: ProviderConfig,
  request: ProviderCompletionRequest,
  apiKey?: string,
): ProviderHttpRequest {
  const config = validateProviderConfig(configInput);
  let key: string | undefined;
  if (apiKey !== undefined) {
    if (typeof apiKey !== "string" || apiKey.trim() === "") {
      throw new ProviderError("API key must be a non-empty string", { code: "missing-credential" });
    }
    key = apiKey.trim();
  }
  if (config.secretRef !== undefined && key === undefined) {
    throw new ProviderError(
      `credential "${config.secretRef}" was not resolved; pass the resolved secret to buildProviderRequest or use executeProviderRequest`,
      { code: "missing-credential" },
    );
  }

  const messages = validateMessages(request.messages);
  const maxTokens = request.maxOutputTokens ?? config.maxOutputTokens;
  if (maxTokens !== undefined) {
    validatePositiveInteger(maxTokens, "request maxOutputTokens", 200_000);
  }
  const temperature = request.temperature ?? config.temperature;
  if (temperature !== undefined) {
    if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
      throw new ProviderError("request temperature must be a number between 0 and 2", {
        code: "invalid-config",
      });
    }
  }

  const url = resolveProviderUrl(config);
  const headers = buildHeaders(config, key);
  let body: Record<string, unknown>;

  if (config.protocol === "openai-chat-completions") {
    body = {
      model: config.model,
      messages: messages.map((message) => ({ role: message.role, content: message.content })),
    };
    if (maxTokens !== undefined) body[config.maxTokensField ?? "max_tokens"] = maxTokens;
    if (temperature !== undefined) body.temperature = temperature;
  } else if (config.protocol === "anthropic-messages") {
    const system = messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n");
    const conversation = messages
      .filter((message) => message.role !== "system")
      .map((message) => ({ role: message.role, content: message.content }));
    if (conversation.length === 0) {
      throw new ProviderError(
        "Anthropic messages request requires at least one user or assistant message",
        { code: "invalid-config" },
      );
    }
    body = {
      model: config.model,
      max_tokens: maxTokens ?? 1024,
      messages: conversation,
    };
    if (system !== "") body.system = system;
    if (temperature !== undefined) body.temperature = temperature;
  } else {
    const systemParts: string[] = [];
    const contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];
    for (const message of messages) {
      if (message.role === "system") {
        systemParts.push(message.content);
      } else {
        contents.push({
          role: message.role === "assistant" ? "model" : "user",
          parts: [{ text: message.content }],
        });
      }
    }
    if (contents.length === 0) {
      throw new ProviderError(
        "Gemini generateContent request requires at least one user or assistant message",
        { code: "invalid-config" },
      );
    }
    body = { contents };
    if (systemParts.length > 0) {
      body.systemInstruction = { parts: systemParts.map((text) => ({ text })) };
    }
    const generationConfig: Record<string, unknown> = {};
    if (temperature !== undefined) generationConfig.temperature = temperature;
    if (maxTokens !== undefined) generationConfig.maxOutputTokens = maxTokens;
    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;
  }

  return {
    url: url.toString(),
    method: "POST",
    headers,
    body: JSON.stringify(body),
  };
}

/** Redacted request view suitable for diagnostics or logs. */
export function redactHttpRequest(request: ProviderHttpRequest): {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
} {
  return {
    url: redactUrl(request.url),
    method: request.method,
    headers: redactHeaders(request.headers),
    body: redactText(request.body),
  };
}

function invalidResponse(protocol: ProviderProtocol, detail: string): ProviderError {
  return new ProviderError(`${protocol} response is invalid: ${detail}`, {
    code: "invalid-response",
    provider: protocol,
  });
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function usageFrom(input: unknown, output: unknown, total?: unknown): ProviderUsage | undefined {
  const usage: ProviderUsage = {};
  const inputTokens = numberValue(input);
  const outputTokens = numberValue(output);
  const totalTokens = numberValue(total);
  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  if (totalTokens !== undefined) usage.totalTokens = totalTokens;
  else if (inputTokens !== undefined && outputTokens !== undefined) usage.totalTokens = inputTokens + outputTokens;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

export function parseOpenAiChatResponse(payload: unknown): ParsedProviderResponse {
  const protocol: ProviderProtocol = "openai-chat-completions";
  if (!isRecord(payload)) throw invalidResponse(protocol, "expected a JSON object");
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) throw invalidResponse(protocol, "missing choices");
  const choice = choices[0];
  if (!isRecord(choice)) throw invalidResponse(protocol, "choice must be an object");
  const message = choice.message;
  if (!isRecord(message)) throw invalidResponse(protocol, "missing choice.message");
  let text = "";
  const content = message.content;
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const pieces: string[] = [];
    for (const part of content) {
      if (typeof part === "string") pieces.push(part);
      else if (
        isRecord(part) &&
        (part.type === undefined || part.type === "text" || part.type === "output_text") &&
        typeof part.text === "string"
      ) {
        pieces.push(part.text);
      }
    }
    text = pieces.join("");
  } else {
    throw invalidResponse(protocol, "missing text content");
  }
  if (text.trim() === "") throw invalidResponse(protocol, "empty text content");
  const result: ParsedProviderResponse = { text };
  if (typeof payload.model === "string" && payload.model.trim() !== "") result.model = payload.model;
  if (isRecord(payload.usage)) {
    const usage = usageFrom(payload.usage.prompt_tokens, payload.usage.completion_tokens, payload.usage.total_tokens);
    if (usage) result.usage = usage;
  }
  if (typeof choice.finish_reason === "string" && choice.finish_reason !== "") {
    result.finishReason = choice.finish_reason;
  }
  return result;
}

export function parseAnthropicMessagesResponse(payload: unknown): ParsedProviderResponse {
  const protocol: ProviderProtocol = "anthropic-messages";
  if (!isRecord(payload)) throw invalidResponse(protocol, "expected a JSON object");
  const content = payload.content;
  if (!Array.isArray(content)) throw invalidResponse(protocol, "missing content blocks");
  const pieces: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      pieces.push(block.text);
    }
  }
  const text = pieces.join("");
  if (text.trim() === "") throw invalidResponse(protocol, "empty text content");
  const result: ParsedProviderResponse = { text };
  if (typeof payload.model === "string" && payload.model.trim() !== "") result.model = payload.model;
  if (isRecord(payload.usage)) {
    const usage = usageFrom(payload.usage.input_tokens, payload.usage.output_tokens);
    if (usage) result.usage = usage;
  }
  if (typeof payload.stop_reason === "string" && payload.stop_reason !== "") {
    result.finishReason = payload.stop_reason;
  }
  return result;
}

export function parseGeminiGenerateContentResponse(payload: unknown): ParsedProviderResponse {
  const protocol: ProviderProtocol = "google-gemini-generate-content";
  if (!isRecord(payload)) throw invalidResponse(protocol, "expected a JSON object");
  const candidates = payload.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) throw invalidResponse(protocol, "missing candidates");
  const candidate = candidates[0];
  if (!isRecord(candidate)) throw invalidResponse(protocol, "candidate must be an object");
  const content = candidate.content;
  if (!isRecord(content)) throw invalidResponse(protocol, "missing candidate.content");
  const parts = content.parts;
  if (!Array.isArray(parts)) throw invalidResponse(protocol, "missing candidate.content.parts");
  const pieces: string[] = [];
  for (const part of parts) {
    if (isRecord(part) && part.thought !== true && typeof part.text === "string") {
      pieces.push(part.text);
    }
  }
  const text = pieces.join("");
  if (text.trim() === "") throw invalidResponse(protocol, "empty text content");
  const result: ParsedProviderResponse = { text };
  if (typeof payload.modelVersion === "string" && payload.modelVersion.trim() !== "") {
    result.model = payload.modelVersion;
  } else if (typeof payload.model === "string" && payload.model.trim() !== "") {
    result.model = payload.model;
  }
  if (isRecord(payload.usageMetadata)) {
    const usage = usageFrom(
      payload.usageMetadata.promptTokenCount,
      payload.usageMetadata.candidatesTokenCount,
      payload.usageMetadata.totalTokenCount,
    );
    if (usage) result.usage = usage;
  }
  if (typeof candidate.finishReason === "string" && candidate.finishReason !== "") {
    result.finishReason = candidate.finishReason;
  }
  return result;
}

export function parseProviderResponse(protocol: ProviderProtocol, payload: unknown): ParsedProviderResponse {
  switch (protocol) {
    case "openai-chat-completions":
      return parseOpenAiChatResponse(payload);
    case "anthropic-messages":
      return parseAnthropicMessagesResponse(payload);
    case "google-gemini-generate-content":
      return parseGeminiGenerateContentResponse(payload);
    default:
      throw new ProviderError(`unsupported provider protocol "${String(protocol)}"`, {
        code: "unsupported-protocol",
      });
  }
}

export function resolveTimeoutMs(
  timeoutMs?: number,
  config?: Pick<ProviderConfig, "timeoutMs">,
): number {
  const value = timeoutMs ?? config?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_TIMEOUT_MS) {
    throw new ProviderError(`timeoutMs must be a number between 1 and ${MAX_TIMEOUT_MS}`, {
      code: "invalid-config",
    });
  }
  return value;
}

function resolveFetch(fetchImpl?: FetchLike): FetchLike {
  if (fetchImpl) return fetchImpl;
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  if (typeof candidate === "function") return candidate as FetchLike;
  throw new ProviderError("no fetch implementation is available; inject fetch in the options", {
    code: "network-error",
  });
}

interface TimedResponse {
  response: FetchLikeResponse;
  text: string;
}

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  protocol: ProviderProtocol,
  request: ProviderHttpRequest,
  timeoutMs: number,
  externalSignal: AbortSignal | undefined,
  apiKey: string | undefined,
): Promise<TimedResponse> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelledError = new ProviderError("provider request was cancelled", {
    code: "aborted",
    provider: protocol,
  });
  let rejectOnExternalAbort: ((error: ProviderError) => void) | undefined;
  const abortPromise = externalSignal
    ? new Promise<never>((_resolve, reject) => {
        rejectOnExternalAbort = reject;
      })
    : null;
  const onExternalAbort = (): void => {
    controller.abort();
    rejectOnExternalAbort?.(cancelledError);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw cancelledError;
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timeoutError = new ProviderError(`provider request timed out after ${timeoutMs} ms`, {
    code: "timeout",
    provider: protocol,
    retryable: true,
  });
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(timeoutError);
    }, timeoutMs);
  });
  const secrets = apiKey ? [apiKey] : [];
  try {
    const work = (async (): Promise<TimedResponse> => {
      const { response } = await fetchWithRedirectLimit(
        fetchImpl,
        request.url,
        {
          method: request.method,
          headers: request.headers,
          body: request.body,
          signal: controller.signal,
        },
        {
          validateUrl: (url) => validateProviderUrlPolicy(url, url.toString(), "provider redirect URL"),
          createError: (code, message) =>
            new ProviderError(message, {
              code: code === "too-many-redirects" ? "too-many-redirects" : "invalid-url",
              provider: protocol,
            }),
        },
      );
      const text = await readResponseTextLimited(response, {
        maxBytes: MAX_PROVIDER_RESPONSE_BYTES,
        signal: controller.signal,
        abort: () => controller.abort(),
        tooLarge: () =>
          new ProviderError(
            `provider response is too large (exceeded maximum ${MAX_PROVIDER_RESPONSE_BYTES} bytes)`,
            { code: "response-too-large", provider: protocol },
          ),
        invalidChunk: () =>
          new ProviderError("provider response is invalid: unsupported streamed body chunk", {
            code: "invalid-response",
            provider: protocol,
          }),
      });
      if (externalSignal?.aborted) throw cancelledError;
      return { response, text };
    })();
    return await Promise.race(
      abortPromise ? [work, timeoutPromise, abortPromise] : [work, timeoutPromise],
    );
  } catch (error) {
    if (timedOut) throw timeoutError;
    if (externalSignal?.aborted) {
      throw new ProviderError("provider request was cancelled", { code: "aborted", provider: protocol });
    }
    if (error instanceof ProviderError) throw error;
    const detail = redactText(errorMessage(error), secrets).slice(0, 300);
    throw new ProviderError(`provider request failed: ${detail}`, {
      code: "network-error",
      provider: protocol,
      retryable: true,
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

function statusHint(status: number): string {
  if (status === 400) return "bad request";
  if (status === 401) return "authentication failed; check the API key";
  if (status === 403) return "access denied";
  if (status === 404) return "endpoint or model not found";
  if (status === 408) return "provider timed out";
  if (status === 429) return "rate limited";
  if (status >= 500) return "provider server error";
  return "request failed";
}

function extractErrorDetail(rawText: string): string | undefined {
  const trimmed = rawText.trim();
  if (trimmed === "") return undefined;
  let detail: string | undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isRecord(parsed)) {
      const errorValue = parsed.error;
      if (typeof errorValue === "string") detail = errorValue;
      else if (isRecord(errorValue) && typeof errorValue.message === "string") detail = errorValue.message;
      else if (typeof parsed.message === "string") detail = parsed.message;
      else if (typeof parsed.detail === "string") detail = parsed.detail;
    }
  } catch {
    detail = trimmed;
  }
  if (detail === undefined) return undefined;
  const collapsed = detail.replace(/\s+/g, " ").trim().slice(0, 300);
  return collapsed === "" ? undefined : collapsed;
}

function createHttpError(
  response: FetchLikeResponse,
  rawText: string,
  protocol: ProviderProtocol,
  apiKey: string | undefined,
): ProviderError {
  const status = response.status;
  const statusText = response.statusText?.trim() ?? "";
  const detail = extractErrorDetail(rawText);
  const secrets = apiKey ? [apiKey] : [];
  const safeDetail = detail ? redactText(detail, secrets) : undefined;
  const label = statusText ? `HTTP ${status} ${statusText}` : `HTTP ${status}`;
  const message = `provider request failed (${label}): ${statusHint(status)}${safeDetail ? `: ${safeDetail}` : ""}`;
  return new ProviderError(redactText(message, secrets), {
    code: "http-error",
    status,
    provider: protocol,
    retryable: status === 408 || status === 429 || status >= 500,
  });
}

/**
 * Resolve the credential through the host SecretProvider, send the request
 * with an explicit timeout, and parse the response. Throws ProviderError with
 * redacted messages only.
 */
export async function executeProviderRequest(
  configInput: ProviderConfig,
  request: ProviderCompletionRequest,
  options: ProviderRequestExecutionOptions = {},
): Promise<ProviderResponse> {
  const config = validateProviderConfig(configInput);
  const apiKey = await resolveSecret(options.secretProvider, config.secretRef);
  const httpRequest = buildProviderRequest(config, request, apiKey);
  const timeoutMs = resolveTimeoutMs(options.timeoutMs, config);
  const fetchImpl = resolveFetch(options.fetch);
  const { response, text: rawText } = await fetchWithTimeout(
    fetchImpl,
    config.protocol,
    httpRequest,
    timeoutMs,
    options.signal,
    apiKey,
  );
  if (!response.ok) throw createHttpError(response, rawText, config.protocol, apiKey);

  let payload: unknown;
  try {
    payload = JSON.parse(rawText);
  } catch {
    throw new ProviderError(`provider returned invalid JSON (HTTP ${response.status})`, {
      code: "invalid-response",
      provider: config.protocol,
      status: response.status,
    });
  }
  const parsed = parseProviderResponse(config.protocol, payload);
  const secrets = apiKey ? [apiKey] : [];
  const redactedText = redactText(parsed.text, secrets);
  const modelSource = parsed.model ?? config.model;
  const redactedModel = redactText(modelSource, secrets) || config.model;
  const finishReason = parsed.finishReason ? redactText(parsed.finishReason, secrets) : undefined;
  return {
    protocol: config.protocol,
    model: redactedModel,
    text: redactedText,
    ...(parsed.usage === undefined ? {} : { usage: parsed.usage }),
    ...(finishReason === undefined ? {} : { finishReason }),
  };
}

/**
 * Explicit connection test using the configured adapter and injected fetch.
 * Never returns API keys or raw request headers.
 */
export async function testProviderConnection(
  configInput: ProviderConfig,
  options: ConnectionTestOptions = {},
): Promise<ConnectionTestResult> {
  const config = validateProviderConfig(configInput);
  const startedAt = Date.now();
  const response = await executeProviderRequest(
    config,
    {
      messages: [{ role: "user", content: "Connection test. Reply with OK." }],
      maxOutputTokens: options.maxOutputTokens ?? 32,
    },
    {
      ...(options.secretProvider === undefined ? {} : { secretProvider: options.secretProvider }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
  return {
    ok: true,
    protocol: response.protocol,
    model: config.model,
    endpoint: redactUrl(buildProviderUrl(config)),
    latencyMs: Math.max(0, Date.now() - startedAt),
    reply: response.text,
    responseModel: response.model,
    ...(response.usage === undefined ? {} : { usage: response.usage }),
    ...(response.finishReason === undefined ? {} : { finishReason: response.finishReason }),
  };
}
