/**
 * Issue #48 PC-side hardening: control-character stripping on the remote error
 * path, MockBridge export/bind restrictions.
 */
import { afterEach, describe, expect, it } from "vitest";
import { BridgeError } from "../src/errors.js";
import * as publicEntry from "../src/index.js";
import { McpServer, type JsonRpcResponse, type JsonRpcSuccess, type McpToolResult } from "../src/mcp-server.js";
import { MockBridge } from "../src/mock-bridge.js";
import { mapRemoteError } from "../src/session.js";
import { setupBridge, waitFor, type BridgeFixture, type SetupBridgeOptions } from "./helpers.js";

const fixtures: BridgeFixture[] = [];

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

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

describe("issue 48 remote error control characters", () => {
  it("replaces C0/C1 control characters with collapsed single spaces in the phone error code and text", () => {
    const mapped = mapRemoteError({
      code: "failed\u0000",
      message: "line1\nline2\u001b[31mred\u0007\u007f\u0085 tail",
    });
    expect(mapped.code).toBe("remote_error");
    // Each control character becomes one space and whitespace runs collapse to one space.
    expect(mapped.message).toBe("phone error failed: line1 line2 [31mred tail");
    expect(mapped.details?.remoteCode).toBe("failed");
    expect(mapped.message).not.toMatch(CONTROL_CHARS);
  });

  it("lets control characters not defeat mapped error codes or the pairing hint", () => {
    const mapped = mapRemoteError({ code: " unpaired\u0000 ", message: "no peer" });
    expect(mapped.code).toBe("permission_denied");
    expect(mapped.hint).toBeDefined();
    expect(mapped.details?.remoteCode).toBe("unpaired");
  });

  it("maps an all-control-character message to an empty but control-free text", () => {
    const mapped = mapRemoteError({ code: "busy", message: "\u0000\u001b\r\n\t\u0007" });
    expect(mapped.message).toBe("phone error busy: ");
    expect(mapped.message).not.toMatch(CONTROL_CHARS);
  });

  it("keeps the session up and records the stripped error when the phone pushes control characters", async () => {
    const fixture = await makeFixture();
    await fixture.bridge.connect();
    await fixture.mock.pushError("busy", "device\u0007 busy\nretry\u001b[0m");
    await waitFor(() => {
      const device = fixture.bridge.listDevices().devices[0];
      const remote = device.connection?.lastRemoteError;
      return remote !== null && remote !== undefined;
    }, 2000, "remote error recorded");
    const device = fixture.bridge.listDevices().devices[0];
    expect(device.connected).toBe(true);
    const remote = device.connection?.lastRemoteError;
    expect(remote?.code).toBe("remote_error");
    expect(remote?.message).toBe("phone error busy: device busy retry [0m");
    expect(remote?.message).not.toMatch(CONTROL_CHARS);
  });

  it("strips control characters from action.result error text and its details", async () => {
    const fixture = await makeFixture({
      mock: {
        actionHandler: () => ({ ok: false, error: "bad\u0007\nref\u001b[0m" }),
      },
    });
    await fixture.bridge.connect();
    const error: unknown = await fixture.bridge.tap(undefined, { ref: "n2" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BridgeError);
    const bridgeError = error as BridgeError;
    expect(bridgeError.code).toBe("action_failed");
    expect(bridgeError.message).toBe("phone rejected tap: bad ref [0m");
    expect(bridgeError.details?.remoteError).toBe("bad ref [0m");
    expect(bridgeError.message).not.toMatch(CONTROL_CHARS);
  });
});

describe("issue 73 v1.2 URL and package hardening", () => {
  it("rejects unsafe or oversized URLs and packages before any action is sent", async () => {
    const fixture = await makeFixture();
    const server = new McpServer({ bridge: fixture.bridge });
    let nextId = 1;
    const rpc = async (method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> => {
      const response = await server.handle({ jsonrpc: "2.0", id: nextId++, method, ...(params ? { params } : {}) });
      if (response === null) throw new Error("expected a response");
      return response;
    };
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<McpToolResult> => {
      const response = await rpc("tools/call", { name, arguments: args });
      if (!("result" in response)) throw new Error(`expected a result, got ${JSON.stringify(response)}`);
      return (response as JsonRpcSuccess).result as McpToolResult;
    };

    const initialized = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "vitest", version: "1.0.0" },
    });
    expect("result" in initialized).toBe(true);
    const connected = await call("phone_connect");
    expect(connected.isError, JSON.stringify(connected.structuredContent)).toBe(false);

    const cases: Array<Record<string, unknown>> = [
      { action: "openUrl", url: "https://example.com/a\u0000b" },
      { action: "openUrl", url: "https://example.com/a b" },
      { action: "openUrl", url: "https://example.com/a\tb" },
      { action: "openUrl", url: "https://user:pass@example.com" },
      { action: "openUrl", url: "https://example.com\\@evil.example" },
      { action: "openUrl", url: "javascript:alert(1)" },
      { action: "openUrl", url: "file:///sdcard/x" },
      { action: "openUrl", url: "content://com.example/x" },
      { action: "openUrl", url: "intent:#Intent;end" },
      { action: "openUrl", url: `https://example.com/${"a".repeat(2048)}` },
      { action: "launchApp", package: `com.${"a".repeat(252)}` },
      { action: "launchApp", package: "com.example\n" },
      { action: "launchApp", package: "com.1example" },
    ];
    for (const args of cases) {
      const result = await call("phone_act", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect((result.structuredContent as { error: { code: string } }).error.code).toBe("invalid_argument");
    }

    expect(fixture.mock.receivedActions).toHaveLength(0);
    expect(fixture.bridge.listDevices().devices[0].connected).toBe(true);
    expect(fixture.bridge.eyeStatus().running).toBe(true);
  });
});

describe("issue 48 MockBridge export and bind hardening", () => {
  it("does not expose MockBridge from the public entry", () => {
    expect("MockBridge" in publicEntry).toBe(false);
    expect("MOCK_PHONE_DEVICE" in publicEntry).toBe(false);
    expect("MOCK_SNAPSHOT_NODES" in publicEntry).toBe(false);
  });

  it("refuses a non-loopback bind without a fingerprint allowlist", async () => {
    const mock = new MockBridge({ host: "0.0.0.0" });
    try {
      await expect(mock.listen()).rejects.toMatchObject({
        code: "invalid_argument",
        message: expect.stringContaining("non-loopback bind"),
      });
      expect(mock.port).toBeNull();
    } finally {
      await mock.close();
    }
  });

  it("refuses a non-loopback bind for a wildcard host spelled as an empty string", async () => {
    const mock = new MockBridge({ host: "" });
    try {
      await expect(mock.listen()).rejects.toMatchObject({ code: "invalid_argument" });
      expect(mock.port).toBeNull();
    } finally {
      await mock.close();
    }
  });

  it("allows a non-loopback bind when a fingerprint allowlist is set", async () => {
    const mock = new MockBridge({ host: "0.0.0.0", pairedClientFingerprints: ["abc"] });
    try {
      const address = await mock.listen();
      expect(address.port).toBeGreaterThan(0);
      expect(mock.port).toBe(address.port);
    } finally {
      await mock.close();
    }
  });

  it("still binds loopback without an allowlist", async () => {
    const mock = new MockBridge();
    try {
      const address = await mock.listen();
      expect(address.host).toBe("127.0.0.1");
      expect(address.port).toBeGreaterThan(0);
    } finally {
      await mock.close();
    }
  });
});