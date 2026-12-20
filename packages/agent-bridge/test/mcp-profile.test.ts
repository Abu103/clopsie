/**
 * Issue #73 weak/full MCP profile: the 8-tool phone_* surface, the unchanged
 * 23-tool full surface, lifecycle composition, capability gating, and status
 * merging.
 */
import { afterEach, describe, expect, it } from "vitest";
import { BridgeError } from "../src/errors.js";
import {
  McpServer,
  parseBridgeMcpProfile,
  type BridgeMcpProfile,
  type JsonRpcResponse,
  type JsonRpcSuccess,
  type McpTool,
  type McpToolResult,
} from "../src/mcp-server.js";
import { BRIDGE_DEFAULT_CAPABILITIES, BRIDGE_V1_2_CAPABILITIES } from "../src/protocol.js";
import { setupBridge, waitFor, type BridgeFixture, type SetupBridgeOptions } from "./helpers.js";

const fixtures: BridgeFixture[] = [];

const WEAK_TOOLS = [
  "phone_devices",
  "phone_connect",
  "phone_observe",
  "phone_act",
  "phone_screenshot",
  "phone_clip",
  "phone_status",
  "phone_disconnect",
];

const FULL_TOOL_COUNT = 23;

async function makeFixture(options: SetupBridgeOptions = {}): Promise<BridgeFixture> {
  const fixture = await setupBridge(options);
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) {
    await fixture.cleanup();
  }
});

let nextId = 1;

function expectSuccess(response: JsonRpcResponse | null): JsonRpcSuccess {
  expect(response).not.toBeNull();
  const value = response as JsonRpcResponse;
  if (!("result" in value)) throw new Error(`expected a result, got ${JSON.stringify(value)}`);
  return value as JsonRpcSuccess;
}

async function initialize(server: McpServer): Promise<JsonRpcSuccess> {
  return expectSuccess(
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

async function toolsOf(server: McpServer): Promise<McpTool[]> {
  const listed = expectSuccess(await server.handle({ jsonrpc: "2.0", id: nextId++, method: "tools/list" }));
  return (listed.result as { tools: McpTool[] }).tools;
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

function textOf(result: McpToolResult): string {
  return result.content
    .filter((block): block is Extract<McpToolResult["content"][number], { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

async function waitForEyeState(fixture: BridgeFixture): Promise<void> {
  await waitFor(() => {
    try {
      return fixture.bridge.eyeState().state.revision > 0;
    } catch {
      return false;
    }
  }, 3000, "Eye state");
}

function errorOf(result: McpToolResult): { code: string; hint?: string; reason?: string } {
  return (result.structuredContent as { error: { code: string; hint?: string; reason?: string } }).error;
}

describe("Agent Bridge MCP profiles", () => {
  it("defaults to the weak profile with exactly the 8 phone_* tools", async () => {
    const fixture = await makeFixture();
    const server = new McpServer({ bridge: fixture.bridge, version: "0.1.0" });
    expect(server.profile).toBe("weak");

    const init = await initialize(server);
    expect((init.result as { instructions: string }).instructions).toContain("phone_connect");

    const tools = await toolsOf(server);
    expect(tools.map((tool) => tool.name)).toEqual(WEAK_TOOLS);
    const names = tools.map((tool) => tool.name);
    for (const hidden of [
      "eye_ask",
      "eye_video",
      "eye_state",
      "eye_act",
      "bridge_devices",
      "bridge_connect",
      "screen_snapshot",
      "tap",
      "screenshot",
    ]) {
      expect(names).not.toContain(hidden);
    }
    expect(names.some((name) => name.startsWith("vision_"))).toBe(false);
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema.type).toBe("object");
    }
  });

  it("keeps the 23-tool full surface and extends eye_act with the v1.2 inputs", async () => {
    const fixture = await makeFixture();
    const server = new McpServer({ bridge: fixture.bridge, version: "0.1.0", profile: "full" });
    await initialize(server);
    const tools = await toolsOf(server);
    expect(tools).toHaveLength(FULL_TOOL_COUNT);
    expect(tools.map((tool) => tool.name)).toContain("eye_ask");
    expect(tools.map((tool) => tool.name)).toContain("eye_video");

    const eyeAct = tools.find((tool) => tool.name === "eye_act");
    expect(eyeAct).toBeDefined();
    const properties = (eyeAct as McpTool).inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(properties.package).toBeDefined();
    expect(properties.url).toBeDefined();
    expect(properties.mode).toBeDefined();
    expect(properties.action.enum).toEqual(
      expect.arrayContaining(["launchApp", "openUrl", "notificationShade", "imeAction"]),
    );
  });

  it("parses the profile from the environment and fails startup on an invalid value", async () => {
    expect(parseBridgeMcpProfile(undefined)).toBe("weak");
    expect(parseBridgeMcpProfile("")).toBe("weak");
    expect(parseBridgeMcpProfile("weak")).toBe("weak");
    expect(parseBridgeMcpProfile(" full ")).toBe("full");
    let error: unknown;
    try {
      parseBridgeMcpProfile("strong");
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BridgeError);
    expect((error as BridgeError).code).toBe("invalid_argument");
    expect((error as BridgeError).message).toContain("CLOPSIE_BRIDGE_PROFILE");

    const fixture = await makeFixture();
    expect(
      () => new McpServer({ bridge: fixture.bridge, profile: "bogus" as BridgeMcpProfile }),
    ).toThrowError(/CLOPSIE_BRIDGE_PROFILE/);
  });

  it("phone_connect starts Eye and phone_disconnect stops Eye then disconnects", async () => {
    const fixture = await makeFixture();
    const server = new McpServer({ bridge: fixture.bridge });
    await initialize(server);

    const connected = await callTool(server, "phone_connect");
    expect(connected.isError).toBe(false);
    expect(textOf(connected)).toContain("Connected to Mock Pixel");
    expect(textOf(connected)).toContain("Eye daemon started");
    expect(connected.structuredContent).toMatchObject({
      connection: { connected: true },
      eye: { running: true, alreadyRunning: false },
    });
    expect(fixture.bridge.eyeStatus().running).toBe(true);

    const disconnected = await callTool(server, "phone_disconnect");
    expect(disconnected.isError).toBe(false);
    expect(textOf(disconnected)).toContain("Disconnected: Mock Pixel");
    expect(disconnected.structuredContent).toMatchObject({ activeConnections: 0 });
    const eye = (disconnected.structuredContent as { eye: { stopped: unknown[] } }).eye;
    expect(eye.stopped).toHaveLength(1);
    expect(fixture.bridge.eyeStatus().running).toBe(false);
  });

  it("phone_connect is all-or-nothing and disconnects when Eye fails to start", async () => {
    const fixture = await makeFixture();
    const server = new McpServer({ bridge: fixture.bridge });
    await initialize(server);

    const originalDisconnect = fixture.bridge.disconnect.bind(fixture.bridge);
    let disconnectCalls = 0;
    fixture.bridge.disconnect = async (ref?: string) => {
      disconnectCalls += 1;
      return originalDisconnect(ref);
    };
    fixture.bridge.eyeStart = async () => {
      throw new BridgeError("eye_not_started", "forced Eye failure");
    };

    const result = await callTool(server, "phone_connect");
    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe("eye_not_started");
    expect(disconnectCalls).toBe(1);
    expect(fixture.bridge.listDevices().devices[0].connected).toBe(false);
  });

  it("phone_observe returns one shape for immediate state and for a bounded wait", async () => {
    const fixture = await makeFixture();
    const server = new McpServer({ bridge: fixture.bridge });
    await initialize(server);
    expect((await callTool(server, "phone_connect")).isError).toBe(false);
    await waitForEyeState(fixture);

    const observed = await callTool(server, "phone_observe");
    expect(observed.isError).toBe(false);
    expect(textOf(observed)).toContain("Eye state rev");
    expect(observed.structuredContent).toMatchObject({
      changed: false,
      timedOut: false,
      diff: null,
      sinceRevision: null,
    });
    const revision = (observed.structuredContent as { revision: number }).revision;
    expect(revision).toBeGreaterThan(0);

    const waited = await callTool(server, "phone_observe", { sinceRevision: revision, timeoutMs: 25 });
    expect(waited.isError).toBe(false);
    expect(waited.structuredContent).toMatchObject({ changed: false, timedOut: true, diff: null });

    const unknown = await callTool(server, "phone_observe", { sinceSeq: 1 });
    expect(unknown.isError).toBe(true);
    expect(errorOf(unknown).code).toBe("invalid_argument");
  });

  it("phone_act gates v1.2 actions on the phone capability before sending", async () => {
    const older = await makeFixture({ mock: { capabilities: [...BRIDGE_DEFAULT_CAPABILITIES] } });
    const olderServer = new McpServer({ bridge: older.bridge });
    await initialize(olderServer);
    expect((await callTool(olderServer, "phone_connect")).isError).toBe(false);
    await waitForEyeState(older);

    const refused = await callTool(olderServer, "phone_act", {
      action: "launchApp",
      package: "com.android.settings",
    });
    expect(refused.isError).toBe(true);
    expect(errorOf(refused).code).toBe("unsupported");
    expect(errorOf(refused).hint).toMatch(/launch-app/);
    expect(older.mock.receivedActions).toHaveLength(0);

    const newer = await makeFixture({
      mock: { capabilities: [...BRIDGE_DEFAULT_CAPABILITIES, ...BRIDGE_V1_2_CAPABILITIES] },
      bridge: { eye: { settleQuietMs: 20, settleTimeoutMs: 200 } },
    });
    const newerServer = new McpServer({ bridge: newer.bridge });
    await initialize(newerServer);
    expect((await callTool(newerServer, "phone_connect")).isError).toBe(false);
    await waitForEyeState(newer);

    const sent = await callTool(newerServer, "phone_act", {
      action: "openUrl",
      url: "https://example.com/path?q=1",
      settleTimeoutMs: 50,
    });
    expect(sent.isError, JSON.stringify(sent.structuredContent)).toBe(false);
    expect(newer.mock.receivedActions.at(-1)).toMatchObject({
      action: "openUrl",
      url: "https://example.com/path?q=1",
    });
    expect(textOf(sent)).toContain("openUrl");

    const invalid = await callTool(newerServer, "phone_act", {
      action: "notificationShade",
      mode: "close",
    });
    expect(invalid.isError).toBe(true);
    expect(errorOf(invalid).code).toBe("invalid_argument");
  });

  it("phone_status merges bridge and Eye and reports an Eye error inline", async () => {
    const fixture = await makeFixture();
    const server = new McpServer({ bridge: fixture.bridge });
    await initialize(server);
    await callTool(server, "phone_connect");

    const status = await callTool(server, "phone_status");
    expect(status.isError).toBe(false);
    expect(textOf(status)).toContain("Clopsie Agent Bridge 0.1.0");
    expect(textOf(status)).toContain("Eye running");
    expect(status.structuredContent).toMatchObject({
      bridge: { contractVersion: 1, activeConnections: 1 },
      eye: { running: true },
    });

    fixture.bridge.eyeStatus = () => {
      throw new BridgeError("state_error", "forced Eye status failure");
    };
    const broken = await callTool(server, "phone_status");
    expect(broken.isError).toBe(false);
    expect(textOf(broken)).toContain("Eye error state_error");
    expect((broken.structuredContent as { eye: { error: { code: string } } }).eye.error.code).toBe(
      "state_error",
    );
  });

  it("phone_disconnect tolerates eye_not_started and still closes the bridge", async () => {
    const fixture = await makeFixture();
    const server = new McpServer({ bridge: fixture.bridge });
    await initialize(server);
    await fixture.bridge.connect();
    fixture.bridge.eyeStop = () => {
      throw new BridgeError("eye_not_started", "no daemon");
    };

    const result = await callTool(server, "phone_disconnect");
    expect(result.isError).toBe(false);
    expect(textOf(result)).toContain("Disconnected: Mock Pixel");
    expect(result.structuredContent).toMatchObject({ activeConnections: 0, eye: null, eyeError: null });
  });

  it("bounds phone_clip and returns an image from phone_screenshot", async () => {
    const fixture = await makeFixture();
    const server = new McpServer({ bridge: fixture.bridge });
    await initialize(server);
    await callTool(server, "phone_connect");
    await waitForEyeState(fixture);

    const tooLong = await callTool(server, "phone_clip", { seconds: 20 });
    expect(tooLong.isError).toBe(true);
    expect(errorOf(tooLong).code).toBe("invalid_argument");
    const tooMany = await callTool(server, "phone_clip", { maxKeyframes: 8 });
    expect(tooMany.isError).toBe(true);
    expect(errorOf(tooMany).code).toBe("invalid_argument");
    const clip = await callTool(server, "phone_clip", { seconds: 10, maxKeyframes: 2 });
    expect(clip.isError).toBe(false);

    const shot = await callTool(server, "phone_screenshot");
    expect(shot.isError).toBe(false);
    const image = shot.content.find((block) => block.type === "image");
    expect(image).toBeDefined();
    if (image !== undefined && image.type === "image") {
      expect(image.mimeType).toBe("image/jpeg");
      expect(image.data.startsWith("/9j/")).toBe(true);
    }
  });
});