import { createHash } from "node:crypto";
import {
  mkdir as nodeMkdir,
  readFile as nodeReadFile,
  rename as nodeRename,
  unlink as nodeUnlink,
  writeFile as nodeWriteFile,
} from "node:fs/promises";
import { join } from "node:path";
import { catalogStats, validateCatalog, type Catalog, type CatalogModel, type CatalogProvider, type CatalogStats } from "./catalog.js";
import { CatalogRefreshError } from "./errors.js";
import {
  discardResponseBody,
  fetchWithRedirectLimit,
  isLoopbackHostname,
  MAX_HTTP_REDIRECTS,
  readResponseTextLimited,
  type FetchLike,
} from "./http.js";
import { redactText } from "./secrets.js";

export const MODELS_DEV_API_URL = "https://models.dev/api.json";
export const DEFAULT_CATALOG_MAX_BYTES = 32 * 1024 * 1024;
export const COMPACT_CATALOG_FILE = "models-dev.catalog.json";
export const CATALOG_SNAPSHOT_FILE = "models-dev.snapshot.json";
export const CATALOG_HASH_FILE = "models-dev.catalog.sha256";
export const CATALOG_PROVENANCE_FILE = "models-dev.provenance.json";
export const CATALOG_TRANSFORM_VERSION = 1;
export const CATALOG_PROVENANCE_SCHEMA_VERSION = 1;

export interface CatalogArtifactFileSystem {
  mkdir(path: string, options: { recursive: true }): Promise<void>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(path: string): Promise<void>;
}

const nodeCatalogFileSystem: CatalogArtifactFileSystem = {
  async mkdir(path, options) {
    await nodeMkdir(path, options);
  },
  async readFile(path) {
    return nodeReadFile(path, "utf8");
  },
  async writeFile(path, data) {
    await nodeWriteFile(path, data, "utf8");
  },
  async rename(from, to) {
    await nodeRename(from, to);
  },
  async unlink(path) {
    await nodeUnlink(path);
  },
};

export interface CatalogProvenance {
  schemaVersion: number;
  generator: "clopsie-ai-catalog";
  source: string;
  fetchedAt: string;
  transformVersion: number;
  counts: CatalogStats;
  upstreamSha256: string;
  snapshotSha256: string;
  compactSha256: string;
}

export type CatalogTimeInput = string | Date | (() => Date);

export interface CatalogRefreshOptions {
  dataDir: string;
  fetch?: FetchLike;
  url?: string;
  now?: CatalogTimeInput;
  timeoutMs?: number;
  signal?: AbortSignal;
  fs?: CatalogArtifactFileSystem;
  maxBytes?: number;
}

export interface CatalogUpdateResult {
  updated: boolean;
  compactPath: string;
  snapshotPath: string;
  hashPath: string;
  provenancePath: string;
  provenance: CatalogProvenance;
  stats: CatalogStats;
}

export interface CatalogImportOptions {
  dataDir: string;
  source?: string;
  fetchedAt?: CatalogTimeInput;
  fs?: CatalogArtifactFileSystem;
}

export interface CatalogBuildOptions {
  dataDir: string;
  snapshotPath?: string;
  now?: CatalogTimeInput;
  source?: string;
  fs?: CatalogArtifactFileSystem;
}

export interface CatalogVerifyOptions {
  dataDir: string;
  fs?: CatalogArtifactFileSystem;
}

export interface CatalogVerifyResult {
  ok: true;
  compactPath: string;
  snapshotPath: string;
  hashPath: string;
  provenancePath: string;
  provenance: CatalogProvenance;
  stats: CatalogStats;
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

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function validationError(detail: string): CatalogRefreshError {
  return new CatalogRefreshError(`catalog validation failed: ${detail}`, "catalog-validation-failed");
}

function requiredString(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw validationError(`${context} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, context: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  return requiredString(value, context);
}

function optionalStringArray(value: unknown, context: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) {
    throw validationError(`${context} must be an array of non-empty strings`);
  }
  return [...value];
}

/** Hash UTF-8 text with SHA-256 and return lowercase hex. */
export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** Serialize the compact index to a deterministic single-line JSON document. */
export function serializeCompactCatalog(catalog: Catalog): string {
  return `${JSON.stringify(validateCatalog(catalog))}\n`;
}

export function formatProvenance(provenance: CatalogProvenance): string {
  return `${JSON.stringify(provenance, null, 2)}\n`;
}

/**
 * Validate a live models.dev api.json payload (object keyed by provider id)
 * and convert it into a deterministic compact catalog sorted by ids.
 */
export function modelsDevApiToCatalog(payload: unknown): Catalog {
  if (!isRecord(payload)) {
    throw validationError("models.dev api.json must be a JSON object keyed by provider id");
  }
  const providerKeys = Object.keys(payload).sort(compareIds);
  if (providerKeys.length === 0) throw validationError("models.dev api.json contains no providers");

  const providers: CatalogProvider[] = [];
  for (const providerKey of providerKeys) {
    const key = requiredString(providerKey, "provider key");
    const rawProvider = payload[providerKey];
    if (!isRecord(rawProvider)) throw validationError(`provider "${key}" must be an object`);
    const id = optionalString(rawProvider.id, `provider "${key}".id`) ?? key;
    const name = requiredString(rawProvider.name, `provider "${id}".name`);
    const api = optionalString(rawProvider.api, `provider "${id}".api`);
    const npm = optionalString(rawProvider.npm, `provider "${id}".npm`);
    const env = optionalStringArray(rawProvider.env, `provider "${id}".env`);
    const rawModels = rawProvider.models;
    if (!isRecord(rawModels)) {
      throw validationError(`provider "${id}".models must be an object keyed by model id`);
    }
    const modelKeys = Object.keys(rawModels).sort(compareIds);
    if (modelKeys.length === 0) {
      throw validationError(`provider "${id}" must list at least one model`);
    }
    const models: CatalogModel[] = [];
    for (const modelKey of modelKeys) {
      const rawModel = rawModels[modelKey];
      if (!isRecord(rawModel)) {
        throw validationError(`provider "${id}" model "${modelKey}" must be an object`);
      }
      const modelId = optionalString(rawModel.id, `provider "${id}" model "${modelKey}".id`) ?? requiredString(modelKey, `provider "${id}" model key`);
      const modelName = requiredString(rawModel.name, `provider "${id}" model "${modelId}".name`);
      models.push({ id: modelId, name: modelName });
    }
    providers.push({
      id,
      name,
      ...(api === undefined ? {} : { api }),
      ...(npm === undefined ? {} : { npm }),
      ...(env === undefined ? {} : { env }),
      models,
    });
  }

  try {
    return validateCatalog(providers);
  } catch (error) {
    throw validationError(errorMessage(error));
  }
}

/**
 * Parse a snapshot payload: either a models.dev api.json object or a compact
 * array snapshot. Always validates before returning a normalized catalog.
 */
export function parseCatalogSnapshotPayload(payload: unknown): Catalog {
  if (Array.isArray(payload)) {
    try {
      return validateCatalog(payload);
    } catch (error) {
      throw validationError(errorMessage(error));
    }
  }
  return modelsDevApiToCatalog(payload);
}

interface CatalogArtifactContent {
  compactText: string;
  snapshotText: string;
  hashText: string;
  provenanceText: string;
  provenance: CatalogProvenance;
  catalog: Catalog;
  stats: CatalogStats;
}

function buildCatalogArtifacts(
  snapshotText: string,
  metadata: { source: string; fetchedAt: string },
): CatalogArtifactContent {
  let payload: unknown;
  try {
    payload = JSON.parse(snapshotText);
  } catch {
    throw new CatalogRefreshError("models.dev catalog payload is not valid JSON", "catalog-validation-failed");
  }
  const catalog = parseCatalogSnapshotPayload(payload);
  const compactText = serializeCompactCatalog(catalog);
  const compactSha256 = sha256Hex(compactText);
  const snapshotSha256 = sha256Hex(snapshotText);
  const stats = catalogStats(catalog);
  const provenance: CatalogProvenance = {
    schemaVersion: CATALOG_PROVENANCE_SCHEMA_VERSION,
    generator: "clopsie-ai-catalog",
    source: metadata.source,
    fetchedAt: metadata.fetchedAt,
    transformVersion: CATALOG_TRANSFORM_VERSION,
    counts: stats,
    upstreamSha256: snapshotSha256,
    snapshotSha256,
    compactSha256,
  };
  return {
    compactText,
    snapshotText,
    hashText: `${compactSha256}\n`,
    provenanceText: formatProvenance(provenance),
    provenance,
    catalog,
    stats,
  };
}

interface ArtifactWrite {
  path: string;
  content: string;
}

async function readOptional(fs: CatalogArtifactFileSystem, path: string): Promise<string | undefined> {
  try {
    return await fs.readFile(path);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function writeArtifactsTransactional(
  fs: CatalogArtifactFileSystem,
  dataDir: string,
  writes: ArtifactWrite[],
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  try {
    await fs.mkdir(dataDir, { recursive: true });
    for (const write of writes) {
      previous.set(write.path, await readOptional(fs, write.path));
    }
  } catch (error) {
    throw new CatalogRefreshError(
      `catalog artifact preparation failed: ${redactText(errorMessage(error))}`,
      "catalog-write-failed",
    );
  }

  const token = `${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const staged: Array<{ tmp: string; write: ArtifactWrite; moved: boolean }> = [];

  const cleanupTemp = async (): Promise<void> => {
    for (const item of staged) {
      if (item.moved) continue;
      try {
        await fs.unlink(item.tmp);
      } catch (error) {
        if (!isNotFound(error)) {
          // Best-effort cleanup; the original error is more useful.
        }
      }
    }
  };

  try {
    for (const write of writes) {
      const tmp = `${write.path}.tmp-${token}`;
      staged.push({ tmp, write, moved: false });
      await fs.writeFile(tmp, write.content);
    }
  } catch (error) {
    await cleanupTemp();
    throw new CatalogRefreshError(
      `catalog artifact staging failed: ${redactText(errorMessage(error))}`,
      "catalog-write-failed",
    );
  }

  try {
    for (const item of staged) {
      await fs.rename(item.tmp, item.write.path);
      item.moved = true;
    }
  } catch (error) {
    let rollbackFailure: unknown;
    for (const write of writes) {
      try {
        const prior = previous.get(write.path);
        if (prior === undefined) {
          try {
            await fs.unlink(write.path);
          } catch (unlinkError) {
            if (!isNotFound(unlinkError)) throw unlinkError;
          }
        } else {
          await fs.writeFile(write.path, prior);
        }
      } catch (rollbackError) {
        rollbackFailure = rollbackError;
      }
    }
    await cleanupTemp();
    const detail = redactText(errorMessage(error));
    if (rollbackFailure !== undefined) {
      throw new CatalogRefreshError(
        `catalog artifact write failed (${detail}); rollback also failed (${redactText(errorMessage(rollbackFailure))})`,
        "catalog-write-failed",
      );
    }
    throw new CatalogRefreshError(
      `catalog artifact write failed and was rolled back: ${detail}`,
      "catalog-write-failed",
    );
  }
}

function resolveFetchedAt(input?: CatalogTimeInput): string {
  const value = typeof input === "function" ? input() : input;
  if (value === undefined) return new Date().toISOString();
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    throw new CatalogRefreshError(`invalid timestamp provided: ${JSON.stringify(value)}`, "invalid-argument");
  }
  return date.toISOString();
}

function resolveCatalogTimeout(value: number | undefined): number {
  const timeoutMs = value ?? 30_000;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000) {
    throw new CatalogRefreshError("timeoutMs must be a number between 1 and 600000", "invalid-argument");
  }
  return timeoutMs;
}

function resolveFetch(fetchImpl?: FetchLike): FetchLike {
  if (fetchImpl) return fetchImpl;
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  if (typeof candidate === "function") return candidate as FetchLike;
  throw new CatalogRefreshError("no fetch implementation is available; inject fetch in the options", "catalog-network-error");
}

function validateCatalogFetchUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CatalogRefreshError("catalog refresh URL must be a valid HTTP or HTTPS URL", "invalid-argument");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CatalogRefreshError("catalog refresh URL must use http or https", "invalid-argument");
  }
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    throw new CatalogRefreshError(
      "catalog refresh URL must use https; plain http is only allowed for loopback hosts (localhost, 127.0.0.1, ::1)",
      "invalid-argument",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new CatalogRefreshError("catalog refresh URL must not contain credentials", "invalid-argument");
  }
  return url;
}

async function fetchCatalogText(options: CatalogRefreshOptions): Promise<{ text: string; url: string }> {
  const url = options.url ?? MODELS_DEV_API_URL;
  validateCatalogFetchUrl(url);
  const fetchImpl = resolveFetch(options.fetch);
  const timeoutMs = resolveCatalogTimeout(options.timeoutMs);
  const maxBytes = options.maxBytes ?? DEFAULT_CATALOG_MAX_BYTES;
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new CatalogRefreshError("maxBytes must be a positive number", "invalid-argument");
  }

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelledError = new CatalogRefreshError("catalog refresh was cancelled", "catalog-aborted");
  let rejectOnAbort: ((error: CatalogRefreshError) => void) | undefined;
  const abortPromise = options.signal
    ? new Promise<never>((_resolve, reject) => {
        rejectOnAbort = reject;
      })
    : null;
  const onAbort = (): void => {
    controller.abort();
    rejectOnAbort?.(cancelledError);
  };
  if (options.signal) {
    if (options.signal.aborted) {
      throw cancelledError;
    }
    options.signal.addEventListener("abort", onAbort, { once: true });
  }
  const timeoutError = new CatalogRefreshError(
    `models.dev catalog request timed out after ${timeoutMs} ms`,
    "catalog-timeout",
  );
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(timeoutError);
    }, timeoutMs);
  });

  try {
    const work = (async (): Promise<string> => {
      const { response } = await fetchWithRedirectLimit(
        fetchImpl,
        url,
        {
          method: "GET",
          headers: { Accept: "application/json", "User-Agent": "clopsie-ai-catalog" },
          signal: controller.signal,
        },
        {
          validateUrl: (next) => {
            try {
              validateCatalogFetchUrl(next.toString());
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              throw new CatalogRefreshError(
                `models.dev catalog redirect target is not allowed: ${detail}`,
                "catalog-invalid-redirect",
              );
            }
          },
          createError: (code, message) =>
            new CatalogRefreshError(
              code === "too-many-redirects"
                ? `models.dev catalog refresh exceeded the maximum of ${MAX_HTTP_REDIRECTS} redirects`
                : `models.dev catalog refresh redirect failed: ${message}`,
              code === "too-many-redirects" ? "catalog-too-many-redirects" : "catalog-invalid-redirect",
            ),
        },
      );
      if (!response.ok) {
        discardResponseBody(response);
        throw new CatalogRefreshError(
          `models.dev catalog refresh failed with HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}`,
          "catalog-http-error",
        );
      }
      return readResponseTextLimited(response, {
        maxBytes,
        signal: controller.signal,
        abort: () => controller.abort(),
        tooLarge: () =>
          new CatalogRefreshError(
            `models.dev catalog response is too large (exceeded maximum ${maxBytes} bytes)`,
            "catalog-too-large",
          ),
      });
    })();
    const text = await Promise.race(
      abortPromise ? [work, timeoutPromise, abortPromise] : [work, timeoutPromise],
    );
    if (options.signal?.aborted) throw cancelledError;
    return { text, url };
  } catch (error) {
    if (timedOut) throw timeoutError;
    if (options.signal?.aborted) {
      throw new CatalogRefreshError("catalog refresh was cancelled", "catalog-aborted");
    }
    if (error instanceof CatalogRefreshError) throw error;
    throw new CatalogRefreshError(
      `models.dev catalog request failed: ${redactText(errorMessage(error))}`,
      "catalog-network-error",
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener("abort", onAbort);
  }
}

async function commitCatalogArtifacts(
  fs: CatalogArtifactFileSystem,
  dataDir: string,
  artifacts: CatalogArtifactContent,
  includeSnapshot: boolean,
): Promise<CatalogUpdateResult> {
  const compactPath = join(dataDir, COMPACT_CATALOG_FILE);
  const snapshotPath = join(dataDir, CATALOG_SNAPSHOT_FILE);
  const hashPath = join(dataDir, CATALOG_HASH_FILE);
  const provenancePath = join(dataDir, CATALOG_PROVENANCE_FILE);

  let previousCompact: string | undefined;
  try {
    previousCompact = await readOptional(fs, compactPath);
  } catch (error) {
    throw new CatalogRefreshError(
      `catalog artifact preparation failed: ${redactText(errorMessage(error))}`,
      "catalog-write-failed",
    );
  }

  const writes: ArtifactWrite[] = [{ path: compactPath, content: artifacts.compactText }];
  if (includeSnapshot) writes.push({ path: snapshotPath, content: artifacts.snapshotText });
  writes.push({ path: hashPath, content: artifacts.hashText });
  writes.push({ path: provenancePath, content: artifacts.provenanceText });

  await writeArtifactsTransactional(fs, dataDir, writes);
  return {
    updated: previousCompact !== artifacts.compactText,
    compactPath,
    snapshotPath,
    hashPath,
    provenancePath,
    provenance: artifacts.provenance,
    stats: artifacts.stats,
  };
}

function assertDataDir(dataDir: unknown): string {
  if (typeof dataDir !== "string" || dataDir.trim() === "") {
    throw new CatalogRefreshError("dataDir is required", "invalid-argument");
  }
  return dataDir;
}

/**
 * Fetch models.dev api.json, validate it completely, and atomically replace
 * the bundled compact index, snapshot, hash, and provenance files. Any write
 * failure rolls back to the previous contents.
 */
export async function refreshCatalog(options: CatalogRefreshOptions): Promise<CatalogUpdateResult> {
  if (!options || typeof options !== "object") {
    throw new CatalogRefreshError("refresh options are required", "invalid-argument");
  }
  const dataDir = assertDataDir(options.dataDir);
  const fs = options.fs ?? nodeCatalogFileSystem;
  const fetched = await fetchCatalogText(options);
  const fetchedAt = resolveFetchedAt(options.now);
  const artifacts = buildCatalogArtifacts(fetched.text, { source: fetched.url, fetchedAt });
  return commitCatalogArtifacts(fs, dataDir, artifacts, true);
}

/**
 * Validate a supplied models.dev api.json snapshot and write the snapshot,
 * deterministic compact index, hash, and provenance files (used by
 * `catalog:build --from <api.json>`).
 */
export async function writeCatalogFromSnapshotText(
  snapshotText: string,
  options: CatalogImportOptions,
): Promise<CatalogUpdateResult> {
  const dataDir = assertDataDir(options?.dataDir);
  if (typeof snapshotText !== "string" || snapshotText.trim() === "") {
    throw new CatalogRefreshError("snapshotText must be a non-empty string", "invalid-argument");
  }
  const fs = options.fs ?? nodeCatalogFileSystem;
  const artifacts = buildCatalogArtifacts(snapshotText, {
    source: options.source ?? MODELS_DEV_API_URL,
    fetchedAt: resolveFetchedAt(options.fetchedAt),
  });
  return commitCatalogArtifacts(fs, dataDir, artifacts, true);
}

async function readExistingProvenance(
  fs: CatalogArtifactFileSystem,
  path: string,
): Promise<Partial<CatalogProvenance> | undefined> {
  try {
    const text = await readOptional(fs, path);
    if (text === undefined) return undefined;
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? (parsed as unknown as Partial<CatalogProvenance>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Regenerate the deterministic compact index from the stored snapshot,
 * validating first and rolling back on write failure. Preserves existing
 * provenance source/fetchedAt unless overrides are supplied.
 */
export async function regenerateCatalogFromSnapshot(
  options: CatalogBuildOptions,
): Promise<CatalogUpdateResult> {
  const dataDir = assertDataDir(options?.dataDir);
  const fs = options.fs ?? nodeCatalogFileSystem;
  const snapshotPath = options.snapshotPath ?? join(dataDir, CATALOG_SNAPSHOT_FILE);
  let snapshotText: string;
  try {
    snapshotText = await fs.readFile(snapshotPath);
  } catch (error) {
    if (isNotFound(error)) {
      throw new CatalogRefreshError(
        `catalog snapshot not found at ${snapshotPath}; run catalog:update or build --from an api.json snapshot first`,
        "catalog-snapshot-missing",
      );
    }
    throw new CatalogRefreshError(
      `catalog snapshot could not be read: ${redactText(errorMessage(error))}`,
      "catalog-write-failed",
    );
  }
  const existing = await readExistingProvenance(fs, join(dataDir, CATALOG_PROVENANCE_FILE));
  const existingSourceValue = existing?.source;
  const existingSource =
    typeof existingSourceValue === "string" && existingSourceValue.trim() !== ""
      ? existingSourceValue
      : undefined;
  const existingFetchedAtValue = existing?.fetchedAt;
  const existingFetchedAt =
    typeof existingFetchedAtValue === "string" && existingFetchedAtValue.trim() !== ""
      ? existingFetchedAtValue
      : undefined;
  const source = options.source ?? existingSource ?? MODELS_DEV_API_URL;
  const fetchedAt =
    options.now !== undefined ? resolveFetchedAt(options.now) : (existingFetchedAt ?? resolveFetchedAt());
  const artifacts = buildCatalogArtifacts(snapshotText, { source, fetchedAt });
  const result = await commitCatalogArtifacts(fs, dataDir, artifacts, false);
  return { ...result, snapshotPath };
}

/**
 * Verify hash, provenance, snapshot hash, counts, and deterministic
 * regeneration of the compact index from the snapshot.
 */
export async function verifyCatalogArtifacts(options: CatalogVerifyOptions): Promise<CatalogVerifyResult> {
  const dataDir = assertDataDir(options?.dataDir);
  const fs = options.fs ?? nodeCatalogFileSystem;
  const compactPath = join(dataDir, COMPACT_CATALOG_FILE);
  const snapshotPath = join(dataDir, CATALOG_SNAPSHOT_FILE);
  const hashPath = join(dataDir, CATALOG_HASH_FILE);
  const provenancePath = join(dataDir, CATALOG_PROVENANCE_FILE);

  const readRequired = async (path: string, label: string): Promise<string> => {
    try {
      return await fs.readFile(path);
    } catch (error) {
      if (isNotFound(error)) {
        throw new CatalogRefreshError(`catalog verification failed: ${label} not found at ${path}`, "catalog-verify-failed");
      }
      throw new CatalogRefreshError(
        `catalog verification failed: could not read ${label}: ${redactText(errorMessage(error))}`,
        "catalog-verify-failed",
      );
    }
  };

  const compactText = await readRequired(compactPath, COMPACT_CATALOG_FILE);
  const snapshotText = await readRequired(snapshotPath, CATALOG_SNAPSHOT_FILE);
  const hashText = await readRequired(hashPath, CATALOG_HASH_FILE);
  const provenanceText = await readRequired(provenancePath, CATALOG_PROVENANCE_FILE);

  let rawProvenance: unknown;
  try {
    rawProvenance = JSON.parse(provenanceText);
  } catch {
    throw new CatalogRefreshError("catalog verification failed: provenance is not valid JSON", "catalog-verify-failed");
  }
  if (!isRecord(rawProvenance)) {
    throw new CatalogRefreshError("catalog verification failed: provenance must be an object", "catalog-verify-failed");
  }
  const provenanceRecord: Record<string, unknown> = rawProvenance;
  const requiredProvenanceString = (key: string): string => {
    const value = provenanceRecord[key];
    if (typeof value !== "string" || value.trim() === "") {
      throw new CatalogRefreshError(`catalog verification failed: provenance.${key} must be a string`, "catalog-verify-failed");
    }
    return value;
  };
  const requiredProvenanceNumber = (key: string): number => {
    const value = provenanceRecord[key];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new CatalogRefreshError(`catalog verification failed: provenance.${key} must be a number`, "catalog-verify-failed");
    }
    return value;
  };

  const generator = requiredProvenanceString("generator");
  const source = requiredProvenanceString("source");
  const fetchedAt = requiredProvenanceString("fetchedAt");
  const transformVersion = requiredProvenanceNumber("transformVersion");
  const schemaVersion = requiredProvenanceNumber("schemaVersion");
  const upstreamSha256 = requiredProvenanceString("upstreamSha256");
  const snapshotSha256 = requiredProvenanceString("snapshotSha256");
  const compactSha256 = requiredProvenanceString("compactSha256");
  if (generator !== "clopsie-ai-catalog") {
    throw new CatalogRefreshError("catalog verification failed: unexpected provenance generator", "catalog-verify-failed");
  }
  if (schemaVersion !== CATALOG_PROVENANCE_SCHEMA_VERSION || transformVersion !== CATALOG_TRANSFORM_VERSION) {
    throw new CatalogRefreshError("catalog verification failed: unsupported provenance version", "catalog-verify-failed");
  }

  const actualCompactHash = sha256Hex(compactText);
  if (actualCompactHash !== compactSha256) {
    throw new CatalogRefreshError("catalog verification failed: compact catalog hash does not match provenance", "catalog-verify-failed");
  }
  if (hashText.trim() !== actualCompactHash) {
    throw new CatalogRefreshError("catalog verification failed: hash file does not match compact catalog", "catalog-verify-failed");
  }
  const actualSnapshotHash = sha256Hex(snapshotText);
  if (actualSnapshotHash !== snapshotSha256 || upstreamSha256 !== snapshotSha256) {
    throw new CatalogRefreshError("catalog verification failed: snapshot hash does not match provenance", "catalog-verify-failed");
  }

  let catalog: Catalog;
  try {
    catalog = validateCatalog(JSON.parse(compactText) as unknown);
  } catch (error) {
    throw new CatalogRefreshError(
      `catalog verification failed: compact catalog is invalid: ${redactText(errorMessage(error))}`,
      "catalog-verify-failed",
    );
  }
  const stats = catalogStats(catalog);
  const rawCounts = provenanceRecord.counts;
  if (!isRecord(rawCounts)) {
    throw new CatalogRefreshError("catalog verification failed: provenance.counts must be an object", "catalog-verify-failed");
  }
  if (rawCounts.providers !== stats.providers || rawCounts.models !== stats.models) {
    throw new CatalogRefreshError("catalog verification failed: provenance counts do not match compact catalog", "catalog-verify-failed");
  }

  let regenerated: CatalogArtifactContent;
  try {
    regenerated = buildCatalogArtifacts(snapshotText, { source, fetchedAt });
  } catch (error) {
    const detail = error instanceof Error ? error.message : errorMessage(error);
    throw new CatalogRefreshError(`catalog verification failed: snapshot cannot regenerate the catalog: ${redactText(detail)}`, "catalog-verify-failed");
  }
  if (regenerated.compactText !== compactText) {
    throw new CatalogRefreshError(
      "catalog verification failed: compact catalog is not in deterministic sync with the snapshot",
      "catalog-verify-failed",
    );
  }

  const provenance: CatalogProvenance = {
    schemaVersion,
    generator: "clopsie-ai-catalog",
    source,
    fetchedAt,
    transformVersion,
    counts: stats,
    upstreamSha256,
    snapshotSha256,
    compactSha256,
  };
  return {
    ok: true,
    compactPath,
    snapshotPath,
    hashPath,
    provenancePath,
    provenance,
    stats,
  };
}
