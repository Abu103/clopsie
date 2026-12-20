/**
 * Issue #61 PC safety: local action audit log (redaction, append-only,
 * rotation), kill switch, per-device rate limit, and sensitive-package guard.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BridgeActionAuditLog,
  type BridgeAuditEntry,
} from "../src/audit-log.js";
import type { AgentBridge } from "../src/bridge.js";
import {
  McpServer,
  type JsonRpcResponse,
  type JsonRpcSuccess,
  type McpToolResult,
} from "../src/mcp-server.js";
import { DEFAULT_SENSITIVE_PACKAGES } from "../src/safety.js";
import { BRIDGE_DEFAULT_CAPABILITIES, BRIDGE_V1_2_CAPABILITIES } from "../src/protocol.js";
import {
  delay,
  makeTempDir,
  removeDir,
  setupBridge,
  waitFor,
  type BridgeFixture,
  type SetupBridgeOptions,
} from "./helpers.js";

const fixtures: BridgeFixture[] = [];
const tempDirs: string[] = [];

async function makeFixture(options: SetupBridgeOptions = {}): Promise<BridgeFixture> {
  const fixture = await setupBridge(options);
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) {
    await fixture.cleanup();
  }
  for (const dir of tempDirs.splice(0).reverse()) {
    await removeDir(dir);
  }
});

async function readAuditEntries(bridge: AgentBridge): Promise<BridgeAuditEntry[]> {
  const path = bridge.status().audit.path;
  if (path === null) return [];
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  const entries: BridgeAuditEntry[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      entries.push(JSON.parse(line) as BridgeAuditEntry);
    } catch {
      // A line still being appended; the next poll sees it complete.
    }
  }
  return entries;
}

async function waitForAudit(
  bridge: AgentBridge,
  predicate: (entries: BridgeAuditEntry[]) => boolean,
): Promise<BridgeAuditEntry[]> {
  let last: BridgeAuditEntry[] = [];
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    last = await readAuditEntries(bridge);
    if (predicate(last)) return last;
    await delay(10);
  }
  throw new Error(`timed out waiting for audit entries: ${JSON.stringify(last)}`);
}

function textOf(result: McpToolResult): string {
  return result.content
    .filter((block): block is Extract<McpToolResult["content"][number], { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function expectSuccess(response: JsonRpcResponse | null): JsonRpcSuccess {
  expect(response).not.toBeNull();
  const value = response as JsonRpcResponse;
  expect("result" in value).toBe(true);
  return value as JsonRpcSuccess;
}

let nextId = 1;

async function initialize(server: McpServer): Promise<void> {
  expectSuccess(
    await server.handle({
      jsonrpc: "2.0",
      id: nextId++,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "vitest", version: "1.0.0" },
      },
    }),
  );
}

async function callTool(
  server: McpServer,
  name: string,
  args: Record<string, unknown> = {},
): Promise<McpToolResult> {
  const response = await server.handle({
    jsonrpc: "2.0",
    id: nextId++,
    method: "tools/call",
    params: { name, arguments: args },
  });
  return expectSuccess(response).result as McpToolResult;
}

describe("issue 61 action audit log", () => {
  it("records sent actions and results with redacted text, append-only", async () => {
    const fixture = await makeFixture();
    await fixture.bridge.connect();
    const secret = "hunter2-correct-horse-battery";
    await fixture.bridge.typeText(undefined, { text: secret, ref: "n3" });

    const entries = await waitForAudit(
      fixture.bridge,
      (all) => all.some((entry) => entry.phase === "result" && entry.action === "type"),
    );
    const sent = entries.find((entry) => entry.phase === "sent" && entry.action === "type");
    expect(sent).toBeDefined();
    if (sent !== undefined && sent.phase === "sent") {
      expect(sent.device).toEqual({ id: "11111111-1111-4111-8111-111111111111", name: "Mock Pixel" });
      expect(sent.target).toEqual({ ref: "n3", textBytes: Buffer.byteLength(secret, "utf8") });
      expect(JSON.stringify(sent)).not.toContain("hunter2");
    }
    const result = entries.find((entry) => entry.phase === "result" && entry.action === "type");
    expect(result).toMatchObject({ ok: true, code: "ok" });

    const path = fixture.bridge.status().audit.path as string;
    const before = await readFile(path, "utf8");
    expect(before).not.toContain(secret);
    expect(before).not.toContain("hunter2");
    for (const line of before.split("\n").filter((line) => line.trim().length > 0)) {
      expect(() => JSON.parse(line)).not.toThrow();
    }

    await fixture.bridge.tap(undefined, { ref: "n2" });
    await waitForAudit(
      fixture.bridge,
      (all) => all.some((entry) => entry.phase === "result" && entry.action === "tap"),
    );
    const after = await readFile(path, "utf8");
    // Append-only: every earlier byte is still there in the same order.
    expect(after.startsWith(before)).toBe(true);
    expect(after.length).toBeGreaterThan(before.length);
  });

  it("rotates at the byte bound into numbered backups, preserving order", async () => {
    const dir = await makeTempDir();
    tempDirs.push(dir);
    const log = new BridgeActionAuditLog(dir, { maxBytes: 600, maxFiles: 2 });
    const total = 12;
    for (let index = 0; index < total; index += 1) {
      log.record({
        v: 1,
        ts: index,
        phase: "sent",
        id: `id-${index}`,
        device: { id: "d", name: "Device" },
        action: "tap",
        target: { ref: `n${index}` },
      });
      await log.flush();
    }

    const status = log.status();
    expect(status.rotations).toBeGreaterThanOrEqual(2);
    expect(status.bytes).toBeLessThanOrEqual(600);
    expect(status.entriesWritten).toBe(total);

    const current = await readFile(log.path, "utf8");
    const backup1 = await readFile(`${log.path}.1`, "utf8");
    const backup2 = await readFile(`${log.path}.2`, "utf8");
    await expect(readFile(`${log.path}.3`, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    for (const text of [current, backup1, backup2]) {
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(600);
    }

    const ids = [backup2, backup1, current]
      .join("")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => (JSON.parse(line) as BridgeAuditEntry).id);
    const indexes = ids.map((id) => Number(id.replace("id-", "")));
    // Oldest backup to newest file is still strictly ordered and duplicate-free.
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    expect(new Set(indexes).size).toBe(indexes.length);
    expect(indexes.at(-1)).toBe(total - 1);
    expect(indexes.length).toBeGreaterThan(0);
  });

  it("reports audit failures in status instead of throwing at the caller", async () => {
    const dir = await makeTempDir();
    tempDirs.push(dir);
    await writeFile(join(dir, "audit"), "not a directory");
    const log = new BridgeActionAuditLog(dir);
    expect(() =>
      log.record({
        v: 1,
        ts: 1,
        phase: "result",
        id: "id-1",
        device: { id: "d", name: "Device" },
        action: "tap",
        ok: true,
        code: "ok",
      }),
    ).not.toThrow();
    await log.flush();
    expect(log.status().lastError).not.toBeNull();
    expect(log.status().entriesWritten).toBe(0);
  });
});

describe("issue 61 kill switch", () => {
  it("blocks actions, disconnects the control session, and is visible in status until released", async () => {
    const fixture = await makeFixture();
    await fixture.bridge.connect();

    const engaged = await fixture.bridge.engageKillSwitch("operator stop");
    expect(engaged.killSwitch).toMatchObject({ engaged: true, reason: "operator stop" });
    expect(engaged.killSwitch.at).toBeGreaterThan(0);
    expect(engaged.disconnected).toEqual([{ id: "11111111-1111-4111-8111-111111111111", name: "Mock Pixel" }]);
    expect(engaged.activeConnections).toBe(0);
    expect(fixture.bridge.listDevices().devices[0].connected).toBe(false);
    expect(fixture.bridge.status().killSwitch).toMatchObject({ engaged: true, reason: "operator stop" });
    expect(fixture.bridge.getKillSwitch()).toMatchObject({ engaged: true, reason: "operator stop" });

    await expect(fixture.bridge.tap(undefined, { ref: "n2" })).rejects.toMatchObject({ code: "kill_switch" });
    await expect(fixture.bridge.connect()).rejects.toMatchObject({ code: "kill_switch" });
    await expect(fixture.bridge.eyeStart()).rejects.toMatchObject({ code: "kill_switch" });

    expect(fixture.bridge.releaseKillSwitch()).toEqual({ engaged: false, reason: null, at: null });
    await expect(fixture.bridge.tap(undefined, { ref: "n2" })).rejects.toMatchObject({ code: "not_connected" });
    await fixture.bridge.connect();
    const ok = await fixture.bridge.tap(undefined, { ref: "n2" });
    expect(ok.result.ok).toBe(true);

    const entries = await waitForAudit(
      fixture.bridge,
      (all) => all.some((entry) => entry.phase === "result" && entry.action === "tap" && entry.ok),
    );
    expect(entries.some((entry) => entry.phase === "result" && entry.action === "tap" && entry.ok)).toBe(true);
  });

  it("is exposed as an MCP tool and in bridge_status", async () => {
    const fixture = await makeFixture();
    const server = new McpServer({ bridge: fixture.bridge, version: "0.1.0", profile: "full" });
    await initialize(server);
    await callTool(server, "bridge_connect");

    const engaged = await callTool(server, "bridge_kill_switch", { action: "engage", reason: "test stop" });
    expect(engaged.isError).toBe(false);
    expect(textOf(engaged)).toContain("Kill switch ENGAGED");
    expect(textOf(engaged)).toContain("Disconnected: Mock Pixel");

    const status = await callTool(server, "bridge_status");
    expect(textOf(status)).toContain("Kill switch: ENGAGED");
    expect(textOf(status)).toContain("test stop");
    expect(status.structuredContent).toMatchObject({ killSwitch: { engaged: true, reason: "test stop" } });

    const blocked = await callTool(server, "tap", { ref: "n2" });
    expect(blocked.isError).toBe(true);
    expect((blocked.structuredContent as { error: { code: string } }).error.code).toBe("kill_switch");

    const released = await callTool(server, "bridge_kill_switch", { action: "release" });
    expect(released.isError).toBe(false);
    expect(textOf(released)).toContain("Kill switch released");
    await callTool(server, "bridge_connect");
    const ok = await callTool(server, "tap", { ref: "n2" });
    expect(ok.isError).toBe(false);

    const invalid = await callTool(server, "bridge_kill_switch", { action: "explode" });
    expect(invalid.isError).toBe(true);
    expect((invalid.structuredContent as { error: { code: string } }).error.code).toBe("invalid_argument");
  });
});

describe("issue 61 PC-side action limits", () => {
  it("enforces a per-device token bucket and refills over time", async () => {
    let clock = 1_000_000;
    const fixture = await makeFixture({
      bridge: { rateLimit: { perSecond: 1, burst: 2 }, now: () => clock },
    });
    await fixture.bridge.connect();
    await fixture.bridge.tap(undefined, { ref: "n2" });
    await fixture.bridge.tap(undefined, { ref: "n2" });
    await expect(fixture.bridge.tap(undefined, { ref: "n2" })).rejects.toMatchObject({
      code: "rate_limited",
      details: { retryAfterMs: 1000 },
    });
    expect(fixture.mock.receivedActions).toHaveLength(2);
    clock += 1000;
    await fixture.bridge.tap(undefined, { ref: "n2" });
    expect(fixture.mock.receivedActions).toHaveLength(3);
    const refused = await waitForAudit(
      fixture.bridge,
      (all) => all.some((entry) => entry.phase === "refused" && entry.code === "rate_limited"),
    );
    expect(refused.some((entry) => entry.phase === "refused" && entry.code === "rate_limited")).toBe(true);
  });

  it("refuses actions in sensitive packages but always allows navigation keys", async () => {
    const fixture = await makeFixture({
      mock: { initialSnapshot: { package: "com.android.settings" } },
    });
    await fixture.bridge.connect();
    await expect(fixture.bridge.tap(undefined, { ref: "n2" })).rejects.toMatchObject({
      code: "package_denied",
      details: { package: "com.android.settings" },
    });
    expect(fixture.mock.receivedActions).toHaveLength(0);
    await fixture.bridge.pressKey(undefined, "back");
    expect(fixture.mock.receivedActions).toHaveLength(1);
    expect(fixture.mock.receivedActions[0]).toMatchObject({ action: "back" });
  });

  it("allows the same screen when the denylist is disabled or replaced", async () => {
    const disabled = await makeFixture({
      mock: { initialSnapshot: { package: "com.android.settings" } },
      bridge: { sensitivePackages: [] },
    });
    await disabled.bridge.connect();
    await disabled.bridge.tap(undefined, { ref: "n2" });
    expect(disabled.mock.receivedActions).toHaveLength(1);

    const custom = await makeFixture({
      mock: { initialSnapshot: { package: "com.clopsie.mock" } },
      bridge: { sensitivePackages: ["com.clopsie.mock"] },
    });
    await custom.bridge.connect();
    await expect(custom.bridge.tap(undefined, { ref: "n2" })).rejects.toMatchObject({
      code: "package_denied",
    });
  });

  it("shows defaults through bridge_status and can be disabled explicitly", async () => {
    const fixture = await makeFixture();
    const status = fixture.bridge.status();
    expect(status.killSwitch).toEqual({ engaged: false, reason: null, at: null });
    expect(status.rateLimit).toEqual({ perSecond: 10, burst: 20 });
    expect(status.sensitivePackages).toEqual([...DEFAULT_SENSITIVE_PACKAGES]);
    expect(status.audit).toMatchObject({
      enabled: true,
      maxBytes: 1024 * 1024,
      maxFiles: 3,
      rotations: 0,
    });
    expect(status.audit.path).not.toBeNull();

    const plain = await makeFixture({
      bridge: { audit: { enabled: false }, rateLimit: false, sensitivePackages: [] },
    });
    await plain.bridge.connect();
    const tap = await plain.bridge.tap(undefined, { ref: "n2" });
    expect(tap.result.ok).toBe(true);
    expect(plain.bridge.status().audit).toMatchObject({
      enabled: false,
      path: null,
      entriesWritten: 0,
    });
    expect(plain.bridge.status().rateLimit).toBeNull();
    expect(plain.bridge.status().sensitivePackages).toEqual([]);
  });
});

describe("issue 75 v1.2 safety audit", () => {
  const V12_MOCK_CAPABILITIES = [...BRIDGE_DEFAULT_CAPABILITIES, ...BRIDGE_V1_2_CAPABILITIES];

  async function connectedEye(options: SetupBridgeOptions = {}): Promise<BridgeFixture> {
    const fixture = await makeFixture({
      ...options,
      mock: { capabilities: V12_MOCK_CAPABILITIES, ...options.mock },
      bridge: { eye: { settleQuietMs: 20, settleTimeoutMs: 200 }, ...options.bridge },
    });
    await fixture.bridge.connect();
    await fixture.bridge.eyeStart();
    await waitFor(
      () => {
        try {
          return fixture.bridge.eyeState().state.revision > 0;
        } catch {
          return false;
        }
      },
      3000,
      "Eye state",
    );
    return fixture;
  }

  it("refuses launchApp into a sensitive package from a normal screen and audits refused", async () => {
    const fixture = await connectedEye();
    await expect(
      fixture.bridge.eyeAct(undefined, { action: "launchApp", package: "com.android.settings" }),
    ).rejects.toMatchObject({
      code: "package_denied",
      details: { package: "com.android.settings", action: "launchApp" },
    });
    expect(fixture.mock.receivedActions).toHaveLength(0);
    const entries = await waitForAudit(
      fixture.bridge,
      (all) => all.some((entry) => entry.phase === "refused" && entry.code === "package_denied"),
    );
    const refused = entries.find((entry) => entry.phase === "refused" && entry.code === "package_denied");
    expect(refused).toBeDefined();
    if (refused !== undefined && refused.phase === "refused") {
      expect(refused.action).toBe("launchApp");
      expect(refused.target).toEqual({ package: "com.android.settings" });
    }
  });

  it("records v1.2 audit targets with URL origin only, launch package, and shade mode", async () => {
    const fixture = await connectedEye();
    const url = "https://example.com:8443/secret/path?token=abc123#private";
    await fixture.bridge.eyeAct(undefined, { action: "openUrl", url, settleTimeoutMs: 50 });
    await fixture.bridge.eyeAct(undefined, {
      action: "launchApp",
      package: "com.example.launcher",
      settleTimeoutMs: 50,
    });
    await fixture.bridge.eyeAct(undefined, {
      action: "notificationShade",
      mode: "open",
      settleTimeoutMs: 50,
    });
    const entries = await waitForAudit(
      fixture.bridge,
      (all) =>
        all.filter(
          (entry) =>
            entry.phase === "sent" &&
            (entry.action === "openUrl" ||
              entry.action === "launchApp" ||
              entry.action === "notificationShade"),
        ).length >= 3,
    );
    const sent = entries.filter((entry) => entry.phase === "sent");
    const urlEntry = sent.find((entry) => entry.action === "openUrl");
    const launchEntry = sent.find((entry) => entry.action === "launchApp");
    const shadeEntry = sent.find((entry) => entry.action === "notificationShade");
    expect(urlEntry).toBeDefined();
    expect(launchEntry).toBeDefined();
    expect(shadeEntry).toBeDefined();
    if (urlEntry !== undefined && urlEntry.phase === "sent") {
      expect(urlEntry.target).toEqual({ urlOrigin: "https://example.com:8443" });
    }
    if (launchEntry !== undefined && launchEntry.phase === "sent") {
      expect(launchEntry.target).toEqual({ package: "com.example.launcher" });
    }
    if (shadeEntry !== undefined && shadeEntry.phase === "sent") {
      expect(shadeEntry.target).toEqual({ mode: "open" });
    }
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("token");
    expect(serialized).not.toContain("private");
  });
});
