import * as aiCatalogModule from "@clopsie/ai-catalog";
import type { CatalogModel, CatalogProvider } from "@clopsie/ai-catalog";

export interface AiAdapterRequest {
  provider: CatalogProvider;
  model: CatalogModel;
  apiKey: string;
  endpoint?: string;
  protocol?: string;
  headers?: Record<string, string>;
}

export interface AiConnectionTestResult {
  ok: boolean;
  message?: string;
  latencyMs?: number;
}

export interface AiAnalysisRequest extends AiAdapterRequest {
  filename: string;
  format: "arec" | "text";
  content: string;
}

export interface AiAnalysisResult {
  text: string;
  [key: string]: unknown;
}

export interface AiAdapterOptions {
  fetch: typeof fetch;
}

/**
 * Local adapter contract for @clopsie/ai-catalog.
 * TODO(integration): when packages/ai-catalog (issue #2) lands its adapter
 * exports, map them onto this slim interface in loadAiAdapter below. The CLI
 * must not implement provider network protocols itself.
 */
export interface AiAdapter {
  testConnection(request: AiAdapterRequest, options: AiAdapterOptions): Promise<AiConnectionTestResult>;
  analyze(request: AiAnalysisRequest, options: AiAdapterOptions): Promise<AiAnalysisResult>;
}

export class AiAdapterUnavailableError extends Error {
  constructor(action: "test" | "analyze", detail: string) {
    super(
      `AI provider adapters are not yet available: @clopsie/ai-catalog (${detail}) is required for \`clopsie ai ${action}\`. ` +
        `Catalog, configuration, and key handling work locally; wire the adapter exports in packages/cli-foss/src/ai/adapters.ts once @clopsie/ai-catalog exposes them.`,
    );
    this.name = "AiAdapterUnavailableError";
  }
}

type UnknownFunction = (...args: unknown[]) => unknown;

function pickFunction(module: Record<string, unknown>, names: readonly string[]): UnknownFunction | undefined {
  for (const name of names) {
    const value = module[name];
    if (typeof value === "function") return value as UnknownFunction;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeTestResult(value: unknown): AiConnectionTestResult {
  if (!isRecord(value) || typeof value.ok !== "boolean") {
    throw new Error("AI adapter returned an invalid connection test result");
  }
  return {
    ok: value.ok,
    ...(typeof value.message === "string" ? { message: value.message } : {}),
    ...(typeof value.latencyMs === "number" ? { latencyMs: value.latencyMs } : {}),
  };
}

function normalizeAnalysisResult(value: unknown): AiAnalysisResult {
  if (!isRecord(value) || typeof value.text !== "string") {
    throw new Error("AI adapter returned an invalid analysis result; expected { text: string }");
  }
  return { ...value, text: value.text };
}

/**
 * Feature-detect the adapter API exported by @clopsie/ai-catalog.
 * Expected exports (issue #2):
 *   - testConnection(request, { fetch }) => { ok, message?, latencyMs? }
 *   - analyzeInput(request, { fetch }) => { text, ... }
 */
export function loadAiAdapter(moduleOverride?: unknown): AiAdapter | null {
  const module = (moduleOverride ?? aiCatalogModule) as unknown as Record<string, unknown>;
  const testFn = pickFunction(module, ["testProviderConnection", "testConnection"]);
  const analyzeFn = pickFunction(module, ["analyzeTextOrArec", "analyzeInput", "analyzeText", "analyze"]);
  if (!testFn && !analyzeFn) return null;

  return {
    async testConnection(request: AiAdapterRequest, options: AiAdapterOptions) {
      if (!testFn) {
        throw new AiAdapterUnavailableError("test", "missing testConnection export");
      }
      return normalizeTestResult(await testFn(request, options));
    },
    async analyze(request: AiAnalysisRequest, options: AiAdapterOptions) {
      if (!analyzeFn) {
        throw new AiAdapterUnavailableError("analyze", "missing analyzeInput export");
      }
      return normalizeAnalysisResult(await analyzeFn(request, options));
    },
  };
}
