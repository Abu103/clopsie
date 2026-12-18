#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MODELS_DEV_API_URL,
  refreshCatalog,
  regenerateCatalogFromSnapshot,
  verifyCatalogArtifacts,
  writeCatalogFromSnapshotText,
  type CatalogUpdateResult,
} from "./refresh.js";

const HELP = `clopsie-ai-catalog - models.dev catalog refresh and verification

Usage:
  node dist/catalog-cli.js update [options]
  node dist/catalog-cli.js build [options]
  node dist/catalog-cli.js verify [options]

Commands:
  update   Fetch models.dev api.json, validate, and atomically replace the catalog,
           snapshot, hash, and provenance files. Rolls back on failure.
  build    Regenerate the deterministic compact index from the stored snapshot,
           or from a local api.json with --from <file>.
  verify   Check hash, provenance, snapshot hash, counts, and deterministic sync.

Options:
  --data-dir <dir>   Catalog data directory (default: package data/)
  --url <url>        Models.dev API URL (default: ${MODELS_DEV_API_URL})
  --from <file>      Local api.json snapshot for build
  --timeout-ms <ms>  Refresh timeout in milliseconds (default: 30000)
  --now <iso-date>   Fixed fetch timestamp for reproducible output
  --json             Print machine-readable JSON
  --help             Show this help

Network access happens only on explicit "update". No API keys are used or stored.`;

interface ParsedCliArgs {
  command?: string;
  dataDir: string;
  url: string;
  from?: string;
  timeoutMs?: number;
  now?: string;
  json: boolean;
  help: boolean;
}

function parseCliArgs(argv: string[]): ParsedCliArgs {
  const defaultDataDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "data");
  const parsed: ParsedCliArgs = {
    dataDir: defaultDataDir,
    url: MODELS_DEV_API_URL,
    json: false,
    help: false,
  };
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--data-dir" || arg === "--url" || arg === "--from" || arg === "--now" || arg === "--timeout-ms") {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      index += 1;
      if (arg === "--data-dir") parsed.dataDir = resolve(value);
      else if (arg === "--url") parsed.url = value;
      else if (arg === "--from") parsed.from = resolve(value);
      else if (arg === "--now") parsed.now = value;
      else {
        const timeoutMs = Number(value);
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`invalid --timeout-ms value: ${value}`);
        parsed.timeoutMs = timeoutMs;
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else if (parsed.command === undefined) {
      parsed.command = arg;
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
  }
  return parsed;
}

function printSummary(
  command: string,
  result: {
    updated: boolean;
    stats: { providers: number; models: number };
    provenance: { source: string; fetchedAt: string; compactSha256: string; snapshotSha256: string };
    compactPath: string;
  },
): void {
  process.stdout.write(
    `catalog ${command}: ${result.stats.providers} providers, ${result.stats.models} models\n` +
      `compact: ${result.compactPath}\n` +
      `updated: ${result.updated ? "yes" : "no"}\n` +
      `source: ${result.provenance.source}\n` +
      `fetchedAt: ${result.provenance.fetchedAt}\n` +
      `compactSha256: ${result.provenance.compactSha256}\n` +
      `snapshotSha256: ${result.provenance.snapshotSha256}\n`,
  );
}

export async function runCatalogCli(argv: string[]): Promise<number> {
  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`clopsie-ai-catalog: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (args.help || args.command === undefined) {
    process.stdout.write(`${HELP}\n`);
    return args.help ? 0 : 1;
  }

  try {
    if (args.command === "update") {
      const result = await refreshCatalog({
        dataDir: args.dataDir,
        url: args.url,
        ...(args.now === undefined ? {} : { now: args.now }),
        ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
      });
      if (args.json) process.stdout.write(`${JSON.stringify(result)}\n`);
      else printSummary("update", result);
      return 0;
    }
    if (args.command === "build") {
      let result: CatalogUpdateResult;
      if (args.from !== undefined) {
        const snapshotText = await readFile(args.from, "utf8");
        result = await writeCatalogFromSnapshotText(snapshotText, {
          dataDir: args.dataDir,
          source: args.url,
          ...(args.now === undefined ? {} : { fetchedAt: args.now }),
        });
      } else {
        result = await regenerateCatalogFromSnapshot({
          dataDir: args.dataDir,
          ...(args.now === undefined ? {} : { now: args.now }),
        });
      }
      if (args.json) process.stdout.write(`${JSON.stringify(result)}\n`);
      else printSummary("build", result);
      return 0;
    }
    if (args.command === "verify") {
      const result = await verifyCatalogArtifacts({ dataDir: args.dataDir });
      if (args.json) process.stdout.write(`${JSON.stringify(result)}\n`);
      else {
        process.stdout.write(
          `catalog verify: ok (${result.stats.providers} providers, ${result.stats.models} models)\n` +
            `compactSha256: ${result.provenance.compactSha256}\n` +
            `snapshotSha256: ${result.provenance.snapshotSha256}\n`,
        );
      }
      return 0;
    }
    process.stderr.write(`clopsie-ai-catalog: unknown command "${args.command}"\n`);
    return 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`clopsie-ai-catalog: ${message}\n`);
    return 1;
  }
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : "";
const bunMain = (import.meta as ImportMeta & { main?: boolean }).main === true;
if (bunMain || invoked === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCatalogCli(process.argv.slice(2));
}
