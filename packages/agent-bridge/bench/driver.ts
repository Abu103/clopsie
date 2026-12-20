/**
 * Adapter from the real AgentBridge class (or a loopback mock) to the narrow
 * benchmark driver. No path in this file talks to ADB or the phone directly.
 */

import type {
  AgentBridge,
  BridgeConnectOptions,
  BridgeDisconnectResult,
  BridgeScreenshotResult,
  BridgeStatus,
  EyeActInput,
  EyeActToolResult,
  EyeStartOptions,
  EyeStateToolResult,
  EyeStopResult,
  EyeWatchOptions,
  EyeWatchToolResult,
} from "../src/index.js";
import type { BenchmarkDriver, BenchmarkDriverStatus, BenchmarkScreenshot } from "./types.js";

/**
 * Structural view of AgentBridge. The benchmark tests can inject the same
 * loopback mock surface without importing the real transport.
 */
export interface AgentBridgeLike {
  connect(deviceRef?: string, options?: BridgeConnectOptions): Promise<unknown>;
  eyeStart(deviceRef?: string, options?: EyeStartOptions): Promise<unknown>;
  eyeState(deviceRef?: string): EyeStateToolResult;
  eyeWatch(deviceRef?: string, options?: EyeWatchOptions): Promise<EyeWatchToolResult>;
  eyeAct(deviceRef: string | undefined, input: EyeActInput | Record<string, unknown>): Promise<EyeActToolResult>;
  screenshot(deviceRef?: string): Promise<BridgeScreenshotResult>;
  eyeStop(deviceRef?: string): EyeStopResult;
  disconnect(deviceRef?: string): Promise<BridgeDisconnectResult>;
  close(): Promise<void>;
  status(): BridgeStatus;
}

export interface AgentBridgeDriverOptions {
  device?: string;
  transport?: "auto" | "adb" | "lan";
  serial?: string;
  maxFps?: number;
}

export class AgentBridgeDriver implements BenchmarkDriver {
  readonly name = "agent-bridge";

  constructor(
    private readonly bridge: AgentBridgeLike,
    private readonly options: AgentBridgeDriverOptions = {},
  ) {}

  async connect(): Promise<void> {
    await this.bridge.connect(this.options.device, {
      ...(this.options.transport !== undefined ? { transport: this.options.transport } : {}),
      ...(this.options.serial !== undefined ? { serial: this.options.serial } : {}),
      includeScreenshots: true,
    });
  }

  async eyeStart(): Promise<void> {
    await this.bridge.eyeStart(this.options.device, {
      ...(this.options.maxFps !== undefined ? { maxFps: this.options.maxFps } : {}),
    });
  }

  async eyeState(): Promise<EyeStateToolResult["state"]> {
    return this.bridge.eyeState(this.options.device).state;
  }

  async eyeWatch(options: EyeWatchOptions): Promise<EyeWatchToolResult> {
    return this.bridge.eyeWatch(this.options.device, options);
  }

  async eyeAct(input: EyeActInput): Promise<EyeActToolResult> {
    return this.bridge.eyeAct(this.options.device, input);
  }

  async screenshot(): Promise<BenchmarkScreenshot> {
    const result = await this.bridge.screenshot(this.options.device);
    return {
      width: result.meta.width,
      height: result.meta.height,
      bytes: result.meta.bytes,
      seq: result.meta.seq,
    };
  }

  status(): BenchmarkDriverStatus {
    const status = this.bridge.status();
    return {
      sensitivePackages: [...status.sensitivePackages],
      killSwitchEngaged: status.killSwitch.engaged,
    };
  }

  async stop(): Promise<void> {
    const errors: string[] = [];
    try {
      this.bridge.eyeStop(this.options.device);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code !== "eye_not_started") {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    try {
      await this.bridge.disconnect(this.options.device);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    try {
      await this.bridge.close();
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
    if (errors.length > 0) throw new Error(errors.join("; "));
  }
}

/** Type-only export used by callers that already hold a real AgentBridge. */
export type RealAgentBridge = AgentBridge;