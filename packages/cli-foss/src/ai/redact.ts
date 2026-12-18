export const REDACTED = "[REDACTED]";

const knownSecrets: string[] = [];
const SENSITIVE_HEADER = /auth|cookie|key|token|secret|password/i;

/** Remember a secret so later error output and adapter messages redact it. */
export function rememberSecret(secret: string): void {
  if (!secret) return;
  if (knownSecrets.includes(secret)) return;
  knownSecrets.push(secret);
  if (knownSecrets.length > 32) knownSecrets.shift();
}

/** Test helper: forget remembered secrets between test cases. */
export function clearRememberedSecrets(): void {
  knownSecrets.length = 0;
}

/**
 * Remove known API keys and common credential patterns from text before it is
 * written to stdout, stderr, config summaries, or errors.
 */
export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  let result = text;
  const secrets = [...knownSecrets, ...extraSecrets]
    .filter((secret) => secret.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const secret of new Set(secrets)) {
    result = result.split(secret).join(REDACTED);
  }

  result = result.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`);
  result = result.replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{6,}\b/g, REDACTED);
  result = result.replace(/\b(?:gsk_|xai-)[A-Za-z0-9_-]{6,}\b/g, REDACTED);
  result = result.replace(/\bAIza[A-Za-z0-9_-]{10,}\b/g, REDACTED);
  result = result.replace(/([?&](?:api[_-]?key|key|token|access_token)=)[^&\s]+/gi, `$1${REDACTED}`);
  result = result.replace(/(\/\/[^/\s:@]+:)[^@\s/]+@/g, `$1${REDACTED}@`);
  result = result.replace(
    /((?:api[_-]?key|authorization|token|secret|password)\s*[:=]\s*)([^\s,;&]+)/gi,
    `$1${REDACTED}`,
  );
  return result;
}

export function redactKnownSecrets(text: string): string {
  return redactSecrets(text);
}

export function redactWithSecret(text: string, secret: string): string {
  return redactSecrets(text, [secret]);
}

export function isSensitiveHeaderName(name: string): boolean {
  return SENSITIVE_HEADER.test(name);
}

/** Return a copy of headers with credential-like values redacted. */
export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    redacted[name] = isSensitiveHeaderName(name) ? REDACTED : redactSecrets(value);
  }
  return redacted;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
