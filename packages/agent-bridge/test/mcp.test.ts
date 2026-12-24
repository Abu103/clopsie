import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  McpServer,
  serveMcpStdio,
  type JsonRpcError,
  type JsonRpcResponse,
  type JsonRpcSuccess,
  type McpToolResult,
} from "../src/mcp-server.js";
import { delay, phoneDevice, setupBridge, waitFor, type BridgeFixture, type SetupBridgeOptions } from "./helpers.js";

const fixtures: BridgeFixture[] = [];
const EXPECTED_TOOLS = [
  "bridge_devices",
  "bridge_connect",
  "screen_snapshot",
  "wait_for_change",
  "tap",
  "long_press",
  "swipe",
  "type_text",
  "press_key",
  "screenshot",
  "events_since",
  "bridge_status",
  "bridge_disconnect",
  "bridge_kill_switch",
  "eye_state",
  "eye_watch",
  "eye_act",
  "eye_clip",
  "eye_video",
  "eye_ask",
  "eye_status",
  "eye_start",
  "eye_stop",
  "phone_run",
];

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
  expect("result" in value).toBe(true);
  return value as JsonRpcSuccess;
}

function expectRpcError(response: JsonRpcResponse | null, code: number): JsonRpcError {
  expect(response).not.toBeNull();
  const value = response as JsonRpcResponse;
  expect("error" in value).toBe(true);
  const error = value as JsonRpcError;
  expect(error.error.code).toBe(code);
  return error;
}

function textOf(result: McpToolResult): string {
  return result.content
    .filter((block): block is Extract<McpToolResult["content"][number], { type: "text" }> => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

async function initialize(server: McpServer): Promise<JsonRpcSuccess> {
  const response = await server.handle({
    jsonrpc: "2.0",
    id: nextId++,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "vitest", version: "1.0.0" },
    },
  });
  return expectSuccess(response);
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

describe("Agent Bridge MCP server", () => {
  it("implements initialize, notifications, ping, and lists exactly the 24 contract tools", async () => {
    const fixture = await makeFixture();
    const server = new McpServer({ bridge: fixture.bridge, version: "0.1.0", profile: "full" });

    const early = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expectRpcError(early, -32002);

    const init = await initialize(server);
    expect(init.result).toMatchObject({
      protocolVersion: "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "clopsie-agent-bridge", version: "0.1.0" },
    });
    expect((init.result as { instructions: string }).instructions).toContain("bridge_devices");

    expect(await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(expectSuccess(await server.handle({ jsonrpc: "2.0", id: 2, method: "ping" })).result).toEqual({});

    const listed = expectSuccess(await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/list" }));
    const tools = (listed.result as { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> }).tools;
    expect(tools.map((tool) => tool.name)).toEqual(EXPECTED_TOOLS);
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(10);
      expect(tool.inputSchema.type).toBe("object");
    }

    const unsupported = await server.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    expect(expectSuccess(unsupported).result).toMatchObject({ protocolVersion: "2025-06-18" });

    expectRpcError(await server.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "nope" } }), -32602);
    expectRpcError(await server.handle({ jsonrpc: "2.0", id: 6, method: "resources/list" }), -32601);
    expectRpcError(await server.handle([{ jsonrpc: "2.0", id: 7, method: "ping" }]), -32600);
  });

  it("drives the full tool surface over the loopback mock bridge", async () => {
    const fixture = await makeFixture();
    const server = new McpServer({ bridge: fixture.bridge, version: "0.1.0", profile: "full" });
    await initialize(server);

    const devices = await callTool(server, "bridge_devices");
    expect(devices.isError).toBe(false);
    expect(textOf(devices)).toContain("Paired phones: 1");
    expect(textOf(devices)).toContain("Mock Pixel");
    expect((devices.structuredContent as { devices: unknown[] }).devices).toHaveLength(1);

    const badTap = await callTool(server, "tap", { ref: "n2", x: 1, y: 2 });
    expect(badTap.isError).toBe(true);
    expect((badTap.structuredContent as { error: { code: string; hint: string } }).error.code).toBe("invalid_argument");
    expect(textOf(badTap)).toContain("Hint:");

    const connected = await callTool(server, "bridge_connect");
    expect(connected.isError).toBe(false);
    expect(textOf(connected)).toContain("Connected to Mock Pixel");
    expect(connected.structuredContent).toMatchObject({ transport: "lan", latestSeq: 1 });

    const snapshot = await callTool(server, "screen_snapshot");
    expect(textOf(snapshot)).toContain("Snapshot seq 1");
    expect(textOf(snapshot)).toContain("n2 button");
    expect(snapshot.structuredContent).toMatchObject({ nodeCount: 3, diffApplied: false });

    const tap = await callTool(server, "tap", { ref: "n2" });
    expect(tap.isError).toBe(false);
    expect(textOf(tap)).toContain("Action ok: tap ref n2");
    expect(tap.structuredContent).toMatchObject({ ok: true, action: "tap" });

    const stale = await callTool(server, "tap", { ref: "n999" });
    expect(stale.isError).toBe(true);
    expect((stale.structuredContent as { error: { code: string } }).error.code).toBe("stale_ref");
    expect(textOf(stale)).toContain("stale_ref");

    const longPress = await callTool(server, "long_press", { ref: "n2", durationMs: 400 });
    expect(longPress.structuredContent).toMatchObject({ ok: true, action: "longPress", durationMs: 400 });
    const swipe = await callTool(server, "swipe", { x1: 10, y1: 1000, x2: 900, y2: 200, durationMs: 200 });
    expect(swipe.structuredContent).toMatchObject({ ok: true, action: "swipe", x1: 10, y1: 1000, x2: 900, y2: 200 });
    const typeText = await callTool(server, "type_text", { text: "hello", ref: "n3" });
    expect(typeText.structuredContent).toMatchObject({ ok: true, action: "type", textLength: 5, ref: "n3" });
    const pressKey = await callTool(server, "press_key", { key: "back" });
    expect(pressKey.structuredContent).toMatchObject({ ok: true, action: "back", key: "back" });

    const waitPromise = callTool(server, "wait_for_change", { sinceSeq: 1, timeoutMs: 2000 });
    await delay(20);
    await fixture.mock.pushEvent({ event: "text", detail: { ref: "n3", value: "hello" } });
    const waitResult = await waitPromise;
    expect(waitResult.isError).toBe(false);
    expect(textOf(waitResult)).toContain("Change after seq 1");
    expect(waitResult.structuredContent).toMatchObject({ changed: true, timedOut: false, latestSeq: 2 });

    const timeout = await callTool(server, "wait_for_change", { sinceSeq: 2, timeoutMs: 10 });
    expect(timeout.isError).toBe(false);
    expect(textOf(timeout)).toContain("No change after seq 2");
    expect(timeout.structuredContent).toMatchObject({ changed: false, timedOut: true });

    const events = await callTool(server, "events_since", { sinceSeq: 0 });
    expect(textOf(events)).toContain("Events after seq 0: 1 event(s)");
    expect((events.structuredContent as { events: unknown[] }).events).toHaveLength(1);

    const shot = await callTool(server, "screenshot");
    expect(shot.isError).toBe(false);
    const image = shot.content.find((block) => block.type === "image");
    expect(image).toBeDefined();
    if (image !== undefined && image.type === "image") {
      expect(image.mimeType).toBe("image/jpeg");
      expect(image.data.startsWith("/9j/")).toBe(true);
    }
    expect(shot.structuredContent).toMatchObject({ format: "jpeg", width: 1080, height: 2400 });
    expect(fixture.mock.capturesReceived).toHaveLength(1);

    const status = await callTool(server, "bridge_status");
    expect(textOf(status)).toContain("Clopsie Agent Bridge 0.1.0");
    expect(textOf(status)).toContain("contract v1");
    expect(status.structuredContent).toMatchObject({ contractVersion: 1, activeConnections: 1 });

    const disconnected = await callTool(server, "bridge_disconnect");
    expect(disconnected.isError).toBe(false);
    expect(textOf(disconnected)).toContain("Disconnected: Mock Pixel");
    expect(disconnected.structuredContent).toMatchObject({ activeConnections: 0 });

    const afterDisconnect = await callTool(server, "screen_snapshot");
    expect(afterDisconnect.isError).toBe(true);
    expect((afterDisconnect.structuredContent as { error: { code: string } }).error.code).toBe("not_connected");
  });

  it("serves newline-delimited JSON-RPC over stdio streams and reports parse errors", async () => {
    const fixture = await makeFixture();
    const input = new PassThrough();
    const output = new PassThrough();
    const handle = serveMcpStdio({ input, output, bridge: fixture.bridge, version: "0.1.0", profile: "full" });
    let buffer = "";
    output.on("data", (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    const lines = (): string[] => buffer.split("\n").filter((line) => line.trim().length > 0);

    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio", version: "1" } },
      })}\n`,
    );
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" })}\n`);
    input.write("{\n");
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "bridge_devices", arguments: {} },
      })}\n`,
    );

    await waitFor(() => lines().length >= 4, 3000, "stdio responses");
    const responses = lines().map((line) => JSON.parse(line) as JsonRpcResponse);
    const initializeResponse = responses.find((response) => response.id === 10);
    expect(initializeResponse).toBeDefined();
    expect("result" in (initializeResponse as JsonRpcResponse)).toBe(true);
    const listResponse = responses.find((response) => response.id === 11) as JsonRpcSuccess;
    expect((listResponse.result as { tools: unknown[] }).tools).toHaveLength(24);
    const parseError = responses.find((response) => response.id === null);
    expect(parseError).toBeDefined();
    if (parseError !== undefined && "error" in parseError) {
      expect(parseError.error.code).toBe(-32700);
    }
    const devicesResponse = responses.find((response) => response.id === 12) as JsonRpcSuccess;
    expect((devicesResponse.result as { isError: boolean }).isError).toBe(false);
    expect(textOf(devicesResponse.result as McpToolResult)).toContain("Paired phones: 1");

    await handle.close();
  });

  it("strips control characters and bounds phone-supplied device names in text output", async () => {
    const evilName = `Evil\u001b[31m\nPixel${"x".repeat(200)}`;
    const fixture = await makeFixture({ mock: { device: { ...phoneDevice, name: evilName } } });
    const evilDevice = { ...phoneDevice, name: evilName };
    await fixture.peerStore.add({
      device: evilDevice,
      fingerprint: fixture.peerRecord.fingerprint,
      pairedAt: Date.now(),
      lastLan: { ...fixture.endpoint },
    });
    const server = new McpServer({ bridge: fixture.bridge, version: "0.1.0", profile: "full" });
    await initialize(server);

    const devices = await callTool(server, "bridge_devices");
    const connected = await callTool(server, "bridge_connect");
    const tap = await callTool(server, "tap", { ref: "n2" });
    for (const result of [devices, connected, tap]) {
      expect(result.isError, JSON.stringify(result.structuredContent)).toBe(false);
      const text = textOf(result);
      // Tabs and newlines are separators the formatter emits itself; no other
      // C0/C1 control character may survive from the phone-supplied name.
      expect(text).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
      expect(text.length).toBeLessThan(1200);
    }
    expect(textOf(devices)).toContain("Evil [31m Pixel");
    expect(textOf(connected)).toContain("Connected to Evil [31m Pixel");
  });
});
