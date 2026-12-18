import { ProviderError } from "./errors.js";

export const REDACTED = "[REDACTED]";

const SECRET_FIELD_NAMES = new Set([
  "apikey",
  "authorization",
  "proxyauthorization",
  "xapikey",
  "xgoogapikey",
  "token",
  "accesstoken",
  "refreshtoken",
  "secret",
  "clientsecret",
  "password",
  "passwd",
  "cookie",
  "setcookie",
  "bearer",
]);

function normalizeFieldName(name: string): string {
  return name.replace(/[-_\s]/g, "").toLowerCase();
}

/** True for config/header field names that must never hold a persisted secret. */
export function isSensitiveFieldName(name: string): boolean {
  const normalized = normalizeFieldName(name);
  if (normalized === "secretref" || normalized === "apikeyref" || normalized === "credentialref") {
    return false;
  }
  if (SECRET_FIELD_NAMES.has(normalized)) return true;
  if (normalized.endsWith("apikey") || normalized.endsWith("token") || normalized.endsWith("secret")) {
    return true;
  }
  return normalized.startsWith("authorization");
}

function redactPatterns(text: string): string {
  let result = text;
  result = result.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, `Bearer ${REDACTED}`);
  result = result.replace(/\bBasic\s+[A-Za-z0-9+/=]{6,}/gi, `Basic ${REDACTED}`);
  result = result.replace(
    /((?:"?(?:x-api-key|x-goog-api-key|anthropic-api-key|api[_-]?key|authorization)"?\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    (_match, prefix: string) => `${prefix}${REDACTED}`,
  );
  result = result.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, REDACTED);
  result = result.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, REDACTED);
  result = result.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, REDACTED);
  result = result.replace(
    /([?&](?:key|api_key|apikey|access_token|token|auth)=)[^&#\s]+/gi,
    (_match, prefix: string) => `${prefix}${REDACTED}`,
  );
  return result;
}

/**
 * Redact explicit secret values plus common API-key/Bearer/query-key patterns.
 * Safe for errors, logs, and persisted provenance text.
 */
export function redactText(input: string, secrets: Iterable<string> = []): string {
  let result = input;
  const values = [...secrets]
    .filter((secret): secret is string => typeof secret === "string" && secret.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const secret of values) {
    result = result.split(secret).join(REDACTED);
  }
  return redactPatterns(result);
}

/** Redact credentials, userinfo, and key query parameters from a URL string. */
export function redactUrl(input: string, secrets: Iterable<string> = []): string {
  let result = input;
  try {
    const url = new URL(input);
    if (url.username !== "" || url.password !== "") {
      url.username = "";
      url.password = "";
    }
    result = url.toString();
  } catch {
    // Keep the original string; the pattern redaction below still applies.
  }
  result = result.replace(
    /([?&](?:key|api_key|apikey|access_token|token|auth)=)[^&#\s]+/gi,
    (_match, prefix: string) => `${prefix}${REDACTED}`,
  );
  return redactText(result, secrets);
}

/** Return a copy of headers with credential headers masked and values sanitized. */
export function redactHeaders(
  headers: Record<string, string | undefined>,
  secrets: Iterable<string> = [],
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    result[name] = isSensitiveFieldName(name) ? REDACTED : redactText(value ?? "", secrets);
  }
  return result;
}

/** Deep-redact a JSON-like value for safe diagnostics or logs. */
export function redactValue(value: unknown, secrets: Iterable<string> = []): unknown {
  const secretList = [...secrets];
  const seen = new WeakSet<object>();
  const walk = (current: unknown): unknown => {
    if (typeof current === "string") return redactText(current, secretList);
    if (current === null || typeof current !== "object") return current;
    if (ArrayBuffer.isView(current) || current instanceof ArrayBuffer) return REDACTED;
    if (seen.has(current)) return "[Circular]";
    seen.add(current);
    if (Array.isArray(current)) return current.map(walk);
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
      result[key] = isSensitiveFieldName(key) ? REDACTED : walk(child);
    }
    return result;
  };
  return walk(value);
}

/**
 * Find object paths that look like persisted secrets: secret-named fields or
 * values matching common key patterns. `secretRef` / `apiKeyRef` are allowed.
 */
export function findSecretFields(value: unknown, path = "$"): string[] {
  const found: string[] = [];
  const seen = new WeakSet<object>();
  const walk = (current: unknown, currentPath: string): void => {
    if (current === null || typeof current !== "object") return;
    if (ArrayBuffer.isView(current) || current instanceof ArrayBuffer) {
      found.push(`${currentPath} (binary value)`);
      return;
    }
    if (seen.has(current)) return;
    seen.add(current);
    if (Array.isArray(current)) {
      current.forEach((item, index) => walk(item, `${currentPath}[${index}]`));
      return;
    }
    for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
      const childPath = `${currentPath}.${key}`;
      if (isSensitiveFieldName(key)) {
        found.push(childPath);
        continue;
      }
      if (typeof child === "string") {
        if (redactText(child) !== child) found.push(`${childPath} (secret-like value)`);
        continue;
      }
      walk(child, childPath);
    }
  };
  walk(value, path);
  return found;
}

/**
 * Config objects may hold `secretRef` names, never API keys or auth headers.
 * Throws a ProviderError when a secret-looking field or value is found.
 */
export function assertNoSecretsInConfig(value: unknown, context = "config"): void {
  const fields = findSecretFields(value);
  if (fields.length > 0) {
    throw new ProviderError(
      `${context} must not contain API keys or secret fields (${fields.join(", ")}); use a secret reference resolved by the host secret provider`,
      { code: "config-secret-not-allowed" },
    );
  }
}

/** Validate that a config object can be persisted, then serialize it. */
export function serializeProviderConfig(config: unknown): string {
  assertNoSecretsInConfig(config, "provider config");
  return `${JSON.stringify(config, null, 2)}\n`;
}

export interface SecretProvider {
  getSecret(ref: string): Promise<string | undefined> | string | undefined;
}

/**
 * Memory-only secret provider. Values never appear in JSON.stringify output,
 * enumerable properties, or returned config objects.
 */
export class MemorySecretProvider implements SecretProvider {
  readonly #secrets = new Map<string, string>();

  constructor(initial: Record<string, string> = {}) {
    for (const [ref, value] of Object.entries(initial)) {
      this.setSecret(ref, value);
    }
  }

  getSecret(ref: string): string | undefined {
    return this.#secrets.get(ref);
  }

  setSecret(ref: string, value: string): void {
    if (typeof ref !== "string" || ref.trim() === "") {
      throw new ProviderError("secret reference must be a non-empty string", { code: "invalid-config" });
    }
    if (typeof value !== "string" || value.trim() === "") {
      throw new ProviderError(`secret value for "${ref.trim()}" must be a non-empty string`, {
        code: "invalid-config",
      });
    }
    this.#secrets.set(ref.trim(), value);
  }

  deleteSecret(ref: string): boolean {
    return this.#secrets.delete(ref);
  }

  clear(): void {
    this.#secrets.clear();
  }

  hasSecret(ref: string): boolean {
    return this.#secrets.has(ref);
  }

  get refs(): string[] {
    return [...this.#secrets.keys()].sort();
  }

  get size(): number {
    return this.#secrets.size;
  }

  toJSON(): { kind: "memory"; refs: string[] } {
    return { kind: "memory", refs: this.refs };
  }
}

export function createMemorySecretProvider(initial: Record<string, string> = {}): MemorySecretProvider {
  return new MemorySecretProvider(initial);
}

/**
 * Optional host adapter for environment variables. Adapters never read the
 * environment implicitly; a host must pass this provider explicitly.
 */
export function createEnvSecretProvider(
  env: Record<string, string | undefined> = process.env,
): SecretProvider {
  return {
    getSecret(ref: string): string | undefined {
      const value = env[ref];
      return value === undefined || value === "" ? undefined : value;
    },
  };
}

/** Resolve a config's `secretRef` through the host-supplied secret provider. */
export async function resolveSecret(
  secretProvider: SecretProvider | undefined,
  ref: string | undefined,
): Promise<string | undefined> {
  if (ref === undefined) return undefined;
  const reference = ref.trim();
  if (reference === "") {
    throw new ProviderError("secret reference must be a non-empty string", { code: "invalid-config" });
  }
  if (!secretProvider) {
    throw new ProviderError(`no secret provider was supplied for credential "${reference}"`, {
      code: "missing-credential",
    });
  }
  let value: string | undefined;
  try {
    value = await secretProvider.getSecret(reference);
  } catch {
    throw new ProviderError(`secret provider failed while reading credential "${reference}"`, {
      code: "missing-credential",
    });
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProviderError(`credential "${reference}" is not available from the secret provider`, {
      code: "missing-credential",
    });
  }
  return value.trim();
}
