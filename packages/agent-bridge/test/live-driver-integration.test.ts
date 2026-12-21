import { afterEach, describe, expect, it } from "vitest";
import type {
  AdapterInvokeOptions,
  AdapterPlan,
  AdapterResponse,
  ModelContext,
  VisionModelAdapter,
} from "../../agent-vision/src/adapters.js";
import { createSolidImage, encodeJpeg } from "../../agent-vision/src/image.js";
import { LiveDriver } from "../../agent-vision/src/live-driver.js";
import { createLiveDriverPort } from "../src/live-port.js";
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

class ScriptedAdapter implements VisionModelAdapter {
  readonly name = "scripted";
  readonly kind = "local";
  readonly preparedContexts: ModelContext[] = [];
  readonly invocations: Array<{ plan: AdapterPlan; options: AdapterInvokeOptions }> = [];
  private readonly responses: string[];

  constructor(responses: unknown[]) {
    this.responses = responses.map((response) => JSON.stringify(response));
  }

  prepare(context: ModelContext): AdapterPlan {
    this.preparedContexts.push(context);
    return {
      adapter: this.name,
      kind: this.kind,
      uploads: false,
      explicitActionRequired: true,
      summary: "scripted integration adapter",
      stats: { keyframes: context.keyframes.length },
      request: { prompt: context.prompt ?? "" },
    };
  }

  async invoke(plan: AdapterPlan, options: AdapterInvokeOptions): Promise<AdapterResponse> {
    this.invocations.push({ plan, options });
    const text = this.responses.shift() ?? JSON.stringify({ type: "stop", reason: "script_done" });
    return { adapter: this.name, ok: true, text };
  }
}

function solidJpeg(): Buffer {
  return Buffer.from(encodeJpeg(createSolidImage(16, 16, 255, 0, 0), 80));
}

describe("live driver against the real AgentBridge and loopback mock phone", () => {
  it("runs one observe-decide-act loop over the bridge stream and restores the subscription", async () => {
    const fixture = await makeFixture();
    await fixture.bridge.connect();
    const port = createLiveDriverPort(fixture.bridge, { maxEvents: 200 });
    const adapter = new ScriptedAdapter([
      { type: "act", action: "tap", ref: "n2", reason: "tap Save" },
      { type: "stop", reason: "done" },
    ]);
    const driver = new LiveDriver({
      bridge: port,
      adapter,
      consent: {
        approved: true,
        maxDurationMs: 5_000,
        maxActions: 3,
        approvedBy: "integration-test",
        scope: "loopback mock",
      },
      maxFps: 3,
      maxEvents: 200,
      pipeline: {
        gate: { minKeyframeIntervalMs: 0, periodicAnchorMs: 0 },
        packer: { minThumbnails: 1, maxThumbnails: 3 },
      },
    });

    const runPromise = driver.run();
    await waitFor(
      () => {
        const subscription = fixture.bridge.getSessionSubscription();
        return subscription.includeScreenshots && subscription.maxFps === 3;
      },
      3_000,
      "live subscription",
    );
    await fixture.mock.updateSnapshot({ package: "com.demo" });
    await fixture.mock.pushScreenshot({ data: solidJpeg(), width: 16, height: 16 });

    await waitFor(() => fixture.mock.receivedActions.length === 1, 3_000, "bridge action");
    expect(fixture.mock.receivedActions[0]).toMatchObject({
      type: "action",
      action: "tap",
      ref: "n2",
    });

    await fixture.mock.pushScreenshot({ data: solidJpeg(), width: 16, height: 16 });
    const result = await runPromise;
    expect(result).toMatchObject({
      status: "completed",
      reason: "done",
      steps: 2,
      actionsUsed: 1,
    });
    expect(adapter.preparedContexts[0].metadata.source).toBe("live");
    expect(adapter.preparedContexts[0].keyframes.length).toBeGreaterThanOrEqual(1);
    expect(adapter.invocations.every((invocation) => invocation.options.explicit === true)).toBe(true);
    expect(fixture.bridge.getSessionSubscription().includeScreenshots).toBe(false);
  });
});
