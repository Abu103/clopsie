/**
 * phone_run: Maestro-like YAML subset parser, bounded execution over the
 * loopback mock bridge, capability gating, failure handling, dry-run, and
 * safety reuse (sensitive packages, kill switch, audit redaction).
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentBridge } from "../src/bridge.js";
import type { BridgeAuditEntry } from "../src/audit-log.js";
import { BridgeError } from "../src/errors.js";
import type { BridgeNode } from "../src/protocol.js";
import {
  McpServer,
  type JsonRpcResponse,
  type JsonRpcSuccess,
  type McpToolResult,
} from "../src/mcp-server.js";
import { MockBridge, type MockActionHandler } from "../src/mock-bridge.js";
import {
  PHONE_RUN_DEFAULT_MAX_STEPS,
  PHONE_RUN_DEFAULT_WAIT_TIMEOUT_MS,
  PHONE_RUN_MAX_SCRIPT_BYTES,
  PHONE_RUN_MAX_STEPS,
  PHONE_RUN_MAX_WAIT_TIMEOUT_MS,
  parsePhoneRunScript,
  type PhoneRunResult,
} from "../src/phone-run.js";
import { BRIDGE_DEFAULT_CAPABILITIES, BRIDGE_V1_2_CAPABILITIES } from "../src/protocol.js";
import {
  delay,
  setupBridge,
  waitFor,
  type BridgeFixture,
  type SetupBridgeOptions,
} from "./helpers.js";

const V12_CAPS = [...BRIDGE_DEFAULT_CAPABILITIES, ...BRIDGE_V1_2_CAPABILITIES];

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

function makeV12Options(extra: SetupBridgeOptions = {}, handler?: MockActionHandler): SetupBridgeOptions {
  const extraBridge = extra.bridge ?? {};
  return {
    ...extra,
    mock: {
      capabilities: [...V12_CAPS],
      ...(handler !== undefined ? { actionHandler: handler } : {}),
      ...(extra.mock ?? {}),
    },
    bridge: {
      ...extraBridge,
      eye: { settleQuietMs: 20, settleTimeoutMs: 150, ...(extraBridge.eye ?? {}) },
    },
  };
}

function mockNodes(...nodes: BridgeNode[]): BridgeNode[] {
  return [
    { ref: "n1", role: "window", label: "Home", flags: ["enabled"], bounds: [0, 0, 1080, 2400] },
    ...nodes,
  ];
}

function uiNode(
  ref: string,
  label: string | undefined,
  text: string | undefined,
  interactive = true,
): BridgeNode {
  const node: BridgeNode = {
    ref,
    role: interactive ? "button" : "text",
    flags: interactive ? ["clickable", "enabled"] : ["enabled"],
    bounds: [48, 100, 672, 200],
    parent: "n1",
  };
  if (label !== undefined) node.label = label;
  if (text !== undefined) node.text = text;
  return node;
}

async function makeFixtureWithNodes(nodes: BridgeNode[]): Promise<BridgeFixture> {
  return makeFixture(
    makeV12Options({
      mock: { initialSnapshot: { nodes: mockNodes(...nodes) } },
    }),
  );
}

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
}

async function connectWeak(fixture: BridgeFixture): Promise<McpServer> {
  const server = new McpServer({ bridge: fixture.bridge });
  await initialize(server);
  const connected = await callTool(server, "phone_connect");
  expect(connected.isError, JSON.stringify(connected.structuredContent)).toBe(false);
  await waitForEyeState(fixture);
  return server;
}

function resultOf(result: McpToolResult): PhoneRunResult {
  return result.structuredContent as unknown as PhoneRunResult;
}

function toolErrorOf(result: McpToolResult): { code: string; message: string; hint: string; reason?: string } {
  return (result.structuredContent as { error: { code: string; message: string; hint: string; reason?: string } })
    .error;
}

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

function expectInvalidScript(fn: () => unknown, pattern: RegExp): BridgeError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BridgeError);
  const error = caught as BridgeError;
  expect(error.code).toBe("invalid_argument");
  expect(error.message).toMatch(pattern);
  expect(error.hint).toBeTruthy();
  return error;
}

describe("phone_run script parser", () => {
  it("parses all five command families with Maestro-like aliases", () => {
    const plan = parsePhoneRunScript(
      [
        "appId: com.example.app",
        "---",
        "# open the app and a link",
        "- launchApp",
        '- openLink: "https://example.com/path?q=1"',
        "- open:",
        "    package: com.example.other",
        '- tapOn: "Save"',
        "- tapOn:",
        "    text: 'Search'",
        '- inputText: "hello world"',
        "- extendedWaitUntil:",
        '    visible: "Done"',
        "    timeout: 4000",
        '- wait: "Ready"',
        '- assertVisible: "Done"',
        "- assertNotVisible:",
        '    text: "Error"',
        "- expect:",
        '    notVisible: "Busy"',
      ].join("\n"),
    );
    expect(plan.appId).toBe("com.example.app");
    expect(plan.steps).toHaveLength(11);
    expect(plan.steps.map((step) => step.command)).toEqual([
      "open",
      "open",
      "open",
      "tap",
      "tap",
      "type",
      "wait",
      "wait",
      "expect",
      "expect",
      "expect",
    ]);
    expect(plan.steps[0]).toMatchObject({
      index: 1,
      command: "open",
      alias: "launchApp",
      target: { type: "launchApp", package: "com.example.app" },
    });
    expect(plan.steps[0].line).toBe(4);
    expect(plan.steps[1]).toMatchObject({
      command: "open",
      alias: "openLink",
      target: { type: "openUrl", url: "https://example.com/path?q=1" },
    });
    expect(plan.steps[2]).toMatchObject({
      command: "open",
      alias: "open",
      target: { type: "launchApp", package: "com.example.other" },
    });
    expect(plan.steps[3]).toMatchObject({
      command: "tap",
      alias: "tapOn",
      target: { type: "text", text: "Save" },
    });
    expect(plan.steps[4]).toMatchObject({
      command: "tap",
      alias: "tapOn",
      target: { type: "text", text: "Search" },
    });
    expect(plan.steps[5]).toMatchObject({
      command: "type",
      alias: "inputText",
      text: "hello world",
    });
    expect(plan.steps[6]).toMatchObject({
      command: "wait",
      alias: "extendedWaitUntil",
      target: { type: "visible", text: "Done" },
      timeoutMs: 4000,
    });
    expect(plan.steps[7]).toMatchObject({
      command: "wait",
      alias: "wait",
      target: { type: "visible", text: "Ready" },
      timeoutMs: PHONE_RUN_DEFAULT_WAIT_TIMEOUT_MS,
    });
    expect(plan.steps[8]).toMatchObject({
      command: "expect",
      alias: "assertVisible",
      visible: true,
      text: "Done",
    });
    expect(plan.steps[9]).toMatchObject({
      command: "expect",
      alias: "assertNotVisible",
      visible: false,
      text: "Error",
    });
    expect(plan.steps[10]).toMatchObject({
      command: "expect",
      alias: "expect",
      visible: false,
      text: "Busy",
    });
  });

  it("parses tap targets by text, id, ref, numeric coordinates, and percentages", () => {
    const plan = parsePhoneRunScript(
      [
        '- tapOn: "Save"',
        "- tapOn:",
        "    id: e2",
        "- tapOn:",
        "    ref: n2",
        "- tapOn:",
        "    x: 100",
        "    y: 200",
        "- tapOn:",
        '    point: "50%,50%"',
        "- tapOn:",
        '    point: "10,20"',
      ].join("\n"),
    );
    expect(plan.steps[0]).toMatchObject({ command: "tap", target: { type: "text", text: "Save" } });
    expect(plan.steps[1]).toMatchObject({ command: "tap", target: { type: "id", id: "e2" } });
    expect(plan.steps[2]).toMatchObject({ command: "tap", target: { type: "ref", ref: "n2" } });
    expect(plan.steps[3]).toMatchObject({ command: "tap", target: { type: "coords", x: 100, y: 200 } });
    expect(plan.steps[4]).toMatchObject({ command: "tap", target: { type: "percent", xPercent: 50, yPercent: 50 } });
    expect(plan.steps[5]).toMatchObject({ command: "tap", target: { type: "coords", x: 10, y: 20 } });
  });

  it("parses wait for change, visible text, and not-visible text with bounded timeouts", () => {
    const plan = parsePhoneRunScript(
      [
        "- wait: 250",
        "- wait:",
        "    timeoutMs: 1500",
        "- wait:",
        '    visible: "Done"',
        "    timeout: 300",
        "- extendedWaitUntil:",
        '    notVisible: "Loading"',
      ].join("\n"),
    );
    expect(plan.steps[0]).toMatchObject({
      command: "wait",
      target: { type: "change" },
      timeoutMs: 250,
    });
    expect(plan.steps[1]).toMatchObject({
      command: "wait",
      target: { type: "change" },
      timeoutMs: 1500,
    });
    expect(plan.steps[2]).toMatchObject({
      command: "wait",
      target: { type: "visible", text: "Done" },
      timeoutMs: 300,
    });
    expect(plan.steps[3]).toMatchObject({
      command: "wait",
      target: { type: "notVisible", text: "Loading" },
      timeoutMs: PHONE_RUN_DEFAULT_WAIT_TIMEOUT_MS,
    });
  });

  it("parses open with package or url and treats http(s) values as URLs", () => {
    const plan = parsePhoneRunScript(
      [
        "- open: https://example.com/path",
        "- open: com.example.app",
        "- open:",
        "    url: http://example.com:8080/a",
        "- openLink: https://example.com",
      ].join("\n"),
    );
    expect(plan.steps[0]).toMatchObject({
      command: "open",
      target: { type: "openUrl", url: "https://example.com/path" },
    });
    expect(plan.steps[1]).toMatchObject({
      command: "open",
      target: { type: "launchApp", package: "com.example.app" },
    });
    expect(plan.steps[2]).toMatchObject({
      command: "open",
      target: { type: "openUrl", url: "http://example.com:8080/a" },
    });
    expect(plan.steps[3]).toMatchObject({
      command: "open",
      target: { type: "openUrl", url: "https://example.com/" },
    });
  });

  it("supports comments, blank lines, inline comments, and single-quoted values", () => {
    const plan = parsePhoneRunScript(
      [
        "",
        "# leading comment",
        "- tapOn: 'Save' # tap save",
        "- inputText: 'it''s fine'",
        "",
      ].join("\n"),
    );
    expect(plan.steps).toHaveLength(2);
    expect(plan.steps[0]).toMatchObject({ target: { type: "text", text: "Save" } });
    expect(plan.steps[1]).toMatchObject({ text: "it's fine" });
  });

  it("rejects unknown commands with the accepted command list in the hint", () => {
    const error = expectInvalidScript(() => parsePhoneRunScript("- swipe: up"), /unknown command "swipe"/i);
    expect(error.message).toMatch(/line 1/);
    expect(error.hint).toContain("open");
    expect(error.hint).toContain("launchApp");
    expect(error.hint).toContain("openLink");
    expect(error.hint).toContain("tapOn");
    expect(error.hint).toContain("inputText");
    expect(error.hint).toContain("extendedWaitUntil");
    expect(error.hint).toContain("assertVisible");
    expect(error.hint).toContain("assertNotVisible");
  });

  it("rejects invalid open commands before any phone call", () => {
    expectInvalidScript(
      () => parsePhoneRunScript("- open:\n    package: com.example.app\n    url: https://example.com"),
      /package or url, not both/i,
    );
    expectInvalidScript(() => parsePhoneRunScript("- open: javascript:alert(1)"), /http or https/i);
    expectInvalidScript(() => parsePhoneRunScript("- launchApp: Settings"), /dotted Android package/i);
    expectInvalidScript(() => parsePhoneRunScript("- open:"), /requires package or url/i);
    expectInvalidScript(
      () => parsePhoneRunScript('- openLink: "http://user:pass@example.com"'),
      /credentials/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript('- launchApp:\n    url: https://example.com'),
      /unknown field "url"/i,
    );
  });

  it("rejects invalid tap targets before any phone call", () => {
    expectInvalidScript(() => parsePhoneRunScript("- tapOn:"), /requires one of text, id, ref, x and y, or point/i);
    expectInvalidScript(
      () => parsePhoneRunScript('- tapOn:\n    text: "Save"\n    ref: e2'),
      /only one target/i,
    );
    expectInvalidScript(() => parsePhoneRunScript("- tapOn:\n    x: 10"), /both x and y/i);
    expectInvalidScript(
      () => parsePhoneRunScript("- tapOn:\n    x: 10\n    y: 20\n    point: '10,20'"),
      /only one target/i,
    );
    expectInvalidScript(() => parsePhoneRunScript('- tapOn: ""'), /must not be empty/i);
    expectInvalidScript(() => parsePhoneRunScript("- tapOn:\n    bogus: 1"), /unknown field "bogus"/i);
  });

  it("rejects invalid type and expect commands before any phone call", () => {
    expectInvalidScript(() => parsePhoneRunScript('- inputText: ""'), /must not be empty/i);
    const oversized = `- inputText: "${"a".repeat(16385)}"`;
    expectInvalidScript(() => parsePhoneRunScript(oversized), /exceeds 16384 bytes UTF-8/);
    expectInvalidScript(() => parsePhoneRunScript("- expect:"), /requires visible, notVisible, or text/i);
    expectInvalidScript(
      () => parsePhoneRunScript('- expect:\n    visible: "A"\n    notVisible: "B"'),
      /only one of visible, notVisible, or text/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript('- assertVisible:\n    notVisible: "B"'),
      /assertVisible cannot use notVisible/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript('- assertNotVisible:\n    visible: "A"'),
      /assertNotVisible cannot use visible/i,
    );
  });

  it("rejects invalid wait commands and timeouts before any phone call", () => {
    expectInvalidScript(
      () => parsePhoneRunScript('- wait:\n    visible: "A"\n    notVisible: "B"'),
      /visible or notVisible, not both/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript("- wait:\n    timeout: 60001"),
      new RegExp(`between 0 and ${PHONE_RUN_MAX_WAIT_TIMEOUT_MS}`),
    );
    expectInvalidScript(() => parsePhoneRunScript("- wait:\n    timeout: 10\n    timeoutMs: 20"), /not both/i);
    expectInvalidScript(() => parsePhoneRunScript('- wait:\n    bogus: "x"'), /unknown field "bogus"/i);
  });

  it("defaults tap, wait, and expect text matches to exact and accepts explicit contains fields", () => {
    const plan = parsePhoneRunScript(
      [
        '- tapOn: "Save"',
        "- tapOn:",
        '    text: "Delete"',
        "- tapOn:",
        '    contains: "Delete"',
        "- tapOn:",
        '    text: "Delete"',
        "    contains: true",
        "- wait:",
        '    visible: "Done"',
        "- extendedWaitUntil:",
        '    notVisible: "Loading"',
        "    contains: true",
        "- wait:",
        '    contains: "Ready"',
        '- assertVisible: "Done"',
        "- expect:",
        '    visible: "Done"',
        "    contains: true",
        "- assertNotVisible:",
        '    contains: "Error"',
        "- expect:",
        '    notVisible: "Busy"',
        "    contains: true",
      ].join("\n"),
    );
    expect(plan.steps).toHaveLength(11);
    expect(plan.steps[0]).toMatchObject({
      command: "tap",
      target: { type: "text", text: "Save", match: "exact" },
    });
    expect(plan.steps[1]).toMatchObject({
      command: "tap",
      target: { type: "text", text: "Delete", match: "exact" },
    });
    expect(plan.steps[2]).toMatchObject({
      command: "tap",
      target: { type: "text", text: "Delete", match: "contains" },
    });
    expect(plan.steps[3]).toMatchObject({
      command: "tap",
      target: { type: "text", text: "Delete", match: "contains" },
    });
    expect(plan.steps[4]).toMatchObject({
      command: "wait",
      target: { type: "visible", text: "Done", match: "exact" },
    });
    expect(plan.steps[5]).toMatchObject({
      command: "wait",
      target: { type: "notVisible", text: "Loading", match: "contains" },
    });
    expect(plan.steps[6]).toMatchObject({
      command: "wait",
      target: { type: "visible", text: "Ready", match: "contains" },
    });
    expect(plan.steps[7]).toMatchObject({
      command: "expect",
      visible: true,
      text: "Done",
      match: "exact",
    });
    expect(plan.steps[8]).toMatchObject({
      command: "expect",
      visible: true,
      text: "Done",
      match: "contains",
    });
    expect(plan.steps[9]).toMatchObject({
      command: "expect",
      visible: false,
      text: "Error",
      match: "contains",
    });
    expect(plan.steps[10]).toMatchObject({
      command: "expect",
      visible: false,
      text: "Busy",
      match: "contains",
    });
  });

  it("rejects invalid contains fields before any phone call", () => {
    expectInvalidScript(
      () => parsePhoneRunScript('- tapOn:\n    contains: ""'),
      /contains must not be empty/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript("- tapOn:\n    contains: true"),
      /contains: true requires text/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript("- tapOn:\n    id: e2\n    contains: true"),
      /contains applies only to a text target/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript('- tapOn:\n    text: "Save"\n    contains: "Sav"'),
      /only one target/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript('- wait:\n    visible: "Done"\n    contains: "Done"'),
      /only one of visible, notVisible, or contains/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript("- wait:\n    contains: true"),
      /contains: true requires visible/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript('- expect:\n    visible: "Done"\n    contains: "Done"'),
      /only one of visible, notVisible, or text, or contains/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript("- expect:\n    contains: true"),
      /contains: true requires visible/i,
    );
  });

  it("rejects malformed YAML and syntax errors with line context", () => {
    expectInvalidScript(() => parsePhoneRunScript(""), /contains no steps/i);
    expectInvalidScript(() => parsePhoneRunScript("# only a comment\n\n"), /contains no steps/i);
    expectInvalidScript(() => parsePhoneRunScript("foo: bar"), /expected appId or a step list/i);
    expectInvalidScript(() => parsePhoneRunScript("- tapOn:\n    text: \"Save\n"), /unterminated double-quoted/i);
    expectInvalidScript(() => parsePhoneRunScript("-\tlaunchApp"), /tabs are not supported/i);
    expectInvalidScript(
      () => parsePhoneRunScript('- tapOn: "Save"\n    ref: e2'),
      /inline value with nested fields/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript("- tapOn:\n    text: A\n      ref: e2"),
      /indentation|expected/i,
    );
    expectInvalidScript(() => parsePhoneRunScript("- tapOn: { text: A }"), /flow-style/i);
    expectInvalidScript(() => parsePhoneRunScript("- launchApp: com.example.app\n    package: com.other.app"), /inline value with nested fields/i);
    expectInvalidScript(() => parsePhoneRunScript("not a list item"), /expected appId or a step list/i);
    expectInvalidScript(() => parsePhoneRunScript("- "), /empty step/i);
  });

  it("bounds script bytes, steps, and maxSteps", () => {
    const large = `- assertVisible: "${"x".repeat(PHONE_RUN_MAX_SCRIPT_BYTES)}"`;
    expectInvalidScript(() => parsePhoneRunScript(large), /exceeds 32768 bytes UTF-8/i);

    const lines = Array.from({ length: PHONE_RUN_MAX_STEPS + 1 }, () => '- assertVisible: "Save"');
    const error = expectInvalidScript(() => parsePhoneRunScript(lines.join("\n")), /above maxSteps 50/i);
    expect(error.hint).toMatch(/maxSteps/i);

    expectInvalidScript(
      () => parsePhoneRunScript('- assertVisible: "Save"\n- assertVisible: "Save"\n- assertVisible: "Save"', { maxSteps: 2 }),
      /above maxSteps 2/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript('- assertVisible: "Save"', { maxSteps: 0 }),
      /maxSteps must be an integer between 1 and 50/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript('- assertVisible: "Save"', { maxSteps: PHONE_RUN_MAX_STEPS + 1 }),
      /maxSteps must be an integer between 1 and 50/i,
    );
    expectInvalidScript(
      () => parsePhoneRunScript(42 as unknown as string),
      /script must be a string/i,
    );
    expectInvalidScript(() => parsePhoneRunScript("- launchApp"), /requires a package or appId/i);
  });
});

describe("phone_run execution over the loopback mock bridge", () => {
  it("executes open, tap, type, wait, and expect in order and redacts typed text", async () => {
    let mockRef: MockBridge | null = null;
    const fixture = await makeFixture(
      makeV12Options(
        {},
        async (action) => {
          if (action.action === "tap" && action.ref === "n2") {
            await (mockRef as MockBridge).pushDiff(
              [
                {
                  ref: "n2",
                  role: "button",
                  label: "Done 1",
                  text: "Done 1",
                  flags: ["clickable", "enabled"],
                  bounds: [48, 1900, 672, 2010],
                  parent: "n1",
                },
              ],
              [],
            );
          }
          return { ok: true };
        },
      ),
    );
    mockRef = fixture.mock;
    const server = await connectWeak(fixture);
    const secret = "secret-token-value";
    const script = [
      "- open:",
      "    package: com.example.launcher",
      '- tapOn: "Save"',
      `- inputText: "${secret}"`,
      "- extendedWaitUntil:",
      '    visible: "Done 1"',
      "    timeout: 2000",
      '- assertVisible: "Done 1"',
      '- assertNotVisible: "Error"',
    ].join("\n");
    const response = await callTool(server, "phone_run", { script });
    expect(response.isError, JSON.stringify(response.structuredContent)).toBe(false);
    const result = resultOf(response);
    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(false);
    expect(result.stepsRun).toBe(6);
    expect(result.failedStep).toBeUndefined();
    expect(result.error).toBeUndefined();
    expect(result.steps.map((step) => step.command)).toEqual([
      "open",
      "tap",
      "type",
      "wait",
      "expect",
      "expect",
    ]);
    expect(result.steps.every((step) => step.ok)).toBe(true);
    expect(result.steps[0].detail).toContain("launchApp com.example.launcher");
    expect(result.steps[1].detail).toContain("Save");
    expect(result.steps[1].detail).toContain("e2");
    expect(result.steps[2].detail).toMatch(/text redacted/i);
    expect(result.steps[4].detail).toMatch(/visible/i);
    expect(result.revision).toBeGreaterThan(0);
    expect(result.seq).toBeGreaterThan(0);
    expect(result.state).toMatchObject({
      app: { package: "com.clopsie.mock" },
    });
    expect(result.state?.visibleText).toEqual(expect.arrayContaining(["Done 1"]));
    expect(result.state?.interactiveCount).toBeGreaterThanOrEqual(2);

    const received = fixture.mock.receivedActions;
    expect(received.map((action) => action.action)).toEqual(["launchApp", "tap", "type"]);
    expect(received[0]).toMatchObject({ package: "com.example.launcher" });
    expect(received[1]).toMatchObject({ ref: "n2" });
    expect(received[2]).toMatchObject({ text: secret });

    const output = `${textOf(response)}\n${JSON.stringify(response.structuredContent)}`;
    expect(output).not.toContain(secret);

    const entries = await waitForAudit(
      fixture.bridge,
      (list) =>
        list.some(
          (entry) =>
            entry.phase === "sent" &&
            entry.action === "type" &&
            entry.target.textBytes === Buffer.byteLength(secret, "utf8"),
        ),
    );
    expect(JSON.stringify(entries)).not.toContain(secret);
  });

  it("taps by ref, id, numeric coordinates, and percentages", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);
    const script = [
      "- tapOn:",
      "    ref: e2",
      "- tapOn:",
      "    id: e2",
      "- tapOn:",
      "    x: 100",
      "    y: 200",
      "- tapOn:",
      '    point: "50%,50%"',
    ].join("\n");
    const response = await callTool(server, "phone_run", { script });
    expect(response.isError, JSON.stringify(response.structuredContent)).toBe(false);
    const result = resultOf(response);
    expect(result.ok).toBe(true);
    expect(result.stepsRun).toBe(4);
    expect(result.steps[0].detail).toContain("tap ref e2");
    expect(result.steps[1].detail).toContain("tap id e2");
    expect(result.steps[2].detail).toContain("100,200");
    expect(result.steps[3].detail).toContain("540,1200");
    const taps = fixture.mock.receivedActions.filter((action) => action.action === "tap");
    expect(taps).toHaveLength(4);
    expect(taps[0]).toMatchObject({ ref: "n2" });
    expect(taps[1]).toMatchObject({ ref: "n2" });
    expect(taps[2]).toMatchObject({ x: 100, y: 200 });
    expect(taps[3]).toMatchObject({ x: 540, y: 1200 });
  });

  it("redacts openUrl path, query, and fragment in output while sending the full URL", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);
    const secretUrl = "https://example.com:8443/secret/path?token=abc123#private";
    const response = await callTool(server, "phone_run", { script: `- openLink: "${secretUrl}"` });
    expect(response.isError, JSON.stringify(response.structuredContent)).toBe(false);
    const result = resultOf(response);
    expect(result.ok).toBe(true);
    expect(fixture.mock.receivedActions.at(-1)).toMatchObject({ action: "openUrl", url: secretUrl });
    const output = `${textOf(response)}\n${JSON.stringify(response.structuredContent)}`;
    for (const secret of ["secret", "token=abc123", "private"]) {
      expect(output).not.toContain(secret);
    }
    expect(result.steps[0].detail).toContain("https://example.com:8443");
    expect(result.steps[0].detail).toContain("path/query redacted");
  });

  it("gates launchApp and openUrl on the phone capability and does not send unsupported actions", async () => {
    const fixture = await makeFixture({
      bridge: { eye: { settleQuietMs: 20, settleTimeoutMs: 150 } },
    });
    const server = await connectWeak(fixture);

    const launch = await callTool(server, "phone_run", { script: "- launchApp: com.example.launcher" });
    expect(launch.isError).toBe(true);
    const launchResult = resultOf(launch);
    expect(launchResult.ok).toBe(false);
    expect(launchResult.failedStep).toBe(1);
    expect(launchResult.error).toMatchObject({ code: "unsupported", reason: "launch-app", stepIndex: 1 });
    expect(launchResult.error?.hint).toMatch(/launch-app/);
    expect(fixture.mock.receivedActions).toHaveLength(0);

    const link = await callTool(server, "phone_run", { script: "- openLink: https://example.com" });
    expect(link.isError).toBe(true);
    const linkResult = resultOf(link);
    expect(linkResult.ok).toBe(false);
    expect(linkResult.failedStep).toBe(1);
    expect(linkResult.error).toMatchObject({ code: "unsupported", reason: "open-url", stepIndex: 1 });
    expect(linkResult.error?.hint).toMatch(/open-url/);
    expect(fixture.mock.receivedActions).toHaveLength(0);
  });

  it("stops at the first failed step and returns partial steps with an actionable hint", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);
    const response = await callTool(server, "phone_run", {
      script: ['- tapOn: "Does Not Exist"', '- assertVisible: "Save"'].join("\n"),
    });
    expect(response.isError).toBe(true);
    const result = resultOf(response);
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe(1);
    expect(result.stepsRun).toBe(1);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]).toMatchObject({ index: 1, command: "tap", ok: false });
    expect(result.error).toMatchObject({ code: "action_failed", reason: "target_not_found", stepIndex: 1 });
    expect(result.error?.hint).toMatch(/phone_observe/);
    expect(result.error?.hint).not.toMatch(/eye_state/);
    expect(fixture.mock.receivedActions).toHaveLength(0);
  });

  it("continues after failures when stopOnFailure is false and keeps ok false", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);
    const response = await callTool(server, "phone_run", {
      script: ['- assertVisible: "Missing text"', '- assertVisible: "Save"'].join("\n"),
      stopOnFailure: false,
    });
    expect(response.isError).toBe(true);
    const result = resultOf(response);
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe(1);
    expect(result.stepsRun).toBe(2);
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0]).toMatchObject({ index: 1, command: "expect", ok: false });
    expect(result.steps[1]).toMatchObject({ index: 2, command: "expect", ok: true });
    expect(result.error).toMatchObject({ code: "action_failed", reason: "expect_failed", stepIndex: 1 });
  });

  it("fails expect visible and expect not-visible assertions with actionable errors", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);

    const visible = await callTool(server, "phone_run", { script: '- assertVisible: "Not here"' });
    expect(visible.isError).toBe(true);
    const visibleResult = resultOf(visible);
    expect(visibleResult.ok).toBe(false);
    expect(visibleResult.failedStep).toBe(1);
    expect(visibleResult.error).toMatchObject({ code: "action_failed", reason: "expect_failed", stepIndex: 1 });
    expect(visibleResult.error?.hint).toMatch(/not visible/i);
    expect(visibleResult.error?.hint).toMatch(/phone_observe/);
    expect(visibleResult.error?.hint).not.toMatch(/eye_state/);

    const notVisible = await callTool(server, "phone_run", { script: '- assertNotVisible: "Save"' });
    expect(notVisible.isError).toBe(true);
    const notVisibleResult = resultOf(notVisible);
    expect(notVisibleResult.ok).toBe(false);
    expect(notVisibleResult.failedStep).toBe(1);
    expect(notVisibleResult.error).toMatchObject({ code: "action_failed", reason: "expect_failed" });
    expect(notVisibleResult.error?.hint).toMatch(/still visible/i);
  });

  it("waits for a state revision change and succeeds on a later expected text", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);
    let watchCalls = 0;
    const originalWatch = fixture.bridge.eyeWatch.bind(fixture.bridge);
    fixture.bridge.eyeWatch = async (device, options) => {
      watchCalls += 1;
      return originalWatch(device, options);
    };

    const changePending = callTool(server, "phone_run", {
      script: ["- wait:", "    timeoutMs: 3000"].join("\n"),
    });
    await waitFor(() => watchCalls >= 1, 2000, "eyeWatch registration");
    await fixture.mock.pushEvent({ event: "content", detail: { ref: "n2" } });
    const changed = await changePending;
    expect(changed.isError, JSON.stringify(changed.structuredContent)).toBe(false);
    const changedResult = resultOf(changed);
    expect(changedResult.ok).toBe(true);
    expect(changedResult.stepsRun).toBe(1);
    expect(changedResult.steps[0].detail).toMatch(/change/i);

    watchCalls = 0;
    const visiblePending = callTool(server, "phone_run", {
      script: ["- extendedWaitUntil:", '    visible: "Finished"', "    timeout: 3000"].join("\n"),
    });
    await waitFor(() => watchCalls >= 1, 2000, "eyeWatch registration for visible");
    await fixture.mock.pushDiff(
      [
        {
          ref: "n2",
          role: "button",
          label: "Finished",
          text: "Finished",
          flags: ["clickable", "enabled"],
          bounds: [48, 1900, 672, 2010],
          parent: "n1",
        },
      ],
      [],
    );
    const visible = await visiblePending;
    expect(visible.isError, JSON.stringify(visible.structuredContent)).toBe(false);
    const visibleResult = resultOf(visible);
    expect(visibleResult.ok).toBe(true);
    expect(visibleResult.stepsRun).toBe(1);
    expect(visibleResult.steps[0].detail).toMatch(/visible/i);
    expect(visibleResult.state?.visibleText).toEqual(expect.arrayContaining(["Finished"]));
  });

  it("keeps waiting on a busy screen past 200 advancing revisions until the target appears", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);
    const base = fixture.bridge.eyeState();
    let watchCalls = 0;
    fixture.bridge.eyeWatch = async (_device, options) => {
      watchCalls += 1;
      const revision = base.state.revision + watchCalls;
      const visibleText =
        watchCalls >= 250 ? [...base.state.visibleText, "Finished"] : [...base.state.visibleText];
      const state = { ...base.state, revision, visibleText };
      return {
        device: base.device,
        changed: true,
        timedOut: false,
        sinceSeq: null,
        sinceRevision: options?.sinceRevision ?? null,
        seq: state.seq,
        revision,
        timestamp: state.timestamp,
        state,
        diff: null,
      };
    };

    const response = await callTool(server, "phone_run", {
      script: ["- extendedWaitUntil:", '    visible: "Finished"', "    timeout: 2000"].join("\n"),
    });
    expect(response.isError, JSON.stringify(response.structuredContent)).toBe(false);
    const result = resultOf(response);
    expect(result.ok).toBe(true);
    expect(result.stepsRun).toBe(1);
    expect(watchCalls).toBe(250);
    expect(result.steps[0].detail).toContain("observed at rev");
    expect(result.state?.visibleText).toEqual(expect.arrayContaining(["Finished"]));
  });

  it("bounds a busy screen that never reaches the target by the timeout deadline", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);
    const base = fixture.bridge.eyeState();
    const realNow = Date.now;
    let fakeNow = realNow();
    let watchCalls = 0;
    Date.now = () => fakeNow;
    try {
      fixture.bridge.eyeWatch = async (_device, options) => {
        watchCalls += 1;
        fakeNow += 1;
        const revision = base.state.revision + watchCalls;
        const state = { ...base.state, revision };
        return {
          device: base.device,
          changed: true,
          timedOut: false,
          sinceSeq: null,
          sinceRevision: options?.sinceRevision ?? null,
          seq: state.seq,
          revision,
          timestamp: state.timestamp,
          state,
          diff: null,
        };
      };

      const response = await callTool(server, "phone_run", {
        script: ["- extendedWaitUntil:", '    visible: "Never"', "    timeout: 1000"].join("\n"),
      });
      expect(response.isError).toBe(true);
      const result = resultOf(response);
      expect(result.ok).toBe(false);
      expect(result.failedStep).toBe(1);
      expect(result.error).toMatchObject({ code: "timeout", reason: "wait_timeout", stepIndex: 1 });
      expect(result.error?.hint).toMatch(/phone_observe/);
      expect(result.error?.hint).not.toMatch(/eye_state/);
      expect(result.steps[0].detail).toMatch(/timed out|timeout/i);
      expect(watchCalls).toBe(1000);
    } finally {
      Date.now = realNow;
    }
  });

  it("ends the wait when a watch result does not advance the revision", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);
    const base = fixture.bridge.eyeState();
    let watchCalls = 0;
    fixture.bridge.eyeWatch = async (_device, options) => {
      watchCalls += 1;
      return {
        device: base.device,
        changed: true,
        timedOut: false,
        sinceSeq: null,
        sinceRevision: options?.sinceRevision ?? null,
        seq: base.state.seq,
        revision: base.state.revision,
        timestamp: base.state.timestamp,
        state: base.state,
        diff: null,
      };
    };

    const startedAt = Date.now();
    const response = await callTool(server, "phone_run", {
      script: ["- extendedWaitUntil:", '    visible: "Never"', "    timeout: 5000"].join("\n"),
    });
    const elapsedMs = Date.now() - startedAt;
    expect(response.isError).toBe(true);
    const result = resultOf(response);
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe(1);
    expect(result.error).toMatchObject({ code: "timeout", reason: "wait_timeout", stepIndex: 1 });
    expect(result.error?.hint).toMatch(/phone_observe/);
    expect(result.error?.hint).not.toMatch(/eye_state/);
    expect(result.steps[0].detail).toMatch(/timed out|timeout/i);
    expect(watchCalls).toBeLessThanOrEqual(2);
    expect(elapsedMs).toBeLessThan(2000);
  });

  it("returns an actionable timeout when wait or extendedWaitUntil times out", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);

    const timeout = await callTool(server, "phone_run", {
      script: ["- extendedWaitUntil:", '    visible: "Never"', "    timeout: 60"].join("\n"),
    });
    expect(timeout.isError).toBe(true);
    const timeoutResult = resultOf(timeout);
    expect(timeoutResult.ok).toBe(false);
    expect(timeoutResult.failedStep).toBe(1);
    expect(timeoutResult.stepsRun).toBe(1);
    expect(timeoutResult.error).toMatchObject({ code: "timeout", reason: "wait_timeout", stepIndex: 1 });
    expect(timeoutResult.error?.hint).toMatch(/phone_observe/);
    expect(timeoutResult.error?.hint).not.toMatch(/eye_state/);
    expect(timeoutResult.steps[0].detail).toMatch(/timed out|timeout/i);

    const change = await callTool(server, "phone_run", { script: "- wait:\n    timeoutMs: 50" });
    expect(change.isError).toBe(true);
    const changeResult = resultOf(change);
    expect(changeResult.ok).toBe(false);
    expect(changeResult.failedStep).toBe(1);
    expect(changeResult.error).toMatchObject({ code: "timeout", reason: "wait_timeout" });
  });

  it("does not leak hidden full-profile names in weak phone_run output or errors", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);
    const response = await callTool(server, "phone_run", { script: '- assertVisible: "Not here"' });
    expect(response.isError).toBe(true);
    const serialized = `${textOf(response)}\n${JSON.stringify(response.structuredContent)}`;
    for (const hidden of ["eye_state", "eye_act", "eye_watch", "bridge_connect", "screen_snapshot"]) {
      expect(serialized).not.toMatch(new RegExp(`\\b${hidden}\\b`));
    }
  });

  it("plans dryRun scripts without connecting to or touching the phone", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = new McpServer({ bridge: fixture.bridge });
    await initialize(server);
    const script = [
      "- launchApp:",
      "    package: com.example.launcher",
      '- tapOn: "Save"',
      '- inputText: "hello"',
      "- wait:",
      '    visible: "Done"',
      '- assertVisible: "Done"',
    ].join("\n");
    const response = await callTool(server, "phone_run", { script, dryRun: true });
    expect(response.isError).toBe(false);
    const result = resultOf(response);
    expect(result).toMatchObject({ ok: true, dryRun: true, stepsRun: 0 });
    expect(result.steps).toHaveLength(5);
    expect(result.steps.map((step) => step.command)).toEqual(["open", "tap", "type", "wait", "expect"]);
    expect(result.steps.every((step) => step.ok && step.detail.startsWith("dry-run:"))).toBe(true);
    expect(result.revision).toBeUndefined();
    expect(result.state).toBeUndefined();
    expect(fixture.mock.receivedActions).toHaveLength(0);

    const invalid = await callTool(server, "phone_run", { script: "- swipe: up", dryRun: true });
    expect(invalid.isError).toBe(true);
    expect(toolErrorOf(invalid).code).toBe("invalid_argument");
    expect(toolErrorOf(invalid).message).toMatch(/unknown command "swipe"/i);
    expect(toolErrorOf(invalid).hint).toContain("tapOn");
  });

  it("validates tool arguments and step bounds before touching the phone", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = new McpServer({ bridge: fixture.bridge });
    await initialize(server);

    const unknown = await callTool(server, "phone_run", {
      script: '- assertVisible: "Save"',
      bogus: true,
    });
    expect(unknown.isError).toBe(true);
    expect(toolErrorOf(unknown).code).toBe("invalid_argument");
    expect(toolErrorOf(unknown).message).toMatch(/unknown argument "bogus"/);

    const missing = await callTool(server, "phone_run", {});
    expect(missing.isError).toBe(true);
    expect(toolErrorOf(missing).code).toBe("invalid_argument");
    expect(toolErrorOf(missing).message).toMatch(/script is required/i);

    const lowMax = await callTool(server, "phone_run", {
      script: '- assertVisible: "Save"',
      maxSteps: 0,
    });
    expect(lowMax.isError).toBe(true);
    expect(toolErrorOf(lowMax).message).toMatch(/maxSteps must be an integer between 1 and 50/);

    const highMax = await callTool(server, "phone_run", {
      script: '- assertVisible: "Save"',
      maxSteps: PHONE_RUN_MAX_STEPS + 1,
    });
    expect(highMax.isError).toBe(true);
    expect(toolErrorOf(highMax).message).toMatch(/maxSteps must be an integer between 1 and 50/);

    const badDry = await callTool(server, "phone_run", {
      script: '- assertVisible: "Save"',
      dryRun: "yes",
    });
    expect(badDry.isError).toBe(true);
    expect(toolErrorOf(badDry).message).toMatch(/dryRun must be a boolean/);

    const tooMany = await callTool(server, "phone_run", {
      script: ['- assertVisible: "Save"', '- assertVisible: "Save"', '- assertVisible: "Save"'].join("\n"),
      maxSteps: 2,
    });
    expect(tooMany.isError).toBe(true);
    expect(toolErrorOf(tooMany).code).toBe("invalid_argument");
    expect(toolErrorOf(tooMany).message).toMatch(/above maxSteps 2/);
    expect(toolErrorOf(tooMany).hint).toMatch(/maxSteps/i);

    const valid = await callTool(server, "phone_run", {
      script: '- assertVisible: "Save"',
      maxSteps: PHONE_RUN_DEFAULT_MAX_STEPS,
      dryRun: true,
      stopOnFailure: true,
    });
    expect(valid.isError).toBe(false);
  });

  it("reuses the sensitive-package guard before sending launchApp", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);
    const response = await callTool(server, "phone_run", { script: "- launchApp: com.android.settings" });
    expect(response.isError).toBe(true);
    const result = resultOf(response);
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe(1);
    expect(result.error).toMatchObject({ code: "package_denied", stepIndex: 1 });
    expect(fixture.mock.receivedActions).toHaveLength(0);
  });

  it("does not send actions after the kill switch disconnects the session", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);
    await fixture.bridge.engageKillSwitch("operator stop");
    const response = await callTool(server, "phone_run", { script: '- tapOn: "Save"' });
    expect(response.isError).toBe(true);
    const result = resultOf(response);
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe(1);
    expect(["eye_not_started", "not_connected", "kill_switch"]).toContain(result.error?.code);
    expect(fixture.mock.receivedActions).toHaveLength(0);
  });

  it("taps exact interactive text and ignores longer labels that only contain it", async () => {
    const fixture = await makeFixtureWithNodes([
      uiNode("n10", "Delete", "Delete"),
      uiNode("n11", "Delete all", "Delete all"),
    ]);
    const server = await connectWeak(fixture);
    const response = await callTool(server, "phone_run", { script: '- tapOn: "Delete"' });
    expect(response.isError, JSON.stringify(response.structuredContent)).toBe(false);
    const result = resultOf(response);
    expect(result.ok).toBe(true);
    expect(result.steps[0].detail).toContain('tap text "Delete"');
    expect(fixture.mock.receivedActions).toHaveLength(1);
    expect(fixture.mock.receivedActions[0]).toMatchObject({ action: "tap", ref: "n10" });
  });

  it("fails an exact tap when only a substring target exists and taps it only with contains", async () => {
    const fixture = await makeFixtureWithNodes([uiNode("n10", "Delete all", "Delete all")]);
    const server = await connectWeak(fixture);

    const exact = await callTool(server, "phone_run", { script: '- tapOn: "Delete"' });
    expect(exact.isError).toBe(true);
    const exactResult = resultOf(exact);
    expect(exactResult.ok).toBe(false);
    expect(exactResult.failedStep).toBe(1);
    expect(exactResult.error).toMatchObject({ code: "action_failed", reason: "target_not_found", stepIndex: 1 });
    expect(exactResult.error?.message).toMatch(/no interactive node matches text "Delete"/i);
    expect(exactResult.error?.message).not.toContain("Delete all");
    expect(fixture.mock.receivedActions).toHaveLength(0);

    const contains = await callTool(server, "phone_run", {
      script: ["- tapOn:", '    contains: "Delete"'].join("\n"),
    });
    expect(contains.isError, JSON.stringify(contains.structuredContent)).toBe(false);
    const containsResult = resultOf(contains);
    expect(containsResult.ok).toBe(true);
    expect(containsResult.steps[0].detail).toContain("(contains)");
    expect(fixture.mock.receivedActions).toHaveLength(1);
    expect(fixture.mock.receivedActions[0]).toMatchObject({ action: "tap", ref: "n10" });
  });

  it("supports contains: true and contains: false as modifiers on tap text", async () => {
    const fixture = await makeFixtureWithNodes([uiNode("n10", "Delete all", "Delete all")]);
    const server = await connectWeak(fixture);

    const exact = await callTool(server, "phone_run", {
      script: ["- tapOn:", '    text: "Delete"', "    contains: false"].join("\n"),
    });
    expect(exact.isError).toBe(true);
    expect(resultOf(exact).error).toMatchObject({ code: "action_failed", reason: "target_not_found" });
    expect(fixture.mock.receivedActions).toHaveLength(0);

    const contains = await callTool(server, "phone_run", {
      script: ["- tapOn:", '    text: "Delete"', "    contains: true"].join("\n"),
    });
    expect(contains.isError, JSON.stringify(contains.structuredContent)).toBe(false);
    expect(resultOf(contains).ok).toBe(true);
    expect(fixture.mock.receivedActions[0]).toMatchObject({ action: "tap", ref: "n10" });
  });

  it("fails a tap when several interactive nodes match exact text and lists candidates", async () => {
    const fixture = await makeFixtureWithNodes([
      uiNode("n10", "Delete", "Delete"),
      uiNode("n11", "Delete", "Delete"),
    ]);
    const server = await connectWeak(fixture);
    const response = await callTool(server, "phone_run", { script: '- tapOn: "Delete"' });
    expect(response.isError).toBe(true);
    const result = resultOf(response);
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe(1);
    expect(result.error).toMatchObject({ code: "action_failed", reason: "ambiguous_target", stepIndex: 1 });
    expect(result.error?.message).toMatch(/multiple interactive nodes match text "Delete"/i);
    expect((result.error?.message.match(/"Delete" \(e\d+\)/g) ?? []).length).toBe(2);
    expect(result.error?.hint).toMatch(/phone_observe|ref|id/i);
    expect(fixture.mock.receivedActions).toHaveLength(0);
  });

  it("fails a contains tap when several interactive nodes match and lists candidate texts", async () => {
    const fixture = await makeFixtureWithNodes([
      uiNode("n10", "Delete all", "Delete all"),
      uiNode("n11", "Delete one", "Delete one"),
      uiNode("n12", "Cancel", "Cancel"),
    ]);
    const server = await connectWeak(fixture);
    const response = await callTool(server, "phone_run", {
      script: ["- tapOn:", '    contains: "Delete"'].join("\n"),
    });
    expect(response.isError).toBe(true);
    const result = resultOf(response);
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe(1);
    expect(result.error).toMatchObject({ code: "action_failed", reason: "ambiguous_target", stepIndex: 1 });
    expect(result.error?.message).toContain("Delete all");
    expect(result.error?.message).toContain("Delete one");
    expect(result.error?.message).not.toContain("Cancel");
    expect(fixture.mock.receivedActions).toHaveLength(0);
  });

  it("matches assertVisible and assertNotVisible exactly unless contains is set", async () => {
    const fixture = await makeFixtureWithNodes([
      uiNode("n10", "Payment not sent", "Payment not sent", false),
    ]);
    const server = await connectWeak(fixture);

    const substring = await callTool(server, "phone_run", { script: '- assertVisible: "sent"' });
    expect(substring.isError).toBe(true);
    const substringResult = resultOf(substring);
    expect(substringResult.error).toMatchObject({ code: "action_failed", reason: "expect_failed", stepIndex: 1 });
    expect(substringResult.error?.message).toMatch(/not visible/i);
    expect(substringResult.error?.hint).toMatch(/exact|contains/i);

    const exact = await callTool(server, "phone_run", { script: '- assertVisible: "Payment not sent"' });
    expect(exact.isError, JSON.stringify(exact.structuredContent)).toBe(false);

    const contains = await callTool(server, "phone_run", {
      script: ["- assertVisible:", '    contains: "sent"'].join("\n"),
    });
    expect(contains.isError, JSON.stringify(contains.structuredContent)).toBe(false);

    const notVisibleExact = await callTool(server, "phone_run", { script: '- assertNotVisible: "sent"' });
    expect(notVisibleExact.isError, JSON.stringify(notVisibleExact.structuredContent)).toBe(false);

    const notVisibleContains = await callTool(server, "phone_run", {
      script: ["- assertNotVisible:", '    contains: "sent"'].join("\n"),
    });
    expect(notVisibleContains.isError).toBe(true);
    const notVisibleContainsResult = resultOf(notVisibleContains);
    expect(notVisibleContainsResult.error).toMatchObject({ code: "action_failed", reason: "expect_failed" });
    expect(notVisibleContainsResult.error?.hint).toMatch(/still visible/i);

    const expectNotVisibleContains = await callTool(server, "phone_run", {
      script: ["- expect:", '    notVisible: "sent"', "    contains: true"].join("\n"),
    });
    expect(expectNotVisibleContains.isError).toBe(true);
    expect(resultOf(expectNotVisibleContains).error).toMatchObject({
      code: "action_failed",
      reason: "expect_failed",
    });
  });

  it("waits for exact visible text by default and matches substrings only with contains", async () => {
    const fixture = await makeFixtureWithNodes([
      uiNode("n10", "Payment sent", "Payment sent", false),
    ]);
    const server = await connectWeak(fixture);

    const timeout = await callTool(server, "phone_run", {
      script: ["- extendedWaitUntil:", '    visible: "sent"', "    timeout: 60"].join("\n"),
    });
    expect(timeout.isError).toBe(true);
    expect(resultOf(timeout).error).toMatchObject({
      code: "timeout",
      reason: "wait_timeout",
      stepIndex: 1,
    });

    const exact = await callTool(server, "phone_run", {
      script: ["- extendedWaitUntil:", '    visible: "Payment sent"', "    timeout: 500"].join("\n"),
    });
    expect(exact.isError, JSON.stringify(exact.structuredContent)).toBe(false);

    const contains = await callTool(server, "phone_run", {
      script: ["- extendedWaitUntil:", '    contains: "sent"', "    timeout: 500"].join("\n"),
    });
    expect(contains.isError, JSON.stringify(contains.structuredContent)).toBe(false);

    const notVisibleExact = await callTool(server, "phone_run", {
      script: ["- extendedWaitUntil:", '    notVisible: "sent"', "    timeout: 500"].join("\n"),
    });
    expect(notVisibleExact.isError, JSON.stringify(notVisibleExact.structuredContent)).toBe(false);

    const notVisibleContains = await callTool(server, "phone_run", {
      script: ["- extendedWaitUntil:", '    notVisible: "sent"', "    contains: true", "    timeout: 60"].join("\n"),
    });
    expect(notVisibleContains.isError).toBe(true);
    expect(resultOf(notVisibleContains).error).toMatchObject({ code: "timeout", reason: "wait_timeout" });
  });

  it("passes wait visible and expect visible when several texts match and lists candidates on not-visible failure", async () => {
    const fixture = await makeFixtureWithNodes([
      uiNode("n10", "Message sent", "Message sent", false),
      uiNode("n11", "Payment sent", "Payment sent", false),
    ]);
    const server = await connectWeak(fixture);

    const waitMulti = await callTool(server, "phone_run", {
      script: ["- extendedWaitUntil:", '    contains: "sent"', "    timeout: 500"].join("\n"),
    });
    expect(waitMulti.isError, JSON.stringify(waitMulti.structuredContent)).toBe(false);
    const waitResult = resultOf(waitMulti);
    expect(waitResult.ok).toBe(true);
    expect(waitResult.stepsRun).toBe(1);
    expect(waitResult.steps[0].detail).toMatch(/visible.*\(contains\)/i);

    const expectMulti = await callTool(server, "phone_run", {
      script: ["- assertVisible:", '    contains: "sent"'].join("\n"),
    });
    expect(expectMulti.isError, JSON.stringify(expectMulti.structuredContent)).toBe(false);
    const expectResult = resultOf(expectMulti);
    expect(expectResult.ok).toBe(true);
    expect(expectResult.steps[0].detail).toMatch(/expect visible.*\(contains\)/i);

    const notVisibleContains = await callTool(server, "phone_run", {
      script: ["- assertNotVisible:", '    contains: "sent"'].join("\n"),
    });
    expect(notVisibleContains.isError).toBe(true);
    const notVisibleResult = resultOf(notVisibleContains);
    expect(notVisibleResult.error).toMatchObject({ code: "action_failed", reason: "expect_failed" });
    expect(notVisibleResult.error?.reason).not.toBe("ambiguous_target");
    expect(notVisibleResult.error?.message).toContain("Message sent");
    expect(notVisibleResult.error?.message).toContain("Payment sent");
  });

  it("passes exact wait and expect visible when duplicate matching texts are visible", async () => {
    const fixture = await makeFixtureWithNodes([
      uiNode("n10", "Done", "Done"),
      uiNode("n11", "Done", "Done"),
    ]);
    const server = await connectWeak(fixture);

    const waitExact = await callTool(server, "phone_run", { script: '- wait: "Done"' });
    expect(waitExact.isError, JSON.stringify(waitExact.structuredContent)).toBe(false);
    expect(resultOf(waitExact).ok).toBe(true);

    const assertExact = await callTool(server, "phone_run", { script: '- assertVisible: "Done"' });
    expect(assertExact.isError, JSON.stringify(assertExact.structuredContent)).toBe(false);
    expect(resultOf(assertExact).ok).toBe(true);

    const tapExact = await callTool(server, "phone_run", { script: '- tapOn: "Done"' });
    expect(tapExact.isError).toBe(true);
    expect(resultOf(tapExact).error).toMatchObject({
      code: "action_failed",
      reason: "ambiguous_target",
      stepIndex: 1,
    });
    expect(fixture.mock.receivedActions).toHaveLength(0);
  });

  it("times out wait notVisible instead of failing ambiguous when several texts match", async () => {
    const fixture = await makeFixtureWithNodes([
      uiNode("n10", "Message sent", "Message sent", false),
      uiNode("n11", "Payment sent", "Payment sent", false),
    ]);
    const server = await connectWeak(fixture);

    const notVisibleContains = await callTool(server, "phone_run", {
      script: ["- extendedWaitUntil:", '    notVisible: "sent"', "    contains: true", "    timeout: 60"].join("\n"),
    });
    expect(notVisibleContains.isError).toBe(true);
    const result = resultOf(notVisibleContains);
    expect(result.error).toMatchObject({ code: "timeout", reason: "wait_timeout", stepIndex: 1 });
    expect(result.error?.reason).not.toBe("ambiguous_target");
  });

  it("retries a refused stale_ref tap once after re-reading state and resolving the target again", async () => {
    let mockRef: MockBridge | null = null;
    let tapAttempts = 0;
    const fixture = await makeFixture(
      makeV12Options(
        {
          mock: {
            capabilities: [...V12_CAPS, "action-error-code"],
            initialSnapshot: { nodes: mockNodes(uiNode("n10", "Save", "Save")) },
          },
        },
        async (action) => {
          if (action.action !== "tap") return { ok: true };
          tapAttempts += 1;
          if (tapAttempts === 1) {
            await (mockRef as MockBridge).pushDiff(
              [
                {
                  ref: "n12",
                  role: "button",
                  label: "Save",
                  text: "Save",
                  flags: ["clickable", "enabled"],
                  bounds: [48, 100, 672, 200],
                  parent: "n1",
                },
              ],
              ["n10"],
            );
            return { ok: false, error: "ref n10 is stale", code: "stale_ref" };
          }
          return { ok: true };
        },
      ),
    );
    mockRef = fixture.mock;
    const server = await connectWeak(fixture);
    let stateReads = 0;
    const originalEyeState = fixture.bridge.eyeState.bind(fixture.bridge);
    fixture.bridge.eyeState = (deviceRef) => {
      stateReads += 1;
      return originalEyeState(deviceRef);
    };

    const response = await callTool(server, "phone_run", { script: '- tapOn: "Save"' });
    expect(response.isError, JSON.stringify(response.structuredContent)).toBe(false);
    const result = resultOf(response);
    expect(result.ok).toBe(true);
    expect(result.stepsRun).toBe(1);
    expect(result.steps[0].detail).toContain("Save");
    expect(result.steps[0].detail).toMatch(/retried after stale_ref/i);
    expect(stateReads).toBe(2);
    expect(tapAttempts).toBe(2);
    const taps = fixture.mock.receivedActions.filter((action) => action.action === "tap");
    expect(taps).toHaveLength(2);
    expect(taps[0]).toMatchObject({ action: "tap", ref: "n10" });
    expect(taps[1]).toMatchObject({ action: "tap", ref: "n12" });
    expect(result.state?.visibleText).toContain("Save");
  });

  it("retries refused stale_ref taps for ref and id targets using the re-read wire ref", async () => {
    const makeScriptFixture = async (script: string) => {
      let mockRef: MockBridge | null = null;
      let tapAttempts = 0;
      const fixture = await makeFixture(
        makeV12Options(
          {
            mock: {
              capabilities: [...V12_CAPS, "action-error-code"],
              initialSnapshot: { nodes: mockNodes(uiNode("n10", "Delete", "Delete")) },
            },
          },
          async (action) => {
            if (action.action !== "tap") return { ok: true };
            tapAttempts += 1;
            if (tapAttempts === 1) {
              await (mockRef as MockBridge).pushDiff(
                [
                  {
                    ref: "n12",
                    role: "button",
                    label: "Delete",
                    text: "Delete",
                    flags: ["clickable", "enabled"],
                    bounds: [48, 100, 672, 200],
                    parent: "n1",
                  },
                ],
                ["n10"],
              );
              return { ok: false, error: "ref n10 is stale", code: "stale_ref" };
            }
            return { ok: true };
          },
        ),
      );
      mockRef = fixture.mock;
      const server = await connectWeak(fixture);
      const response = await callTool(server, "phone_run", { script });
      expect(response.isError, JSON.stringify(response.structuredContent)).toBe(false);
      const taps = fixture.mock.receivedActions.filter((action) => action.action === "tap");
      expect(taps).toHaveLength(2);
      expect(taps[0]).toMatchObject({ action: "tap", ref: "n10" });
      expect(taps[1]).toMatchObject({ action: "tap", ref: "n12" });
      expect(resultOf(response).ok).toBe(true);
    };

    await makeScriptFixture(["- tapOn:", "    ref: e2"].join("\n"));
    await makeScriptFixture(["- tapOn:", "    id: e2"].join("\n"));
  });

  it("stops after one stale_ref retry and reports the failure", async () => {
    let tapAttempts = 0;
    const fixture = await makeFixture(
      makeV12Options(
        {
          mock: {
            capabilities: [...V12_CAPS, "action-error-code"],
            initialSnapshot: { nodes: mockNodes(uiNode("n10", "Save", "Save")) },
          },
        },
        async (action) => {
          if (action.action !== "tap") return { ok: true };
          tapAttempts += 1;
          return { ok: false, error: "ref n10 is stale", code: "stale_ref" };
        },
      ),
    );
    const server = await connectWeak(fixture);

    const response = await callTool(server, "phone_run", { script: '- tapOn: "Save"' });
    expect(response.isError).toBe(true);
    const result = resultOf(response);
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe(1);
    expect(result.error).toMatchObject({ code: "action_failed", reason: "stale_ref", stepIndex: 1 });
    expect(tapAttempts).toBe(2);
    expect(fixture.mock.receivedActions.filter((action) => action.action === "tap")).toHaveLength(2);
    expect(result.steps[0].detail).toMatch(/retried after stale_ref/i);
    expect(result.steps[0].detail).toMatch(/failed/i);
  });

  it("retries a locally refused stale_ref ref tap once without sending an action", async () => {
    const fixture = await makeFixture(makeV12Options());
    const server = await connectWeak(fixture);
    let stateReads = 0;
    let actCalls = 0;
    const originalEyeState = fixture.bridge.eyeState.bind(fixture.bridge);
    const originalEyeAct = fixture.bridge.eyeAct.bind(fixture.bridge);
    fixture.bridge.eyeState = (deviceRef) => {
      stateReads += 1;
      return originalEyeState(deviceRef);
    };
    fixture.bridge.eyeAct = (deviceRef, input) => {
      actCalls += 1;
      return originalEyeAct(deviceRef, input);
    };

    const response = await callTool(server, "phone_run", {
      script: ["- tapOn:", "    ref: e999"].join("\n"),
    });
    expect(response.isError).toBe(true);
    const result = resultOf(response);
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe(1);
    expect(result.error).toMatchObject({ code: "stale_ref", stepIndex: 1 });
    expect(actCalls).toBe(2);
    expect(stateReads).toBe(2);
    expect(fixture.mock.receivedActions).toHaveLength(0);
  });

  it("does not retry a tap that timed out with an unknown result", async () => {
    let tapAttempts = 0;
    const fixture = await makeFixture(
      makeV12Options(
        {
          bridge: { actionTimeoutMs: 120 },
          mock: { initialSnapshot: { nodes: mockNodes(uiNode("n10", "Save", "Save")) } },
        },
        async (action) => {
          if (action.action !== "tap") return { ok: true };
          tapAttempts += 1;
          await delay(300);
          return { ok: true };
        },
      ),
    );
    const server = await connectWeak(fixture);
    let stateReads = 0;
    const originalEyeState = fixture.bridge.eyeState.bind(fixture.bridge);
    fixture.bridge.eyeState = (deviceRef) => {
      stateReads += 1;
      return originalEyeState(deviceRef);
    };

    const response = await callTool(server, "phone_run", { script: '- tapOn: "Save"' });
    expect(response.isError).toBe(true);
    const result = resultOf(response);
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe(1);
    expect(result.error).toMatchObject({ code: "timeout", reason: "action_timeout", stepIndex: 1 });
    expect(tapAttempts).toBe(1);
    expect(stateReads).toBe(1);
    expect(fixture.mock.receivedActions).toHaveLength(1);
  });

  it("does not retry other refused stale action codes or generic failures", async () => {
    let tapAttempts = 0;
    const fixture = await makeFixture(
      makeV12Options(
        {
          mock: {
            capabilities: [...V12_CAPS, "action-error-code"],
            initialSnapshot: { nodes: mockNodes(uiNode("n10", "Save", "Save")) },
          },
        },
        async (action) => {
          if (action.action !== "tap") return { ok: true };
          tapAttempts += 1;
          return { ok: false, error: "screen is locked", code: "locked" };
        },
      ),
    );
    const server = await connectWeak(fixture);

    const response = await callTool(server, "phone_run", { script: '- tapOn: "Save"' });
    expect(response.isError).toBe(true);
    const result = resultOf(response);
    expect(result.ok).toBe(false);
    expect(result.failedStep).toBe(1);
    expect(result.error).toMatchObject({ code: "action_failed", reason: "locked", stepIndex: 1 });
    expect(tapAttempts).toBe(1);
    expect(fixture.mock.receivedActions).toHaveLength(1);
    expect(result.steps[0].detail).not.toMatch(/retried/i);
  });
});

describe("phone_run benchmark flows", () => {
  it("all committed benchmark flows parse with the exact/contains matcher", async () => {
    const flowDir = fileURLToPath(new URL("../../../docs/benchmarks/phone-run-flows/", import.meta.url));
    const entries = await readdir(flowDir, { recursive: true });
    const flows = entries.filter((entry) => entry.endsWith(".yaml"));
    expect(flows.length).toBeGreaterThanOrEqual(14);
    for (const flow of flows) {
      const script = await readFile(join(flowDir, flow), "utf8");
      const plan = parsePhoneRunScript(script);
      expect(plan.steps.length).toBeGreaterThan(0);
    }
  });
});
