import {
  analyzeInput,
  createMemorySecretProvider,
  inferProviderProtocol,
  testProviderConnection,
  validateProviderConfig,
  type AnalysisInput,
  type AnalysisResult,
  type ConnectionTestResult,
  type FetchLike,
  type ProviderConfig,
  type ProviderProtocol,
  type SecretProvider,
} from "@clopsie/ai-catalog";
import type { CatalogProvider } from "./catalog.js";
import { validateEndpoint, validateProtocol, type AiConfig } from "./config.js";

/** Fixed secret reference used inside the host-supplied MemorySecretProvider. */
export const CLI_SECRET_REF = "CLOPSIE_API_KEY";

export interface CliAdapterRuntimeOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

const DEFAULT_ENDPOINTS: Record<ProviderProtocol, string> = {
  "openai-chat-completions": "https://api.openai.com/v1",
  "anthropic-messages": "https://api.anthropic.com",
  "google-gemini-generate-content": "https://generativelanguage.googleapis.com",
};

export function defaultEndpointForProtocol(protocol: ProviderProtocol): string {
  return DEFAULT_ENDPOINTS[protocol];
}

/** Resolve the explicit CLI protocol or infer one from the catalog provider entry. */
export function resolveProviderProtocol(provider: CatalogProvider, configuredProtocol?: string): ProviderProtocol {
  if (configuredProtocol !== undefined) return validateProtocol(configuredProtocol);
  return inferProviderProtocol({ id: provider.id, npm: provider.npm });
}

export function resolveProviderEndpoint(
  provider: CatalogProvider,
  protocol: ProviderProtocol,
  configuredEndpoint?: string,
): string {
  const endpoint = configuredEndpoint ?? provider.api ?? defaultEndpointForProtocol(protocol);
  return validateEndpoint(endpoint);
}

/**
 * Map CLI config (provider/model/endpoint/protocol/headers) into the real
 * @clopsie/ai-catalog ProviderConfig. The API key is never part of this config;
 * only the secret reference name is included.
 */
export function buildProviderConfig(
  provider: CatalogProvider,
  config: AiConfig,
  secretRef: string = CLI_SECRET_REF,
): ProviderConfig {
  const protocol = resolveProviderProtocol(provider, config.protocol);
  const endpoint = resolveProviderEndpoint(provider, protocol, config.endpoint);
  return validateProviderConfig({
    protocol,
    endpoint,
    model: config.model,
    secretRef,
    ...(config.headers === undefined ? {} : { headers: config.headers }),
  });
}

/** Create the memory-only secret provider that carries a resolved key to the adapter. */
export function createCliSecretProvider(apiKey: string): SecretProvider & { clear(): void } {
  return createMemorySecretProvider({ [CLI_SECRET_REF]: apiKey });
}

export async function testCliProvider(
  provider: CatalogProvider,
  config: AiConfig,
  apiKey: string,
  options: CliAdapterRuntimeOptions = {},
): Promise<ConnectionTestResult> {
  const providerConfig = buildProviderConfig(provider, config);
  const secretProvider = createMemorySecretProvider({ [CLI_SECRET_REF]: apiKey });
  try {
    return await testProviderConnection(providerConfig, {
      secretProvider,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  } finally {
    secretProvider.clear();
  }
}

export async function analyzeCliInput(
  provider: CatalogProvider,
  config: AiConfig,
  apiKey: string,
  input: AnalysisInput,
  options: CliAdapterRuntimeOptions = {},
): Promise<AnalysisResult> {
  const providerConfig = buildProviderConfig(provider, config);
  const secretProvider = createMemorySecretProvider({ [CLI_SECRET_REF]: apiKey });
  try {
    return await analyzeInput(providerConfig, input, {
      secretProvider,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  } finally {
    secretProvider.clear();
  }
}
