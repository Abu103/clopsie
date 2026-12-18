import { mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CatalogRefreshError,
  CATALOG_HASH_FILE,
  CATALOG_PROVENANCE_FILE,
  CATALOG_SNAPSHOT_FILE,
  COMPACT_CATALOG_FILE,
  MAX_HTTP_REDIRECTS,
  modelsDevApiToCatalog,
  parseCatalogSnapshotPayload,
  refreshCatalog,
  regenerateCatalogFromSnapshot,
  serializeCompactCatalog,
  sha256Hex,
  validateCatalog,
  verifyCatalogArtifacts,
  writeCatalogFromSnapshotText,
  type CatalogArtifactFileSystem,
  type FetchLike,
  type FetchLikeResponse,
} from "../src/index.js";

const upstreamObject = {
  zeta: {
    id: "zeta",
    name: "Zeta AI",
    api: "https://zeta.example/v1",
    npm: "@ai-sdk/openai-compatible",
    env: ["ZETA_API_KEY"],
    doc: "ignored field",
    models: {
      m2: { id: "m2", name: "Model Two", cost: { input: 1 } },
      m1: { id: "m1", name: "Model One" },
    },
  },
  alpha: {
    id: "alpha",
    name: "Alpha AI",
    api: "https://alpha.example/v1",
    env: ["ALPHA_API_KEY"],
    models: {
      z1: { id: "z1", name: "Zeta Model" },
    },
  },
};

const expectedCatalog = [
  {
    id: "alpha",
    name: "Alpha AI",
    api: "https://alpha.example/v1",
    env: ["ALPHA_API_KEY"],
    models: [{ id: "z1", name: "Zeta Model" }],
  },
  {
    id: "zeta",
    name: "Zeta AI",
    api: "https://zeta.example/v1",
    npm: "@ai-sdk/openai-compatible",
    env: ["ZETA_API_KEY"],
    models: [
      { id: "m1", name: "Model One" },
      { id: "m2", name: "Model Two" },
    ],
  },
];

const upstreamText = JSON.stringify(upstreamObject);
const secondUpstreamObject = {
  beta: {
    id: "beta",
    name: "Beta AI",
    api: "https://beta.example/v1",
    models: { b1: { id: "b1", name: "Beta One" } },
  },
};
const secondUpstreamText = JSON.stringify(secondUpstreamObject);

const realFs: CatalogArtifactFileSystem = {
  async mkdir(path, options) {
    await mkdir(path, options);
  },
  async readFile(path) {
    return readFile(path, "utf8");
  },
  async writeFile(path, data) {
    await writeFile(path, data, "utf8");
  },
  async rename(from, to) {
    await rename(from, to);
  },
  async unlink(path) {
    await unlink(path);
  },
};

function fakeFetch(text: string, status = 200, statusText = ""): FetchLike {
  return async (): Promise<FetchLikeResponse> => ({
    ok: status >= 200 && status < 300,
    status,
    statusText,
    async text() {
      return text;
    },
  });
}

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "clopsie-catalog-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function readArtifacts(dir: string): Promise<Record<string, string>> {
  return {
    compact: await readFile(join(dir, COMPACT_CATALOG_FILE), "utf8"),
    snapshot: await readFile(join(dir, CATALOG_SNAPSHOT_FILE), "utf8"),
    hash: await readFile(join(dir, CATALOG_HASH_FILE), "utf8"),
    provenance: await readFile(join(dir, CATALOG_PROVENANCE_FILE), "utf8"),
  };
}

describe("models.dev catalog transform", () => {
  it("validates live api.json payloads and sorts providers and models deterministically", () => {
    const catalog = modelsDevApiToCatalog(upstreamObject);
    expect(catalog).toEqual(expectedCatalog);
    expect(parseCatalogSnapshotPayload(upstreamObject)).toEqual(expectedCatalog);
    expect(parseCatalogSnapshotPayload(validateCatalog(expectedCatalog))).toEqual(expectedCatalog);
    expect(serializeCompactCatalog(catalog)).toBe(`${JSON.stringify(expectedCatalog)}\n`);
  });

  it("rejects malformed api.json payloads before replacement", () => {
    expect(() => modelsDevApiToCatalog({})).toThrow(/no providers/);
    expect(() => modelsDevApiToCatalog([])).toThrow(/JSON object/);
    expect(() =>
      modelsDevApiToCatalog({ demo: { id: "demo", name: "Demo", models: {} } }),
    ).toThrow(/at least one model/);
    expect(() =>
      modelsDevApiToCatalog({
        demo: { id: "demo", name: "Demo", models: { m: { id: "m", name: "" } } },
      }),
    ).toThrow(/non-empty string/);
    expect(() =>
      modelsDevApiToCatalog({
        demo: { id: "demo", name: "Demo", env: "DEMO_KEY", models: { m: { id: "m", name: "M" } } },
      }),
    ).toThrow(/array of non-empty strings/);
  });
});

describe("catalog refresh", () => {
  it("fetches, validates, writes snapshot/hash/provenance/compact, and verifies", async () => {
    const dir = await makeTempDir();
    const result = await refreshCatalog({
      dataDir: dir,
      fetch: fakeFetch(upstreamText),
      now: "2026-12-18T12:34:56.000Z",
      url: "https://models.dev/api.json",
    });

    expect(result.updated).toBe(true);
    expect(result.stats).toEqual({ providers: 2, models: 3 });
    expect(result.provenance.generator).toBe("clopsie-ai-catalog");
    expect(result.provenance.source).toBe("https://models.dev/api.json");
    expect(result.provenance.fetchedAt).toBe("2026-12-18T12:34:56.000Z");
    expect(result.provenance.counts).toEqual({ providers: 2, models: 3 });

    const artifacts = await readArtifacts(dir);
    expect(artifacts.snapshot).toBe(upstreamText);
    expect(artifacts.compact).toBe(`${JSON.stringify(expectedCatalog)}\n`);
    expect(artifacts.hash.trim()).toBe(sha256Hex(artifacts.compact));
    expect(result.provenance.compactSha256).toBe(sha256Hex(artifacts.compact));
    expect(result.provenance.snapshotSha256).toBe(sha256Hex(upstreamText));
    expect(result.provenance.upstreamSha256).toBe(sha256Hex(upstreamText));
    expect(JSON.parse(artifacts.provenance)).toEqual(result.provenance);
    expect(validateCatalog(JSON.parse(artifacts.compact))).toEqual(expectedCatalog);

    const verified = await verifyCatalogArtifacts({ dataDir: dir });
    expect(verified.ok).toBe(true);
    expect(verified.stats).toEqual({ providers: 2, models: 3 });
    expect(verified.provenance).toEqual(result.provenance);
  });

  it("writes byte-identical compact output across repeated and reordered refreshes", async () => {
    const dir = await makeTempDir();
    const first = await refreshCatalog({
      dataDir: dir,
      fetch: fakeFetch(upstreamText),
      now: "2026-12-18T12:34:56.000Z",
    });
    const firstArtifacts = await readArtifacts(dir);

    const second = await refreshCatalog({
      dataDir: dir,
      fetch: fakeFetch(upstreamText),
      now: "2026-12-18T12:34:56.000Z",
    });
    expect(second.updated).toBe(false);
    expect(second.provenance).toEqual(first.provenance);
    expect(await readArtifacts(dir)).toEqual(firstArtifacts);

    const reorderedDir = await makeTempDir();
    const reordered = { alpha: upstreamObject.alpha, zeta: upstreamObject.zeta };
    const reorderedResult = await refreshCatalog({
      dataDir: reorderedDir,
      fetch: fakeFetch(JSON.stringify(reordered)),
      now: "2026-12-18T12:34:56.000Z",
    });
    expect(reorderedResult.updated).toBe(true);
    expect(await readFile(reorderedResult.compactPath, "utf8")).toBe(firstArtifacts.compact);
  });

  it("rolls back all artifacts when a write/rename fails", async () => {
    const dir = await makeTempDir();
    await refreshCatalog({ dataDir: dir, fetch: fakeFetch(upstreamText), now: "2026-12-01T00:00:00.000Z" });
    const before = await readArtifacts(dir);
    const beforeVerify = await verifyCatalogArtifacts({ dataDir: dir });

    const failingFs: CatalogArtifactFileSystem = {
      ...realFs,
      async rename(from, to) {
        if (to.endsWith(CATALOG_PROVENANCE_FILE)) {
          throw Object.assign(new Error("simulated rename failure"), { code: "EIO" });
        }
        await realFs.rename(from, to);
      },
    };

    await expect(
      refreshCatalog({
        dataDir: dir,
        fetch: fakeFetch(secondUpstreamText),
        fs: failingFs,
        now: "2026-12-18T00:00:00.000Z",
      }),
    ).rejects.toMatchObject({ code: "catalog-write-failed" });
    await expect(
      refreshCatalog({
        dataDir: dir,
        fetch: fakeFetch(secondUpstreamText),
        fs: failingFs,
        now: "2026-12-18T00:00:00.000Z",
      }),
    ).rejects.toThrow(/rolled back/i);

    expect(await readArtifacts(dir)).toEqual(before);
    const afterVerify = await verifyCatalogArtifacts({ dataDir: dir });
    expect(afterVerify.provenance).toEqual(beforeVerify.provenance);
    const entries = await readdir(dir);
    expect(entries.sort()).toEqual(
      [CATALOG_HASH_FILE, CATALOG_PROVENANCE_FILE, CATALOG_SNAPSHOT_FILE, COMPACT_CATALOG_FILE].sort(),
    );
  });

  it("leaves existing artifacts untouched when validation, HTTP, or network fails", async () => {
    const dir = await makeTempDir();
    await refreshCatalog({ dataDir: dir, fetch: fakeFetch(upstreamText), now: "2026-12-01T00:00:00.000Z" });
    const before = await readArtifacts(dir);

    await expect(
      refreshCatalog({
        dataDir: dir,
        fetch: fakeFetch(JSON.stringify({ broken: { id: "broken", name: "", models: {} } })),
      }),
    ).rejects.toMatchObject({ code: "catalog-validation-failed" });
    expect(await readArtifacts(dir)).toEqual(before);

    await expect(
      refreshCatalog({
        dataDir: dir,
        fetch: fakeFetch("not json"),
      }),
    ).rejects.toMatchObject({ code: "catalog-validation-failed" });
    expect(await readArtifacts(dir)).toEqual(before);

    await expect(
      refreshCatalog({ dataDir: dir, fetch: fakeFetch("down", 503, "Service Unavailable") }),
    ).rejects.toMatchObject({ code: "catalog-http-error" });
    expect(await readArtifacts(dir)).toEqual(before);

    await expect(
      refreshCatalog({
        dataDir: dir,
        fetch: async () => {
          throw new Error("network down");
        },
      }),
    ).rejects.toMatchObject({ code: "catalog-network-error" });
    expect(await readArtifacts(dir)).toEqual(before);
  });

  it("times out a hanging refresh fetch", async () => {
    const dir = await makeTempDir();
    const hangingFetch: FetchLike = (_url, init) =>
      new Promise<FetchLikeResponse>((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true },
        );
      });
    let caught: unknown;
    try {
      await refreshCatalog({ dataDir: dir, fetch: hangingFetch, timeoutMs: 20 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CatalogRefreshError);
    const timeoutError = caught as CatalogRefreshError;
    expect(timeoutError.code).toBe("catalog-timeout");
    expect(timeoutError.message).toContain("timed out after 20 ms");
  });

  it("reassembles streamed catalog responses in chunks", async () => {
    const dir = await makeTempDir();
    const parts = [upstreamText.slice(0, 12), Buffer.from(upstreamText.slice(12), "utf8")];
    const streamedFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      async text() {
        throw new Error("text() must not be called for a streamed body");
      },
      body: (async function* () {
        for (const part of parts) yield part;
      })(),
    });
    const result = await refreshCatalog({
      dataDir: dir,
      fetch: streamedFetch,
      now: "2026-12-18T12:34:56.000Z",
      url: "https://models.dev/api.json",
    });
    expect(result.stats).toEqual({ providers: 2, models: 3 });
    expect(await readFile(result.snapshotPath, "utf8")).toBe(upstreamText);
  });

  it("aborts streamed catalog responses as soon as the byte limit is exceeded", async () => {
    const dir = await makeTempDir();
    let aborted = false;
    let cancelled = false;
    let reads = 0;
    const oversizedFetch: FetchLike = async (_url, init) => {
      init.signal.addEventListener(
        "abort",
        () => {
          aborted = true;
        },
        { once: true },
      );
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { "content-type": "application/json" },
        async text() {
          throw new Error("text() must not be called for a streamed body");
        },
        body: {
          getReader() {
            return {
              async read() {
                reads += 1;
                return { done: false, value: "x".repeat(64) };
              },
              cancel() {
                cancelled = true;
                return Promise.resolve();
              },
              releaseLock() {},
            };
          },
        },
      };
    };
    await expect(
      refreshCatalog({ dataDir: dir, fetch: oversizedFetch, maxBytes: 100 }),
    ).rejects.toMatchObject({ code: "catalog-too-large" });
    expect(reads).toBe(2);
    expect(aborted).toBe(true);
    expect(cancelled).toBe(true);
    expect(await readdir(dir)).toEqual([]);
  });

  it("counts UTF-8 bytes rather than UTF-16 code units for the streamed cap", async () => {
    const dir = await makeTempDir();
    const multibyteFetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      async text() {
        return "你好";
      },
      body: (async function* () {
        yield "你好";
      })(),
    });
    // "你好" is 6 UTF-8 bytes but only 2 UTF-16 code units.
    await expect(
      refreshCatalog({ dataDir: dir, fetch: multibyteFetch, maxBytes: 5 }),
    ).rejects.toMatchObject({ code: "catalog-too-large" });
  });

  it("caps catalog refresh redirects and rejects redirect loops", async () => {
    const dir = await makeTempDir();
    const calls: Array<{ url: string; redirect?: string }> = [];
    const loopingFetch: FetchLike = async (url, init) => {
      calls.push({ url, redirect: init.redirect });
      return {
        ok: false,
        status: 302,
        statusText: "Found",
        headers: { location: `https://models.dev/redirect-${calls.length}` },
        text: async () => "",
      };
    };
    await expect(refreshCatalog({ dataDir: dir, fetch: loopingFetch })).rejects.toMatchObject({
      code: "catalog-too-many-redirects",
    });
    expect(calls).toHaveLength(MAX_HTTP_REDIRECTS + 1);
    expect(calls.every((call) => call.redirect === "manual")).toBe(true);
  });

  it("keeps timeouts working while reading a streamed body", async () => {
    const dir = await makeTempDir();
    let aborted = false;
    const hangingBodyFetch: FetchLike = async (_url, init) => {
      init.signal.addEventListener(
        "abort",
        () => {
          aborted = true;
        },
        { once: true },
      );
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async text() {
          return "";
        },
        body: {
          getReader() {
            return {
              read() {
                return new Promise<{ done: boolean; value?: Uint8Array | string }>((_resolve, reject) => {
                  init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
                });
              },
              cancel() {
                return Promise.resolve();
              },
              releaseLock() {},
            };
          },
        },
      };
    };
    await expect(
      refreshCatalog({ dataDir: dir, fetch: hangingBodyFetch, timeoutMs: 25 }),
    ).rejects.toMatchObject({ code: "catalog-timeout" });
    expect(aborted).toBe(true);
  });

  it("aborts a streamed catalog body when the caller signal is aborted", async () => {
    const dir = await makeTempDir();
    const controller = new AbortController();
    let cancelled = false;
    const hangingBodyFetch: FetchLike = async (_url, init) => {
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        async text() {
          return "";
        },
        body: {
          getReader() {
            return {
              read() {
                return new Promise<{ done: boolean; value?: Uint8Array | string }>((_resolve, reject) => {
                  init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
                });
              },
              cancel() {
                cancelled = true;
                return Promise.resolve();
              },
              releaseLock() {},
            };
          },
        },
      };
    };
    const pending = refreshCatalog({
      dataDir: dir,
      fetch: hangingBodyFetch,
      signal: controller.signal,
    }).catch((caught: unknown) => caught);
    setTimeout(() => controller.abort(), 10);
    const error = await pending;
    expect(error).toBeInstanceOf(CatalogRefreshError);
    expect(error).toMatchObject({ code: "catalog-aborted" });
    expect(cancelled).toBe(true);
  });
});

describe("catalog regeneration and verification", () => {
  it("regenerates the deterministic compact index from the snapshot and preserves provenance", async () => {
    const dir = await makeTempDir();
    const first = await refreshCatalog({
      dataDir: dir,
      fetch: fakeFetch(upstreamText),
      now: "2026-12-01T00:00:00.000Z",
    });
    const compactPath = join(dir, COMPACT_CATALOG_FILE);
    const originalCompact = await readFile(compactPath, "utf8");
    await writeFile(compactPath, "tampered\n", "utf8");

    const regenerated = await regenerateCatalogFromSnapshot({ dataDir: dir });
    expect(regenerated.updated).toBe(true);
    expect(regenerated.provenance).toEqual(first.provenance);
    expect(await readFile(compactPath, "utf8")).toBe(originalCompact);
    const verified = await verifyCatalogArtifacts({ dataDir: dir });
    expect(verified.ok).toBe(true);
  });

  it("imports a local api.json snapshot and produces deterministic artifacts", async () => {
    const dir = await makeTempDir();
    const result = await writeCatalogFromSnapshotText(upstreamText, {
      dataDir: dir,
      source: "local:api.json",
      fetchedAt: "2026-12-18T00:00:00.000Z",
    });
    expect(result.updated).toBe(true);
    expect(result.provenance.source).toBe("local:api.json");
    expect(await readFile(join(dir, COMPACT_CATALOG_FILE), "utf8")).toBe(
      `${JSON.stringify(expectedCatalog)}\n`,
    );
    expect(await readFile(join(dir, CATALOG_SNAPSHOT_FILE), "utf8")).toBe(upstreamText);
    const verified = await verifyCatalogArtifacts({ dataDir: dir });
    expect(verified.stats).toEqual({ providers: 2, models: 3 });

    const missingDir = await makeTempDir();
    await expect(regenerateCatalogFromSnapshot({ dataDir: missingDir })).rejects.toMatchObject({
      code: "catalog-snapshot-missing",
    });
  });

  it("detects tampered compact files, hashes, snapshots, and provenance counts", async () => {
    const dir = await makeTempDir();
    await refreshCatalog({ dataDir: dir, fetch: fakeFetch(upstreamText), now: "2026-12-01T00:00:00.000Z" });
    const compactPath = join(dir, COMPACT_CATALOG_FILE);
    const hashPath = join(dir, CATALOG_HASH_FILE);
    const snapshotPath = join(dir, CATALOG_SNAPSHOT_FILE);
    const provenancePath = join(dir, CATALOG_PROVENANCE_FILE);
    const original = await readArtifacts(dir);

    await writeFile(compactPath, original.compact.replace("Alpha AI", "Tampered"), "utf8");
    await expect(verifyCatalogArtifacts({ dataDir: dir })).rejects.toMatchObject({
      code: "catalog-verify-failed",
    });
    await writeFile(compactPath, original.compact, "utf8");
    await writeFile(hashPath, `${"0".repeat(64)}\n`, "utf8");
    await expect(verifyCatalogArtifacts({ dataDir: dir })).rejects.toMatchObject({
      code: "catalog-verify-failed",
    });
    await writeFile(hashPath, original.hash, "utf8");
    await writeFile(snapshotPath, `${original.snapshot} `, "utf8");
    await expect(verifyCatalogArtifacts({ dataDir: dir })).rejects.toMatchObject({
      code: "catalog-verify-failed",
    });
    await writeFile(snapshotPath, original.snapshot, "utf8");
    const provenance = JSON.parse(original.provenance) as Record<string, unknown>;
    provenance.counts = { providers: 99, models: 99 };
    await writeFile(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, "utf8");
    await expect(verifyCatalogArtifacts({ dataDir: dir })).rejects.toMatchObject({
      code: "catalog-verify-failed",
    });
  });
});
