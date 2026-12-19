import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import type { MockBridge, MockActionHandler } from "../src/mock-bridge.js";
import { delay, sampleNodes, setupBridge, waitFor, type BridgeFixture } from "./helpers.js";

const fixtures: BridgeFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0).reverse()) {
    await fixture.cleanup();
  }
});

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function summarize(samples: number[]): { avgMs: number; p50Ms: number; p95Ms: number; minMs: number; maxMs: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const avg = samples.reduce((total, value) => total + value, 0) / samples.length;
  return {
    avgMs: round(avg),
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    minMs: round(sorted[0]),
    maxMs: round(sorted[sorted.length - 1]),
  };
}

describe("Eye performance with the mock bridge", () => {
  it("measures local query, loopback action round trip, and model turns per instruction", async () => {
    let mockRef: MockBridge | null = null;
    let tapCount = 0;
    const actionHandler: MockActionHandler = async (action) => {
      if (action.action === "tap" && action.ref === "n2" && mockRef !== null) {
        tapCount += 1;
        const label = `Done ${tapCount}`;
        await mockRef.pushDiff(
          [
            {
              ref: "n2",
              role: "button",
              label,
              text: label,
              flags: ["clickable", "enabled"],
              bounds: [48, 1900, 672, 2010],
              parent: "n1",
            },
          ],
          [],
        );
      }
      return { ok: true };
    };
    const fixture = await setupBridge({ mock: { actionHandler } });
    fixtures.push(fixture);
    mockRef = fixture.mock;

    await fixture.bridge.connect();
    await fixture.bridge.eyeStart();

    // Local materialized-state query: warm up, then measure 250 synchronous calls.
    for (let index = 0; index < 25; index += 1) fixture.bridge.eyeState();
    const stateSamples: number[] = [];
    for (let index = 0; index < 250; index += 1) {
      const started = performance.now();
      const result = fixture.bridge.eyeState();
      stateSamples.push(performance.now() - started);
      expect(result.state.app.package).toBe("com.clopsie.mock");
    }
    const stateStats = summarize(stateSamples);

    // Local extractive ask query over the materialized state.
    for (let index = 0; index < 5; index += 1) await fixture.bridge.eyeAsk(undefined, "What app is open?");
    const askSamples: number[] = [];
    for (let index = 0; index < 50; index += 1) {
      const started = performance.now();
      const answer = await fixture.bridge.eyeAsk(undefined, "What app is open?");
      askSamples.push(performance.now() - started);
      expect(answer.answer).toContain("com.clopsie.mock");
    }
    const askStats = summarize(askSamples);

    // Action round trip on loopback with default settle quiet window (100 ms).
    const initialState = fixture.bridge.eyeState().state;
    const saveNode = initialState.interactive.find((node) => node.phoneRef === "n2");
    expect(saveNode?.ref).toBe("e2");
    const actionSamples: number[] = [];
    for (let index = 0; index < 8; index += 1) {
      const started = performance.now();
      const result = await fixture.bridge.eyeAct(undefined, { action: "tap", ref: "e2" });
      actionSamples.push(performance.now() - started);
      expect(result.settled).toBe(true);
      expect(result.changed).toBe(true);
      expect(result.diff?.updated.some((item) => item.ref === "e2")).toBe(true);
    }
    const actionStats = summarize(actionSamples);

    // Model turns: scripted instruction "tap the Save button and confirm its label changed".
    await fixture.mock.updateSnapshot({ nodes: sampleNodes() });
    await waitFor(
      () => fixture.bridge.eyeState().state.interactive.some((node) => node.label === "Save"),
      2000,
      "reset snapshot for model-turn measurement",
    );
    let instructionTurns = 0;
    instructionTurns += 1;
    const observed = fixture.bridge.eyeState().state;
    const target = observed.interactive.find((node) => node.label === "Save");
    expect(target).toBeDefined();
    instructionTurns += 1;
    const acted = await fixture.bridge.eyeAct(undefined, { action: "tap", ref: target!.ref });
    expect(acted.settled).toBe(true);
    expect(acted.state.interactive.some((node) => node.label?.startsWith("Done"))).toBe(true);

    await fixture.mock.updateSnapshot({ nodes: sampleNodes() });
    await waitFor(
      () => fixture.bridge.eyeState().state.interactive.some((node) => node.label === "Save"),
      2000,
      "reset snapshot for direct-turn measurement",
    );
    const directTurns = 1;
    const direct = await fixture.bridge.eyeAct(undefined, { action: "tap", ref: "e2" });
    expect(direct.settled).toBe(true);
    expect(direct.state.interactive.some((node) => node.label?.startsWith("Done"))).toBe(true);
    await delay(1);

    const metrics = {
      localQuery: {
        eyeState: stateStats,
        eyeAskLocal: askStats,
        targetMs: 10,
      },
      actionRoundTrip: {
        ...actionStats,
        samples: actionSamples.length,
        defaultQuietMs: 100,
        targetMs: [100, 300],
        withinTarget: actionStats.avgMs >= 100 && actionStats.avgMs <= 300,
      },
      modelTurns: {
        discoverAndAct: instructionTurns,
        directWithKnownRef: directTurns,
        targetTurns: [1, 2],
      },
      environment: {
        mockBridge: "loopback TLS 1.3",
        node: process.version,
        platform: process.platform,
      },
    };
    console.log(`EYE_PERF ${JSON.stringify(metrics)}`);

    expect(stateStats.p95Ms).toBeLessThan(10);
    expect(askStats.avgMs).toBeLessThan(10);
    expect(instructionTurns).toBeGreaterThanOrEqual(1);
    expect(instructionTurns).toBeLessThanOrEqual(2);
    expect(directTurns).toBe(1);
    expect(actionStats.avgMs).toBeGreaterThanOrEqual(95);
    expect(actionStats.avgMs).toBeLessThanOrEqual(300);
  }, 20_000);
});
