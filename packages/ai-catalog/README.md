# @clopsie/ai-catalog

Offline catalog data, provider adapters, explicit connection tests, text/AREC analysis, and validated models.dev refresh for the Clopsie Windows CLI and shared contract tests.

Zero new runtime dependencies: only Node built-ins and the existing TypeScript/Vitest dev tooling.

## Catalog index

- `data/models-dev.catalog.json`: compact index of 332 providers and 10,353 model offerings from models.dev (MIT).
- `loadBundledCatalog()`: reads and validates the bundled index.
- `validateCatalog(input)`: validates untrusted catalog data before replacing the cached index.
- `searchCatalog(catalog, query, limit)`: case-insensitive provider and model search.
- `catalogStats(catalog)`: provider and model counts.

## Provider adapters

Three editable protocols are supported through one config shape:

- `openai-chat-completions`
- `anthropic-messages`
- `google-gemini-generate-content`

```ts
import {
  buildProviderRequest,
  createMemorySecretProvider,
  executeProviderRequest,
  parseOpenAiChatResponse,
  testProviderConnection,
  validateProviderConfig,
  type ProviderConfig,
} from "@clopsie/ai-catalog";

const config: ProviderConfig = {
  protocol: "openai-chat-completions",
  endpoint: "https://api.openai.com/v1", // editable base or full endpoint
  model: "gpt-4.1-mini",                 // editable
  secretRef: "OPENAI_API_KEY",           // secret NAME, never the key value
  headers: { "X-App": "clopsie" },       // extra non-secret headers
  timeoutMs: 30_000,
  maxOutputTokens: 512,
  temperature: 0.2,
  maxTokensField: "max_tokens",          // or "max_completion_tokens"
};
```

Endpoint path rules:

- OpenAI-compatible: root appends `/v1/chat/completions`; a base path appends `/chat/completions`; a full `/chat/completions` endpoint (including Azure-style `?api-version=...`) is preserved.
- Anthropic: root appends `/v1/messages`; `/v1` appends `/messages`; a full `/messages` endpoint is preserved. Default header `anthropic-version: 2023-06-01` can be overridden in `headers`.
- Gemini: root appends `/v1beta/models/{model}:generateContent`; `/v1beta` or `/v1` appends `/models/{model}:generateContent`; `{model}` placeholders and full `:generateContent` endpoints are supported. The API key goes in `x-goog-api-key`, never the URL.

Exports:

- `validateProviderConfig(input)`: runtime validation of untrusted config. Rejects secret fields, auth headers, credentials/userinfo in URLs, sensitive query keys, secret placeholders, invalid protocols/headers/limits, and plain `http:` endpoints unless the host is loopback (`localhost`, `127.0.0.1`, or `::1`).
- `buildProviderUrl(config)`: effective endpoint URL.
- `buildProviderRequest(config, request, apiKey?)`: pure request builder returning `{ url, method, headers, body }`. Passing `apiKey` is only for direct fetch use; use `executeProviderRequest` for normal calls. `redactHttpRequest(request)` produces a safe diagnostic view.
- `parseOpenAiChatResponse(payload)`, `parseAnthropicMessagesResponse(payload)`, `parseGeminiGenerateContentResponse(payload)`, `parseProviderResponse(protocol, payload)`: offline response parsers returning `{ text, model?, usage?, finishReason? }`.
- `inferProviderProtocol({ id?, npm? })`: suggests a protocol from a catalog provider entry; users can still override everything.
- `executeProviderRequest(config, request, options)`: resolves the secret via the host provider, sends the request with an explicit timeout, follows at most 5 validated redirects (stripping credential headers cross-origin), streams the reply with a 2 MiB byte cap that aborts as soon as it is exceeded, parses the response, and redacts the key from returned text. Throws safe `ProviderError` values (`code`, optional `status`, `provider`, `retryable`).
- `testProviderConnection(config, options)`: explicit connection test using injected `fetch` and `secretProvider`, default timeout `DEFAULT_TIMEOUT_MS` (30 s), minimal prompt, bounded output, returns `{ ok, protocol, model, endpoint, latencyMs, reply, responseModel, usage?, finishReason? }`. No network call happens unless this or `analyzeInput`/`executeProviderRequest` is explicitly called.

`options` for execution/connection/analysis:

```ts
{
  fetch?: FetchLike;             // injected fetch for tests and host control
  secretProvider?: SecretProvider;
  timeoutMs?: number;            // explicit timeout, also configurable on config
  signal?: AbortSignal;
}
```

TLS/network errors, non-2xx responses, timeouts, invalid JSON, and malformed responses produce `ProviderError` with clear messages and no API keys. `fetch` is never called before config validation and secret resolution.

## Secret handling policy

- Hosts pass a `SecretProvider` (`getSecret(ref)`). Keys stay in memory or the host's protected store.
- `MemorySecretProvider` / `createMemorySecretProvider(initial?)` is the memory-only default. `JSON.stringify` and enumerable properties expose only ref names, never values.
- `createEnvSecretProvider(env?)` is an explicit opt-in helper for CLI hosts; adapters never read `process.env` implicitly.
- Config objects hold only `secretRef`. `assertNoSecretsInConfig(value)`, `findSecretFields(value)`, and `serializeProviderConfig(config)` reject secret fields, auth headers, and key-like values before persistence.
- `resolveSecret(secretProvider, ref)` resolves a reference and fails with `missing-credential` without leaking provider error details.
- Redaction helpers: `redactText(text, secrets?)`, `redactUrl(url, secrets?)`, `redactHeaders(headers, secrets?)`, `redactValue(value, secrets?)`, `redactHttpRequest(request)`, plus `REDACTED` and `isSensitiveFieldName(name)`.

## Text and AREC analysis

`analyzeInput(config, input, options)` accepts visible text or AREC metadata only. It validates the input before resolving any secret or calling fetch.

```ts
import { analyzeInput } from "@clopsie/ai-catalog";

const result = await analyzeInput(config, { kind: "text", text: "Visible transcript text" }, {
  secretProvider,
  fetch,
});

const arecResult = await analyzeInput(config, {
  kind: "arec-metadata",
  metadata: {
    metadata: { recording_id, title, duration_ms, capture },
    status: { stage: "ready", message: "Ready" },
    transcript: { segments: [{ start_ms: 1000, text: "This button is broken" }] },
    keyMoments: [{ t_ms: 12961, caption: "Clicks Save", source: "click" }],
    captureGaps: ["No audio track"],
  },
}, { secretProvider, fetch });
```

- `kind: "text"` accepts a non-empty visible text string.
- `kind: "arec-metadata"` accepts a plain JSON metadata object or a JSON object string. Only whitelisted metadata fields (title, recording id, timing, status, transcript segments, key moments, capture gaps, evidence boundaries, transcription/planner info) are serialized into the prompt.
- `buildAnalysisPrompt(input, options)` returns `{ messages, inputKind, inputCharacters }` for callers that need the provider request separately.
- `extractArecMetadataForPrompt(metadata)` exposes the whitelisted metadata prompt object.
- Guard rejects video/binary inputs before any provider call: `kind` values such as `video`, `mp4`, `file`, `binary`; MP4/video file paths under path/video/media/input-like fields; binary buffers, typed arrays, ArrayBuffers, Blobs, NUL bytes, data video URIs, and MP4 `ftyp` headers. Oversized inputs are rejected (`maxInputChars`, default `200_000`).
- `AnalysisInputError` has code `analysis-input-rejected`.
- Prompt messages state that only visible text or AREC metadata is attached and never claim video or screenshots were inspected. Video is never uploaded.

## Validated catalog refresh

Data files written in the target data directory:

- `models-dev.snapshot.json`: raw validated models.dev `api.json` payload fetched on explicit update.
- `models-dev.catalog.json`: deterministic compact index, sorted providers and models, single-line JSON with trailing newline.
- `models-dev.catalog.sha256`: SHA-256 of the compact index.
- `models-dev.provenance.json`: source URL, `fetchedAt`, transform/schema versions, provider/model counts, upstream/snapshot/compact SHA-256 hashes.

API:

- `modelsDevApiToCatalog(payload)`: validates a live `api.json` object and builds the sorted compact catalog.
- `parseCatalogSnapshotPayload(payload)`: parses either an api.json object or a compact array snapshot.
- `serializeCompactCatalog(catalog)` and `sha256Hex(text)`: deterministic serialization and hashing.
- `refreshCatalog({ dataDir, fetch?, url?, now?, timeoutMs?, signal?, fs?, maxBytes? })`: fetch with timeout, a 5-redirect cap, and a streamed 32 MiB byte cap (`timeout`, abort signal, and size overflow cancel the request), validate fully before touching disk, then transactionally replace snapshot/compact/hash/provenance. Any write/rename failure rolls back all four files to their previous contents. Validation/HTTP/network/timeout failure leaves existing files untouched. Returns `{ updated, compactPath, snapshotPath, hashPath, provenancePath, provenance, stats }`.
- `regenerateCatalogFromSnapshot({ dataDir, snapshotPath?, now?, source?, fs? })`: validates the stored snapshot, regenerates the deterministic compact index, hash, and provenance (preserving existing source/fetchedAt unless overridden), with rollback on write failure.
- `writeCatalogFromSnapshotText(snapshotText, { dataDir, source?, fetchedAt?, fs? })`: import/validate a local api.json snapshot and write all artifacts.
- `verifyCatalogArtifacts({ dataDir, fs? })`: checks hash file, provenance versions/counts/hashes, snapshot hash, and deterministic regeneration of the compact index from the snapshot.
- Errors are `CatalogRefreshError` with codes such as `catalog-validation-failed`, `catalog-http-error`, `catalog-network-error`, `catalog-timeout`, `catalog-too-large`, `catalog-too-many-redirects`, `catalog-invalid-redirect`, `catalog-write-failed`, `catalog-snapshot-missing`, and `catalog-verify-failed`.

Package scripts (run from `packages/ai-catalog`, or filter with pnpm):

- `catalog:update`: build then fetch live models.dev api.json and write validated artifacts.
- `catalog:build`: build then regenerate compact index from the stored snapshot, or use `-- --from <api.json>` to import a local snapshot.
- `catalog:verify`: build then verify hashes, provenance, and deterministic sync.
- `catalog:test`: runs the offline refresh/rollback/verification tests.

Direct CLI entry after build:

```bash
node packages/ai-catalog/dist/catalog-cli.js update
node packages/ai-catalog/dist/catalog-cli.js build --from path/to/api.json
node packages/ai-catalog/dist/catalog-cli.js verify
```

CLI flags: `--data-dir <dir>`, `--url <url>`, `--from <file>`, `--timeout-ms <ms>`, `--now <iso>`, `--json`, `--help`.

Refresh updates `packages/ai-catalog/data/models-dev.catalog.json`. The parent coordinator owns the Android asset copy at `android/app/src/main/assets/models-dev.catalog.json`; copy the regenerated compact index there during integration when refreshing bundled catalog data. Root `package.json` is also parent-owned; add root aliases for `catalog:update`, `catalog:build`, `catalog:verify`, and `catalog:test` if desired.

## Tests

`test/catalog.test.ts` covers bundled catalog/validation/search; `test/providers.test.ts` covers request builders, parsers, connection tests, timeouts, safe errors; `test/redaction.test.ts` covers redaction and credential policy; `test/analysis.test.ts` covers input guards and analysis requests; `test/catalog-refresh.test.ts` covers validation, refresh, rollback, deterministic regeneration, and verification.
