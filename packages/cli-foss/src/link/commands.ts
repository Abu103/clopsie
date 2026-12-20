import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  BroadcastBeaconDiscovery,
  createLinkNode,
  defaultLinkStateDir,
  diagnoseDiscovery,
  LINK_DEFAULT_PORT,
  MdnsDiscovery,
  sanitizeDisplayText,
  SubnetSweepDiscovery,
  TailscaleDiscovery,
  type DiscoverOptions,
  type DiscoveredPeer,
  type DiscoveryReport,
  type DiscoverySourceResult,
  type LinkCancelEvent,
  type LinkDevice,
  type LinkListenHandle,
  type LinkNodeOptions,
  type LinkPairingInvite,
  type LinkStatus,
  type LinkTextEvent,
  type LinkTransferEvent,
  type MdnsDiscoveryService,
  type OfferMessage,
  type PairedPeerRecord,
  type PairingCode,
  type PairWithPeerOptions,
  type PeerTarget,
  type PullResult,
  type SendBundleOptions,
  type SendBundleResult,
  type SendFileOptions,
  type SendOptions,
  type SendTransferResult,
  type TextMessage,
  type TransportPreference,
} from "@clopsie/link-core";
import type { LinkCommand } from "../args.js";
import { errorMessage } from "../ai/redact.js";
import { VERSION } from "../help.js";

/** Minimal LinkNode surface used by the CLI, injectable for tests. */
export interface LinkNodeLike {
  readonly device: LinkDevice;
  readonly fingerprint: string;
  readonly stateDir: string;
  readonly destinationDir: string;
  beginPairing(options?: {
    ttlMs?: number;
    maxAttempts?: number;
    codeLength?: number;
    qr?: boolean | { host?: string; port?: number };
    secret?: string;
    expectedSas?: string;
    confirmSas?: (sas: string) => boolean | Promise<boolean>;
  }): LinkPairingInvite;
  pairWithPeer(options: PairWithPeerOptions): Promise<PairedPeerRecord>;
  discover(options?: DiscoverOptions): Promise<DiscoveredPeer[]>;
  explainDiscovery?(options?: DiscoverOptions): Promise<DiscoveryReport>;
  lastDiscovery?(): DiscoveryReport | null;
  listen(options?: { host?: string; port?: number; mdns?: boolean }): Promise<LinkListenHandle>;
  sendText(target: PeerTarget, body: string, options?: SendOptions): Promise<TextMessage>;
  sendFile(target: PeerTarget, filePath: string, options?: SendFileOptions): Promise<SendTransferResult>;
  sendBundle(target: PeerTarget, directoryPath: string, options?: SendBundleOptions): Promise<SendBundleResult>;
  pull(target: PeerTarget, options?: { preference?: TransportPreference; timeoutMs?: number; maxItems?: number }): Promise<PullResult>;
  status(): LinkStatus;
  close(): Promise<void>;
  on(eventName: string, listener: (...args: any[]) => void): unknown;
  off?(eventName: string, listener: (...args: any[]) => void): unknown;
}

export interface LinkCommandContext {
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  cwd?: string;
  write?: (text: string) => void;
  writeError?: (text: string) => void;
  createNode?: (options: LinkNodeOptions) => Promise<LinkNodeLike> | LinkNodeLike;
  signal?: AbortSignal;
  mdns?: MdnsDiscoveryService | false;
  broadcast?: BroadcastBeaconDiscovery | false;
  sweep?: SubnetSweepDiscovery | false;
  tailscale?: TailscaleDiscovery | false;
  /** Injectable line prompt for interactive SAS confirmation. */
  prompt?: (question: string) => Promise<string | null> | string | null;
}

function write(context: LinkCommandContext, text: string): void {
  if (context.write) context.write(text);
  else process.stdout.write(text);
}

function writeError(context: LinkCommandContext, text: string): void {
  if (context.writeError) context.writeError(text);
  else process.stderr.write(text);
}

function mapPlatform(platform: NodeJS.Platform): LinkDevice["platform"] {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  if (platform === "linux") return "linux";
  return "unknown";
}

interface StoredDeviceFile {
  version: 1;
  device: LinkDevice;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStoredDevice(value: unknown): LinkDevice | null {
  if (!isRecord(value) || !isRecord(value.device)) return null;
  const device = value.device;
  if (
    typeof device.id !== "string" ||
    device.id.trim() === "" ||
    typeof device.name !== "string" ||
    device.name.trim() === "" ||
    typeof device.platform !== "string" ||
    typeof device.version !== "string"
  ) {
    return null;
  }
  if (!["android", "windows", "linux", "macos", "unknown"].includes(device.platform)) return null;
  return {
    id: device.id,
    name: device.name,
    platform: device.platform as LinkDevice["platform"],
    version: device.version,
  };
}

/**
 * Persist a stable CLI device identity under the Link state dir so pairing
 * records keep matching across runs.
 */
async function resolveDevice(stateDir: string, platform: NodeJS.Platform): Promise<LinkDevice> {
  const path = join(stateDir, "device.json");
  try {
    const raw = await readFile(path, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new Error(`invalid Link device file at ${path}: not valid JSON; remove it or use another --state-dir`);
    }
    const device = parseStoredDevice(parsed);
    if (!device) {
      throw new Error(`invalid Link device file at ${path}: expected a device object; remove it or use another --state-dir`);
    }
    return device;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const device: LinkDevice = {
    id: randomUUID(),
    name: hostname() || "clopsie-pc",
    platform: mapPlatform(platform),
    version: VERSION,
  };
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const stored: StoredDeviceFile = { version: 1, device };
  await writeFile(path, `${JSON.stringify(stored, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return device;
}

function resolveStateDir(command: LinkCommand, context: LinkCommandContext): string {
  const env = context.env ?? process.env;
  const override = command.stateDir ?? env.CLOPSIE_LINK_STATE_DIR;
  const cwd = context.cwd ?? process.cwd();
  if (typeof override === "string" && override.trim() !== "") return resolve(cwd, override.trim());
  return defaultLinkStateDir();
}

function resolveDestinationDir(out: string | undefined, context: LinkCommandContext): string {
  if (out !== undefined && out.trim() !== "") return resolve(context.cwd ?? process.cwd(), out.trim());
  return join(homedir(), "Clopsie", "incoming");
}

function destinationFor(command: LinkCommand): string | undefined {
  return (command as { out?: string }).out;
}

async function defaultCreateNode(
  options: LinkNodeOptions,
  context: LinkCommandContext,
  command: LinkCommand,
): Promise<LinkNodeLike> {
  const mdnsService = context.mdns === false ? undefined : context.mdns ?? new MdnsDiscovery();
  const broadcastService: BroadcastBeaconDiscovery | undefined =
    context.broadcast === false
      ? undefined
      : context.broadcast
        ? context.broadcast
        : new BroadcastBeaconDiscovery();
  const sweepService: SubnetSweepDiscovery | undefined =
    context.sweep === false
      ? undefined
      : context.sweep
        ? context.sweep
        : new SubnetSweepDiscovery(
            command.kind === "link" && command.action === "devices" && command.cidr
              ? { cidr: command.cidr }
              : {},
          );
  const tailscaleService: TailscaleDiscovery | undefined =
    context.tailscale === false
      ? undefined
      : context.tailscale
        ? context.tailscale
        : new TailscaleDiscovery();
  const discovery = {
    ...(broadcastService === undefined ? {} : { broadcast: broadcastService }),
    ...(sweepService === undefined ? {} : { sweep: sweepService }),
    ...(tailscaleService === undefined ? {} : { tailscale: tailscaleService }),
  };
  return createLinkNode({
    ...options,
    ...(mdnsService === undefined ? {} : { mdns: mdnsService }),
    discovery,
  });
}

/**
 * Decide how incoming offers are handled. Interactive CLI sessions ask for
 * every offer unless --auto-accept was given; non-interactive runs decline by
 * default so a peer cannot push files without a human or an explicit flag.
 */
function resolveAutoAccept(
  command: LinkCommand,
  context: LinkCommandContext,
): LinkNodeOptions["autoAccept"] {
  const explicit = (command as { autoAccept?: boolean }).autoAccept === true;
  if (explicit) return true;
  if (!canPromptInteractively(context)) return false;
  return async (offer: OfferMessage, remoteDevice?: LinkDevice) => {
    const kind = offer.kind === "bundle-member" ? "bundle member" : "file";
    const from = remoteDevice ? ` from ${display(remoteDevice.name)}` : "";
    const answer = await promptLine(
      context,
      `Accept ${kind} ${display(offer.name)} (${offer.size} bytes)${from}? [y/N] `,
    );
    return answer !== null && /^y(es)?$/i.test(answer.trim());
  };
}

async function createNodeForCommand(command: LinkCommand, context: LinkCommandContext): Promise<LinkNodeLike> {
  const stateDir = resolveStateDir(command, context);
  const destinationDir = resolveDestinationDir(destinationFor(command), context);
  const device = await resolveDevice(stateDir, context.platform ?? process.platform);
  const reversePort = (command as { reversePort?: number }).reversePort;
  const maxTransferBytes = (command as { maxTransferBytes?: number }).maxTransferBytes;
  const maxPendingOffers = (command as { maxPendingOffers?: number }).maxPendingOffers;
  const options: LinkNodeOptions = {
    device,
    stateDir,
    destinationDir,
    autoAccept: resolveAutoAccept(command, context),
    ...(reversePort === undefined ? {} : { adb: { reversePort } }),
    ...(maxTransferBytes === undefined ? {} : { maxTransferBytes }),
    ...(maxPendingOffers === undefined ? {} : { maxPendingOffers }),
  };
  if (context.createNode) return await context.createNode(options);
  return defaultCreateNode(options, context, command);
}

async function withNode<T>(
  command: LinkCommand,
  context: LinkCommandContext,
  fn: (node: LinkNodeLike) => Promise<T>,
): Promise<T> {
  const node = await createNodeForCommand(command, context);
  try {
    return await fn(node);
  } finally {
    await node.close().catch(() => {});
  }
}

interface StopSignal {
  signal: AbortSignal;
  cleanup: () => void;
}

function stopSignalFor(context: LinkCommandContext): StopSignal {
  if (context.signal) return { signal: context.signal, cleanup: () => {} };
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return {
    signal: controller.signal,
    cleanup: () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    },
  };
}

function waitForStop(timeoutMs: number | undefined, signal: AbortSignal): Promise<"timeout" | "aborted"> {
  return new Promise((resolvePromise) => {
    if (signal.aborted) {
      resolvePromise("aborted");
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      resolvePromise("aborted");
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        cleanup();
        resolvePromise("timeout");
      }, timeoutMs);
    }
  });
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<"elapsed" | "aborted"> {
  return new Promise((resolvePromise) => {
    if (signal.aborted) {
      resolvePromise("aborted");
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolvePromise("aborted");
    };
    signal.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolvePromise("elapsed");
    }, ms);
  });
}

type PairedOutcome =
  | { status: "paired"; peer: PairedPeerRecord }
  | { status: "timeout" }
  | { status: "aborted" };

interface PairedWaiter {
  promise: Promise<PairedOutcome>;
  cancel: () => void;
}

function createPairedWaiter(node: LinkNodeLike, timeoutMs: number, signal: AbortSignal): PairedWaiter {
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  let resolvePromise!: (outcome: PairedOutcome) => void;
  const cleanup = () => {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    node.off?.("paired", onPaired);
  };
  const finish = (outcome: PairedOutcome) => {
    if (settled) return;
    settled = true;
    cleanup();
    resolvePromise(outcome);
  };
  const onPaired = (peer: PairedPeerRecord) => finish({ status: "paired", peer });
  const onAbort = () => finish({ status: "aborted" });
  const promise = new Promise<PairedOutcome>((resolveResolve) => {
    resolvePromise = resolveResolve;
  });
  if (signal.aborted) {
    finish({ status: "aborted" });
    return { promise, cancel: () => {} };
  }
  node.on("paired", onPaired);
  signal.addEventListener("abort", onAbort, { once: true });
  if (timeoutMs <= 0) finish({ status: "timeout" });
  else timer = setTimeout(() => finish({ status: "timeout" }), timeoutMs);
  return {
    promise,
    cancel: () => {
      if (settled) return;
      settled = true;
      cleanup();
    },
  };
}

function formatTransferLine(event: LinkTransferEvent): string {
  const kind = event.offer.kind === "bundle-member" ? "bundle member" : "file";
  const bundle = event.bundleId ? ` [bundle ${display(event.bundleId)}]` : "";
  const peer = event.peerId ? ` from ${display(event.peerId)}` : "";
  const transport = event.transport ? ` via ${event.transport}` : "";
  return `Received ${kind} ${display(event.offer.name)} (${event.offer.size} bytes) -> ${event.path}${bundle}${peer}${transport}`;
}

/** Peer-supplied text is untrusted: strip control characters and bound it. */
function display(value: string | undefined, maxLength = 128): string {
  return sanitizeDisplayText(value ?? "", maxLength);
}

function printPullResult(context: LinkCommandContext, result: PullResult): void {
  for (const event of result.texts) {
    write(
      context,
      `Text from ${event.peerId ?? result.peerId}${event.transport ? ` via ${event.transport}` : ""}: ${event.message.body}\n`,
    );
  }
  for (const event of result.transfers) {
    write(context, `${formatTransferLine(event)}\n`);
  }
}

function canPromptInteractively(context: LinkCommandContext): boolean {
  if (context.prompt) return true;
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

async function promptLine(context: LinkCommandContext, question: string): Promise<string | null> {
  if (context.prompt) return await context.prompt(question);
  if (!process.stdin.isTTY) return null;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

async function confirmSasWithPrompt(context: LinkCommandContext, sas: string): Promise<boolean> {
  const answer = await promptLine(context, "Type the SAS shown on the phone to confirm pairing: ");
  if (answer === null) {
    writeError(context, "SAS confirmation cancelled; pairing aborted before saving the peer.\n");
    return false;
  }
  if (answer.trim() !== sas) {
    writeError(context, "SAS mismatch: pairing aborted before saving the peer.\n");
    return false;
  }
  return true;
}

function formatSasLine(sas: string): string {
  return `SAS: ${sas}\nCompare this SAS with the one shown on the phone.\n`;
}

function attachListenPrinters(node: LinkNodeLike, context: LinkCommandContext): void {
  node.on("text", (event: LinkTextEvent) => {
    write(
      context,
      `Text from ${event.peerId ?? "unknown"}${event.transport ? ` via ${event.transport}` : ""}: ${event.message.body}\n`,
    );
  });
  node.on("transfer", (event: LinkTransferEvent) => {
    write(context, `${formatTransferLine(event)}\n`);
  });
  node.on("cancel", (event: LinkCancelEvent) => {
    write(context, `Transfer cancelled: ${event.transferId} (${event.reason})\n`);
  });
  node.on("paired", (peer: PairedPeerRecord) => {
    write(
      context,
      `Paired with ${display(peer.device.name)} (${display(peer.device.id)})\nFingerprint: ${display(peer.fingerprint, 64)}\n`,
    );
  });
  node.on("linkError", (error: Error) => {
    writeError(context, `Link error: ${errorMessage(error)}\n`);
  });
}

async function runStatus(command: Extract<LinkCommand, { action: "status" }>, context: LinkCommandContext): Promise<number> {
  return withNode(command, context, async (node) => {
    const status = node.status();
    const discoverySources = status.discoverySources ?? status.lastDiscovery?.sources ?? [];
    const transportAvailability = {
      adb: { available: status.adbAvailable, error: status.adbError },
      lan: {
        available:
          status.lastSelection?.kind === "lan" || status.pairedPeers.some((peer) => peer.lastLan !== undefined),
      },
    };
    if (command.json) {
      write(
        context,
        `${JSON.stringify({ ...status, discoverySources, transports: transportAvailability })}\n`,
      );
      return 0;
    }
    write(
      context,
      `Device: ${display(status.device.name)} (${display(status.device.id)}) [${status.device.platform} ${display(status.device.version, 64)}]\n`,
    );
    write(context, `Fingerprint: ${display(status.fingerprint, 64)}\n`);
    write(context, `State dir: ${display(node.stateDir, 200)}\n`);
    write(
      context,
      `Listening: ${status.listening ? `${display(status.listening.host)}:${status.listening.port}` : "not listening"}\n`,
    );
    write(context, `Paired peers (${status.pairedPeers.length}):\n`);
    for (const peer of status.pairedPeers) {
      const lan = peer.lastLan ? ` lan=${display(peer.lastLan.host)}:${peer.lastLan.port}` : "";
      const adb = peer.adbSerial ? ` adb=${display(peer.adbSerial)}` : "";
      write(
        context,
        `- ${display(peer.device.name)} (${display(peer.device.id)}) fingerprint=${display(peer.fingerprint, 64)}${lan}${adb}\n`,
      );
    }
    const adbText =
      transportAvailability.adb.available === null
        ? "unknown"
        : transportAvailability.adb.available
          ? "available"
          : "unavailable";
    write(
      context,
      `Transport availability: adb=${adbText}${status.adbError ? ` (${display(status.adbError, 200)})` : ""}, lan=${transportAvailability.lan.available ? "available" : "unknown"}\n`,
    );
    write(
      context,
      `Discovery sources: ${formatDiscoverySourceList(discoverySources)}\n`,
    );
    write(
      context,
      `Chosen transport: ${status.chosenTransport ?? "none"}${status.reason ? ` (${status.reason})` : ""}\n`,
    );
    write(
      context,
      `Last selection: ${
        status.lastSelection
          ? `${display(status.lastSelection.peerId)} via ${status.lastSelection.kind}: ${display(status.lastSelection.reason, 200)}${status.lastSelection.sticky ? " (sticky)" : ""}`
          : "none"
      }\n`,
    );
    write(
      context,
      `Active sessions: client ${status.activeClientSessions}, server ${status.activeServerSessions}\n`,
    );
    return 0;
  });
}

function formatDiscoverySourceList(sources: readonly DiscoverySourceResult[]): string {
  if (sources.length === 0) return "none (run `clopsie link devices` to probe; --explain shows diagnostics)";
  return sources
    .map((entry) => {
      if (entry.skipped) return `${entry.source}=skipped`;
      if (!entry.ok) return `${entry.source}=error(${display(entry.error ?? "failed", 120)})`;
      return `${entry.source}=${entry.count}`;
    })
    .join(", ");
}

async function runDevices(command: Extract<LinkCommand, { action: "devices" }>, context: LinkCommandContext): Promise<number> {
  return withNode(command, context, async (node) => {
    const options: DiscoverOptions = {
      includeMdns: command.includeMdns,
      includeAdb: command.includeAdb,
      ...(command.manual.length === 0 ? {} : { manual: command.manual }),
      ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs }),
      ...(command.includeBroadcast === false ? { includeBroadcast: false } : {}),
      ...(command.includeSweep === false ? { includeSweep: false } : {}),
      ...(command.includeTailscale === false ? { includeTailscale: false } : {}),
    };
    let report: DiscoveryReport | null = null;
    let peers: DiscoveredPeer[];
    if (command.explain) {
      if (node.explainDiscovery) {
        report = await node.explainDiscovery(options);
      } else {
        peers = await node.discover(options);
        report = node.lastDiscovery?.() ?? null;
        if (!report) {
          const diagnostics = await diagnoseDiscovery({
            peers,
            sources: [],
            pairedPeerCount: node.status().pairedPeers.length,
          });
          report = { peers, sources: [], diagnostics, generatedAt: Date.now() };
        }
      }
      peers = report.peers;
    } else {
      peers = await node.discover(options);
    }
    if (command.json) {
      write(context, `${JSON.stringify(command.explain && report ? report : peers)}\n`);
      return 0;
    }
    if (peers.length === 0) {
      write(context, "No peers found.\n");
    } else {
      for (const peer of peers) {
        const host = display(peer.host);
        const label = display(peer.name) || display(peer.id) || display(peer.serial) || host;
        const fingerprint = peer.fingerprint ? `fingerprint=${display(peer.fingerprint)}` : "fingerprint=(unknown)";
        const serial = peer.serial ? `\tserial=${display(peer.serial)}` : "";
        const manual = peer.manual ? "\tmanual" : "";
        const sourceLabel = peer.sources && peer.sources.length > 0 ? peer.sources.join("+") : peer.source ?? "";
        const source = sourceLabel ? `\tsource=${display(sourceLabel, 64)}` : "";
        const latency = peer.latencyMs !== undefined ? `\tlatency=${Math.round(peer.latencyMs)}ms` : "";
        const hint = peer.hint && !peer.identityVerified ? "\thint" : "";
        write(context, `${peer.transport}\t${label}\t${host}:${peer.port}\t${fingerprint}${serial}${manual}${source}${latency}${hint}\n`);
      }
    }
    if (command.explain && report) {
      write(context, `Discovery sources: ${formatDiscoverySourceList(report.sources)}\n`);
      if (report.diagnostics.length === 0) {
        write(context, "Diagnostics: none\n");
      } else {
        write(context, `Diagnostics (${report.diagnostics.length}):\n`);
        for (const diagnostic of report.diagnostics) {
          write(context, `- [${diagnostic.severity}] ${diagnostic.code}: ${diagnostic.message}\n  hint: ${diagnostic.hint}\n`);
          for (const fix of diagnostic.commands ?? []) {
            write(context, `  fix: ${fix}\n`);
          }
        }
      }
    }
    return 0;
  });
}

async function runPairHost(command: Extract<LinkCommand, { action: "pair"; mode: "host" }>, context: LinkCommandContext): Promise<number> {
  const node = await createNodeForCommand(command, context);
  const stop = stopSignalFor(context);
  try {
    const expectedSas = typeof command.sas === "string" ? command.sas : undefined;
    const wantsInteractiveConfirm = expectedSas === undefined && canPromptInteractively(context);
    let sasPrinted = false;
    const printSas = (sas: string) => {
      if (sasPrinted) return;
      sasPrinted = true;
      write(context, formatSasLine(sas));
    };
    const pairingOptions = {
      ...(command.codeLength === undefined ? {} : { codeLength: command.codeLength }),
      ...(command.ttlMs === undefined ? {} : { ttlMs: command.ttlMs }),
      ...(command.qr
        ? { qr: command.port === LINK_DEFAULT_PORT ? true : { port: command.port } }
        : {}),
      ...(expectedSas === undefined ? {} : { expectedSas }),
      ...(wantsInteractiveConfirm
        ? {
            confirmSas: async (sas: string) => {
              printSas(sas);
              return confirmSasWithPrompt(context, sas);
            },
          }
        : {}),
    };
    const pairing = node.beginPairing(pairingOptions);
    const timeoutMs = command.timeoutMs ?? Math.max(1, pairing.expiresAt - Date.now());
    const waiter = createPairedWaiter(node, timeoutMs, stop.signal);
    node.on("pairingSas", (event: { sas?: string }) => {
      if (event && typeof event.sas === "string") printSas(event.sas);
    });
    let handle: LinkListenHandle;
    try {
      handle = await node.listen({ port: command.port });
    } catch (error) {
      waiter.cancel();
      throw error;
    }
    write(context, `Pairing code: ${pairing.code}\nFingerprint: ${pairing.fingerprint}\nEndpoint: ${handle.host}:${handle.port}\n`);
    if (pairing.qr) write(context, `Pairing QR: ${pairing.qr}\n`);
    write(context, `Waiting for a device to pair (timeout ${timeoutMs} ms)...\n`);
    const outcome = await waiter.promise;
    if (outcome.status === "aborted") throw new Error("pairing cancelled");
    if (outcome.status === "timeout") throw new Error(`pairing timed out after ${timeoutMs} ms`);
    const peer = outcome.peer;
    write(
      context,
      `Paired with ${display(peer.device.name)} (${display(peer.device.id)})\nFingerprint: ${display(peer.fingerprint, 64)}\n`,
    );
    return 0;
  } finally {
    stop.cleanup();
    await node.close().catch(() => {});
  }
}

async function runPairClient(command: Extract<LinkCommand, { action: "pair"; mode: "client" }>, context: LinkCommandContext): Promise<number> {
  return withNode(command, context, async (node) => {
    const expectedSas = typeof command.sas === "string" ? command.sas : undefined;
    const wantsInteractiveConfirm = expectedSas === undefined && canPromptInteractively(context);
    const trustQrSas = command.trustQrSas === true;
    // A QR payload is self-contained, so a substituted QR passes every crypto
    // check by itself. Unless the SAS is compared out of band (typed SAS or an
    // interactive prompt), QR pairing must be an explicit automation opt-in.
    if (command.qr !== undefined && expectedSas === undefined && !wantsInteractiveConfirm && !trustQrSas) {
      throw new Error(
        "QR pairing requires SAS confirmation: compare the SAS with the phone and pass --sas <digits>, or pass --trust-qr-sas for unattended pairing",
      );
    }
    const options: PairWithPeerOptions = {
      ...(command.code === undefined ? {} : { code: command.code }),
      ...(command.qr === undefined ? {} : { qr: command.qr }),
      ...(command.fingerprint === undefined ? {} : { fingerprint: command.fingerprint }),
      ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs }),
      ...(command.transport === "auto" || command.serial !== undefined
        ? {}
        : { transport: command.transport }),
      onSas: (sas: string) => {
        write(context, formatSasLine(sas));
      },
      ...(expectedSas === undefined ? {} : { expectedSas }),
      ...(wantsInteractiveConfirm
        ? {
            confirmSas: async (sas: string) => confirmSasWithPrompt(context, sas),
          }
        : {}),
      ...(trustQrSas ? { trustQrSas: true } : {}),
    };
    if (command.host !== undefined) {
      options.host = command.host;
      options.port = command.port;
    } else if (command.tailscale !== undefined) {
      options.tailscale = command.tailscale;
      options.port = command.port;
    } else if (command.serial !== undefined) {
      options.serial = command.serial;
      options.devicePort = command.port;
    } else if (command.manual !== undefined) {
      options.manual = command.manual;
    }
    const record = await node.pairWithPeer(options);
    write(
      context,
      `Paired with ${display(record.device.name)} (${display(record.device.id)})\nFingerprint: ${display(record.fingerprint, 64)}\n`,
    );
    return 0;
  });
}

async function runListen(command: Extract<LinkCommand, { action: "listen" }>, context: LinkCommandContext): Promise<number> {
  const node = await createNodeForCommand(command, context);
  const stop = stopSignalFor(context);
  try {
    attachListenPrinters(node, context);
    const handle = await node.listen({ port: command.port });
    write(context, `Listening on ${handle.host}:${handle.port} (destination: ${node.destinationDir})\n`);
    const reason = await waitForStop(command.timeoutMs, stop.signal);
    write(context, reason === "timeout" ? "Listener stopped (timeout).\n" : "Listener stopped.\n");
    return 0;
  } finally {
    stop.cleanup();
    await node.close().catch(() => {});
  }
}

async function runWatch(command: Extract<LinkCommand, { action: "watch" }>, context: LinkCommandContext): Promise<number> {
  const stop = stopSignalFor(context);
  try {
    return await withNode(command, context, async (node) => {
      do {
        try {
          const discovered = await node.discover({
            includeMdns: !command.adb,
            includeAdb: true,
            ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs }),
          });
          const status = node.status();
          if (status.pairedPeers.length === 0) {
            write(
              context,
              discovered.length > 0
                ? `Discovered ${discovered.length} peer(s), but none are paired. Run clopsie link pair first.\n`
                : "No paired peers. Run clopsie link pair first.\n",
            );
          } else {
            const preference: TransportPreference = command.adb ? "adb" : command.transport;
            for (const peer of status.pairedPeers) {
              if (stop.signal.aborted) break;
              try {
                const result = await node.pull(peer.device.id, {
                  preference,
                  ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs }),
                });
                if (result.texts.length + result.transfers.length > 0) {
                  printPullResult(context, result);
                } else if (command.once) {
                  write(
                    context,
                    `No peer-initiated offers or texts from ${display(peer.device.name)} (${display(peer.device.id)}). Link v1 pull is peer-initiated; the peer must push offers on connect.\n`,
                  );
                }
              } catch (error) {
                writeError(
                  context,
                  `Pull from ${display(peer.device.name)} (${display(peer.device.id)}) failed: ${errorMessage(error)}\n`,
                );
              }
            }
          }
        } catch (error) {
          writeError(context, `Watch cycle failed: ${errorMessage(error)}\n`);
        }
        if (command.once || stop.signal.aborted) break;
        const result = await sleepWithAbort(command.intervalMs, stop.signal);
        if (result === "aborted") break;
      } while (!stop.signal.aborted);
      return 0;
    });
  } finally {
    stop.cleanup();
  }
}

async function runSend(command: Extract<LinkCommand, { action: "send" }>, context: LinkCommandContext): Promise<number> {
  return withNode(command, context, async (node) => {
    const source = resolve(context.cwd ?? process.cwd(), command.path);
    let info: Stats;
    try {
      info = await stat(source);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") throw new Error(`path not found: ${command.path}`);
      throw new Error(`could not inspect ${command.path}: ${code ?? "inspect failed"}`);
    }
    const sendOptions: SendOptions = { preference: command.transport };
    if (info.isDirectory()) {
      const result = await node.sendBundle(command.to, source, sendOptions);
      write(context, `Sent bundle ${result.bundleId} (${result.members.length} member(s)) to ${command.to}\n`);
      for (const member of result.members) {
        write(
          context,
          `  ${member.name} (${member.bytesSent} bytes, transfer ${member.transferId})${member.path ? ` -> ${member.path}` : ""}\n`,
        );
      }
      return 0;
    }
    if (info.isFile()) {
      if (command.bundle) throw new Error(`--bundle requires a directory; ${command.path} is a file`);
      const result = await node.sendFile(command.to, source, sendOptions);
      write(context, `Sent ${result.name} (${result.bytesSent} bytes, transfer ${result.transferId}) to ${command.to}\n`);
      return 0;
    }
    throw new Error(`not a file or directory: ${command.path}`);
  });
}

async function runPull(command: Extract<LinkCommand, { action: "pull" }>, context: LinkCommandContext): Promise<number> {
  return withNode(command, context, async (node) => {
    const result = await node.pull(command.to, {
      preference: command.transport,
      ...(command.timeoutMs === undefined ? {} : { timeoutMs: command.timeoutMs }),
    });
    const itemCount = result.texts.length + result.transfers.length;
    if (itemCount === 0) {
      const timeout = command.timeoutMs === undefined ? "the timeout window" : `${command.timeoutMs} ms`;
      write(
        context,
        `No peer-initiated offers or texts from ${command.to} within ${timeout}. Link v1 has no pull-request message (--latest/--all cannot request items directly); the peer must push offers on connect.\n`,
      );
      return 0;
    }
    write(
      context,
      `Pulled ${result.texts.length} text(s) and ${result.transfers.length} transfer(s) from ${result.peerId} (peer-initiated; Link v1 has no pull-request message).\n`,
    );
    printPullResult(context, result);
    return 0;
  });
}

async function runText(command: Extract<LinkCommand, { action: "text" }>, context: LinkCommandContext): Promise<number> {
  return withNode(command, context, async (node) => {
    const result = await node.sendText(command.to, command.message, { preference: command.transport });
    write(context, `Sent text to ${command.to}: ${result.body}\n`);
    return 0;
  });
}

export async function runLinkCommand(command: LinkCommand, context: LinkCommandContext = {}): Promise<number> {
  switch (command.action) {
    case "status":
      return runStatus(command, context);
    case "devices":
      return runDevices(command, context);
    case "pair":
      return command.mode === "host" ? runPairHost(command, context) : runPairClient(command, context);
    case "listen":
      return runListen(command, context);
    case "watch":
      return runWatch(command, context);
    case "send":
      return runSend(command, context);
    case "pull":
      return runPull(command, context);
    case "text":
      return runText(command, context);
  }
  throw new Error("unknown link action");
}
