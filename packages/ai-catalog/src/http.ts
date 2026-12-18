/**
 * Shared helpers for bounded HTTP calls: loopback scheme policy, redirect
 * limits, and streamed response reads with byte caps and abort support.
 */

export const MAX_HTTP_REDIRECTS = 5;

export interface FetchLikeReadResult {
  done: boolean;
  value?: Uint8Array | string;
}

export interface FetchLikeStreamReader {
  read(): Promise<FetchLikeReadResult>;
  cancel(reason?: unknown): Promise<void> | void;
  releaseLock?(): void;
}

export interface FetchLikeReadableBody {
  getReader(): FetchLikeStreamReader;
}

export type FetchLikeBody = FetchLikeReadableBody | AsyncIterable<Uint8Array | string>;

export type FetchLikeHeaders =
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

export type FetchLikeResponse = {
  ok: boolean;
  status: number;
  statusText?: string;
  text(): Promise<string>;
  /** Streamed body when provided by the fetch implementation. */
  body?: FetchLikeBody | null;
  headers?: FetchLikeHeaders;
  url?: string;
};

export type FetchLikeInit = {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  redirect?: "follow" | "error" | "manual";
};

export type FetchLike = (url: string, init: FetchLikeInit) => Promise<FetchLikeResponse>;

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);

/** True for hostnames allowed to use plain http: localhost, 127.0.0.1, or ::1. */
export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return LOOPBACK_HOSTNAMES.has(normalized);
}

/** Read a response header from either a Headers-like object or a plain record. */
export function readResponseHeader(response: FetchLikeResponse, name: string): string | null {
  const headers = response.headers;
  if (headers === undefined || headers === null) return null;
  if (typeof (headers as { get?: unknown }).get === "function") {
    const getter = (headers as { get(name: string): string | null }).get;
    const value = getter.call(headers, name);
    return typeof value === "string" ? value : null;
  }
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, string | string[] | undefined>)) {
    if (key.toLowerCase() !== wanted) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.join(", ");
    return null;
  }
  return null;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "x-goog-api-key",
  "anthropic-api-key",
  "cookie",
]);

export interface FetchWithRedirectsOptions {
  maxRedirects?: number;
  /** Throws when a resolved redirect target violates the caller's URL policy. */
  validateUrl?: (url: URL) => void;
  createError?: (code: "too-many-redirects" | "invalid-redirect", message: string) => Error;
}

export interface FetchWithRedirectsResult {
  response: FetchLikeResponse;
  finalUrl: string;
}

/**
 * Perform a fetch with manual redirect handling, a hard redirect cap, URL
 * policy validation per hop, and credential header stripping on cross-origin
 * hops. The request signal and other init fields are forwarded unchanged.
 */
export async function fetchWithRedirectLimit(
  fetchImpl: FetchLike,
  url: string,
  init: FetchLikeInit,
  options: FetchWithRedirectsOptions = {},
): Promise<FetchWithRedirectsResult> {
  const maxRedirects = options.maxRedirects ?? MAX_HTTP_REDIRECTS;
  const fail = (code: "too-many-redirects" | "invalid-redirect", message: string): Error =>
    options.createError?.(code, message) ?? new Error(message);
  const { method: initialMethod, headers: initialHeaders, body: initialBody, ...baseInit } = init;
  let currentUrl = url;
  let method = initialMethod;
  let headers = { ...initialHeaders };
  let body = initialBody;

  for (let redirects = 0; ; redirects += 1) {
    const response = await fetchImpl(currentUrl, {
      ...baseInit,
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      redirect: "manual",
    });
    if (!REDIRECT_STATUSES.has(response.status)) return { response, finalUrl: currentUrl };
    const location = readResponseHeader(response, "location");
    if (location === null || location.trim() === "") return { response, finalUrl: currentUrl };
    if (redirects >= maxRedirects) {
      throw fail("too-many-redirects", `request exceeded the maximum of ${maxRedirects} redirects`);
    }
    let next: URL;
    try {
      next = new URL(location, currentUrl);
    } catch {
      throw fail("invalid-redirect", "redirect response contained an invalid Location URL");
    }
    if (next.protocol !== "http:" && next.protocol !== "https:") {
      throw fail("invalid-redirect", `redirect target must use http or https (got ${next.protocol})`);
    }
    options.validateUrl?.(next);
    if (new URL(currentUrl).origin !== next.origin) {
      headers = Object.fromEntries(
        Object.entries(headers).filter(([name]) => !SENSITIVE_REDIRECT_HEADERS.has(name.toLowerCase())),
      );
    }
    if (
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) && method.toUpperCase() === "POST")
    ) {
      method = method.toUpperCase() === "HEAD" ? "HEAD" : "GET";
      body = undefined;
      headers = Object.fromEntries(
        Object.entries(headers).filter(([name]) => {
          const lower = name.toLowerCase();
          return lower !== "content-type" && lower !== "content-length";
        }),
      );
    }
    currentUrl = next.toString();
  }
}

/** Best-effort release of an unread response body so the connection can close. */
export function discardResponseBody(response: FetchLikeResponse): void {
  const body = response.body;
  if (!body) return;
  try {
    if (typeof (body as FetchLikeReadableBody).getReader === "function") {
      const reader = (body as FetchLikeReadableBody).getReader();
      void Promise.resolve(reader.cancel()).catch(() => {});
      return;
    }
    if (typeof (body as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function") {
      const iterator = (body as AsyncIterable<unknown>)[Symbol.asyncIterator]();
      const result = iterator.return?.();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result).catch(() => {});
      }
    }
  } catch {
    // Best-effort only; the caller is already failing the request.
  }
}

export interface ResponseTextLimitOptions {
  maxBytes: number;
  signal?: AbortSignal;
  /** Abort callback invoked as soon as the byte cap is exceeded. */
  abort?: () => void;
  tooLarge: (bytesRead: number) => Error;
  invalidChunk?: (chunk: unknown) => Error;
}

function chunkToBuffer(chunk: unknown): Buffer | null {
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  if (chunk instanceof ArrayBuffer) return Buffer.from(new Uint8Array(chunk));
  return null;
}

/**
 * Read a response body with a UTF-8 byte counter. Streamed bodies are cancelled
 * and the request is aborted as soon as the byte limit is exceeded. Response
 * objects without a readable body fall back to `text()` and enforce the cap
 * after reading.
 */
export async function readResponseTextLimited(
  response: FetchLikeResponse,
  options: ResponseTextLimitOptions,
): Promise<string> {
  const { maxBytes, signal } = options;
  const declaredLength = readResponseHeader(response, "content-length");
  if (declaredLength !== null && /^\d+$/.test(declaredLength.trim())) {
    const declared = Number(declaredLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      options.abort?.();
      discardResponseBody(response);
      throw options.tooLarge(declared);
    }
  }

  const body = response.body;
  if (body && typeof (body as FetchLikeReadableBody).getReader === "function") {
    const reader = (body as FetchLikeReadableBody).getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    let cancelled = false;
    const cancelReader = (): void => {
      if (cancelled) return;
      cancelled = true;
      try {
        void Promise.resolve(reader.cancel()).catch(() => {});
      } catch {
        // Reading already failed or the stream closed.
      }
    };
    const onAbort = (): void => cancelReader();
    if (signal?.aborted) cancelReader();
    else signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) break;
        const chunk = chunkToBuffer(result.value);
        if (chunk === null) {
          if (options.invalidChunk) throw options.invalidChunk(result.value);
          continue;
        }
        total += chunk.byteLength;
        if (total > maxBytes) {
          options.abort?.();
          cancelReader();
          throw options.tooLarge(total);
        }
        chunks.push(chunk);
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      try {
        reader.releaseLock?.();
      } catch {
        // Ignore release failures after cancellation.
      }
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }

  if (body && typeof (body as AsyncIterable<Uint8Array | string>)[Symbol.asyncIterator] === "function") {
    const iterator = (body as AsyncIterable<Uint8Array | string>)[Symbol.asyncIterator]();
    const chunks: Buffer[] = [];
    let total = 0;
    let closed = false;
    const closeIterator = (): void => {
      if (closed) return;
      closed = true;
      try {
        const result = iterator.return?.();
        if (result) void Promise.resolve(result).catch(() => {});
      } catch {
        // Iterator already failed or closed.
      }
    };
    const onAbort = (): void => closeIterator();
    if (signal?.aborted) closeIterator();
    else signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for (;;) {
        const result = await iterator.next();
        if (result.done) {
          closed = true;
          break;
        }
        const chunk = chunkToBuffer(result.value);
        if (chunk === null) {
          if (options.invalidChunk) throw options.invalidChunk(result.value);
          continue;
        }
        total += chunk.byteLength;
        if (total > maxBytes) {
          options.abort?.();
          closeIterator();
          throw options.tooLarge(total);
        }
        chunks.push(chunk);
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }

  const text = await response.text();
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) {
    options.abort?.();
    throw options.tooLarge(bytes);
  }
  return text;
}
