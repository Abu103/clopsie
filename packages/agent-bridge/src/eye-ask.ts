/** Local Eye question answering: built-in extractive provider and optional loopback model. */

import { BridgeError } from "./errors.js";
import { EYE_ASK_MAX_ANSWER_CHARS, type EyeNodeSummary, type EyeState } from "./eye-types.js";

export interface EyeAskInput {
  question: string;
  state: EyeState;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface EyeAskProvider {
  readonly name: string;
  readonly model?: string;
  ask(input: EyeAskInput): Promise<string> | string;
}

const STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "is",
  "are",
  "was",
  "were",
  "on",
  "in",
  "at",
  "to",
  "of",
  "for",
  "and",
  "or",
  "what",
  "which",
  "where",
  "who",
  "how",
  "does",
  "do",
  "can",
  "you",
  "me",
  "my",
  "this",
  "that",
  "it",
  "be",
  "with",
]);

function describeNode(node: EyeNodeSummary): string {
  const label = node.label?.trim() ?? "";
  const text = node.text?.trim() ?? "";
  let name = "";
  if (label.length > 0) name = `"${label}"`;
  if (text.length > 0 && text !== label) name += `${name.length > 0 ? " " : ""}text "${text}"`;
  const flags = node.flags.length > 0 ? ` [${node.flags.join(",")}]` : "";
  return `${node.ref} ${node.role}${name.length > 0 ? ` ${name}` : ""} @${node.bounds.join(",")}${flags}`;
}

export function compactEyeStateText(state: EyeState, maxChars = 12_000): string {
  const lines: string[] = [];
  lines.push(`app: ${state.app.package}${state.app.title !== null ? ` (${state.app.title})` : ""}`);
  lines.push(`screen: ${state.screen.width}x${state.screen.height}`);
  lines.push(`seq: ${state.seq} revision: ${state.revision}`);
  lines.push(`focused: ${state.focused !== null ? describeNode(state.focused) : "none"}`);
  lines.push(`interactive (${state.interactive.length}):`);
  for (const node of state.interactive) lines.push(`  - ${describeNode(node)}`);
  lines.push(`visible text: ${state.visibleText.length > 0 ? state.visibleText.join(" | ") : "(none)"}`);
  lines.push(`ocr text: ${state.ocrText.length > 0 ? state.ocrText.join(" | ") : "(none)"}`);
  let output = lines.join("\n");
  if (output.length > maxChars) output = `${output.slice(0, maxChars)}\n... (state text truncated)`;
  return output;
}

function stateSummary(state: EyeState): string {
  const focused = state.focused !== null ? describeNode(state.focused) : "none";
  const interactive = state.interactive
    .slice(0, 6)
    .map((node) => node.ref)
    .join(", ");
  const text = state.visibleText.slice(0, 8).join(" | ");
  const ocr = state.ocrText.slice(0, 4).join(" | ");
  return [
    `App ${state.app.package}${state.app.title !== null ? ` (${state.app.title})` : ""} on ${state.screen.width}x${state.screen.height}.`,
    `Focused: ${focused}.`,
    `Interactive (${state.interactive.length}): ${interactive.length > 0 ? interactive : "none"}.`,
    text.length > 0 ? `Visible text: ${text}.` : "No visible text.",
    ocr.length > 0 ? `OCR: ${ocr}.` : "",
  ]
    .filter((part) => part.length > 0)
    .join(" ");
}

function clipAnswer(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "I could not find an answer in the current screen state.";
  return trimmed.length > EYE_ASK_MAX_ANSWER_CHARS
    ? trimmed.slice(0, EYE_ASK_MAX_ANSWER_CHARS)
    : trimmed;
}

/**
 * Deterministic local question answering over the materialized state. No
 * network or model runtime is required; answers cite stable refs.
 */
export class LocalExtractiveAskProvider implements EyeAskProvider {
  readonly name = "local-extractive";
  readonly model = "extractive-v1";

  ask(input: EyeAskInput): string {
    const question = input.question.trim();
    const lower = question.toLowerCase();
    const state = input.state;

    if (/\b(focus|focused|active (field|node|element)|cursor)\b/.test(lower)) {
      return clipAnswer(
        state.focused !== null
          ? `Focused node: ${describeNode(state.focused)}.`
          : "No node is focused in the current state.",
      );
    }
    if (/\b(button|buttons|interactive|clickable|controls?|tap|click)\b/.test(lower)) {
      if (state.interactive.length === 0) return clipAnswer("No interactive nodes are visible.");
      const listed = state.interactive.slice(0, 10).map((node) => describeNode(node));
      return clipAnswer(
        `Interactive nodes (${state.interactive.length}): ${listed.join("; ")}${state.interactive.length > listed.length ? "; ..." : ""}`,
      );
    }
    if (/\bocr\b|text on (the )?screen|read (the )?screen|screen text/.test(lower)) {
      const parts = [...state.visibleText.slice(0, 10), ...state.ocrText.slice(0, 10)];
      return clipAnswer(parts.length > 0 ? `Screen text: ${parts.join(" | ")}` : "No visible or OCR text is available.");
    }
    if (/\b(screen|resolution|dimensions?|size)\b/.test(lower)) {
      return clipAnswer(`Screen is ${state.screen.width}x${state.screen.height} (${state.app.package}).`);
    }
    if (/\b(app|application|package)\b/.test(lower)) {
      return clipAnswer(
        `Current app: ${state.app.package}${state.app.title !== null ? ` ("${state.app.title}")` : ""}.`,
      );
    }

    const tokens = lower
      .split(/[^\p{L}\p{N}]+/u)
      .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
    if (tokens.length > 0) {
      const candidates: string[] = [];
      if (state.focused !== null) candidates.push(`Focused: ${describeNode(state.focused)}`);
      for (const node of state.interactive) candidates.push(describeNode(node));
      for (const value of state.visibleText) candidates.push(value);
      for (const value of state.ocrText) candidates.push(value);
      candidates.push(`App: ${state.app.package}${state.app.title !== null ? ` (${state.app.title})` : ""}`);
      const scored = candidates
        .map((line, index) => {
          const haystack = line.toLowerCase();
          let score = 0;
          for (const token of tokens) {
            if (haystack.includes(token)) score += token.length >= 4 ? 2 : 1;
          }
          return { line, index, score };
        })
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .slice(0, 3);
      if (scored.length > 0) {
        return clipAnswer(scored.map((entry) => entry.line).join(" | "));
      }
    }
    return clipAnswer(stateSummary(state));
  }
}

export interface OpenAiCompatibleEyeAskOptions {
  baseUrl: string;
  model: string;
  name?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  maxResponseChars?: number;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

/**
 * Optional OpenAI-compatible local model provider (for example Ollama or
 * LM Studio). Only loopback HTTP(S) endpoints are accepted.
 */
export class OpenAiCompatibleEyeAskProvider implements EyeAskProvider {
  readonly name: string;
  readonly model: string;
  private readonly endpoint: string;
  private readonly apiKey?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxResponseChars: number;

  constructor(options: OpenAiCompatibleEyeAskOptions) {
    let url: URL;
    try {
      url = new URL(options.baseUrl);
    } catch {
      throw new BridgeError("invalid_argument", "local model baseUrl must be a valid URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new BridgeError("invalid_argument", "local model baseUrl must use http or https");
    }
    if (!isLoopbackHostname(url.hostname)) {
      throw new BridgeError(
        "invalid_argument",
        "local model baseUrl must point to loopback (localhost, 127.0.0.1, or ::1); no hosted model calls are allowed",
      );
    }
    const trimmedModel = options.model.trim();
    if (trimmedModel.length === 0 || trimmedModel.length > 128) {
      throw new BridgeError("invalid_argument", "local model name must be 1-128 characters");
    }
    const base = options.baseUrl.replace(/\/+$/, "");
    this.endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    this.model = trimmedModel;
    this.name = options.name ?? "local-openai-compatible";
    if (options.apiKey !== undefined) this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.maxResponseChars = options.maxResponseChars ?? 512 * 1024;
  }

  async ask(input: EyeAskInput): Promise<string> {
    const prompt = `Current phone state:\n${compactEyeStateText(input.state)}\n\nQuestion: ${input.question.trim()}`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey !== undefined) headers.authorization = `Bearer ${this.apiKey}`;
    const body = JSON.stringify({
      model: this.model,
      messages: [
        {
          role: "system",
          content:
            "You answer questions about the current phone screen state from Clopsie Eye. Use only the provided state. Be concise; say when information is missing.",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0,
      stream: false,
    });
    const requestInit: {
      method: string;
      headers: Record<string, string>;
      body: string;
      signal?: AbortSignal;
      redirect: "error";
    } = {
      method: "POST",
      headers,
      body,
      redirect: "error",
    };
    if (input.signal !== undefined) requestInit.signal = input.signal;
    const response = await this.fetchImpl(this.endpoint, requestInit);
    if (!response.ok) {
      throw new Error(`local model returned HTTP ${response.status}`);
    }
    const raw = await response.text();
    if (raw.length > this.maxResponseChars) {
      throw new Error("local model response exceeded the size limit");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("local model response was not valid JSON");
    }
    const content =
      typeof parsed === "object" && parsed !== null
        ? (((parsed as Record<string, unknown>).choices as unknown[] | undefined)?.[0] as
            | Record<string, unknown>
            | undefined)
        : undefined;
    const message = content !== undefined && typeof content === "object" && content !== null
      ? (content.message as Record<string, unknown> | undefined)
      : undefined;
    const answer = message !== undefined && typeof message === "object" && message !== null ? message.content : undefined;
    if (typeof answer !== "string" || answer.trim().length === 0) {
      throw new Error("local model response did not contain choices[0].message.content");
    }
    return clipAnswer(answer);
  }
}

export function createDefaultAskProvider(): EyeAskProvider {
  return new LocalExtractiveAskProvider();
}

