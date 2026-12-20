/**
 * PC-side action safety policy for the Agent Bridge: local kill switch,
 * per-device action rate limit, optional sensitive-package denylist, and the
 * append-only action audit log.
 *
 * Every action the PC sends to a phone passes through beginAction first.
 * Refusals are audited with their code and thrown as actionable BridgeErrors;
 * defaults (10 actions/s with a burst of 20, standard package-manager /
 * permission-controller / Settings denylist) do not change normal use.
 */

import type { LinkDevice } from "@clopsie/link-core";
import {
  BridgeActionAuditLog,
  auditDevice,
  auditTargetForAction,
  newAuditActionId,
  sanitizeAuditField,
  type BridgeAuditActionInput,
  type BridgeAuditOptions,
  type BridgeAuditStatus,
} from "./audit-log.js";
import { BridgeError } from "./errors.js";

/** Packages where an agent action is refused by default (uninstall, permission grants). */
export const DEFAULT_SENSITIVE_PACKAGES = [
  "com.android.packageinstaller",
  "com.google.android.packageinstaller",
  "com.android.permissioncontroller",
  "com.google.android.permissioncontroller",
  "com.android.settings",
] as const;

export const DEFAULT_ACTION_RATE_LIMIT = { perSecond: 10, burst: 20 } as const;

/** Navigation keys are always allowed: they are the way out of a blocked screen. */
const ESCAPE_ACTIONS = new Set(["back", "home", "recents"]);

export interface BridgeRateLimitOptions {
  /** Sustained actions per second per device (default 10). */
  perSecond?: number;
  /** Maximum immediate burst per device (default 20). */
  burst?: number;
}

export interface BridgeSafetyOptions {
  audit?: BridgeAuditOptions;
  /** Per-device rate limit; false disables it. */
  rateLimit?: BridgeRateLimitOptions | false;
  /** Packages where actions are refused; false or [] disables the guard. */
  sensitivePackages?: readonly string[] | false;
}

export interface BridgeKillSwitchState {
  engaged: boolean;
  reason: string | null;
  /** Epoch ms when the switch was engaged. */
  at: number | null;
}

export interface BridgeRateLimitConfig {
  perSecond: number;
  burst: number;
}

export interface BridgeSafetyStatus {
  killSwitch: BridgeKillSwitchState;
  rateLimit: BridgeRateLimitConfig | null;
  sensitivePackages: string[];
  audit: BridgeAuditStatus;
}

export interface BridgeSafetyActionContext {
  id: string;
  device: { id: string; name: string };
  action: string;
}

export interface BridgeSafetyActionTargets {
  /** Package of the latest cached snapshot, when known. */
  snapshotPackage?: string;
  /** Package owning the target node, when the phone sent it. */
  targetPackage?: string;
  /** Package targeted by launchApp (v1.2), even when the current screen is elsewhere. */
  launchPackage?: string;
}

interface TokenBucket {
  tokens: number;
  last: number;
}

function ensureInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new BridgeError("invalid_argument", `${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function normalizePackageList(packages: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of packages) {
    if (typeof raw !== "string") {
      throw new BridgeError("invalid_argument", "sensitive package entries must be strings");
    }
    const value = raw.trim();
    if (value.length === 0 || value.length > 256) {
      throw new BridgeError("invalid_argument", "sensitive package entries must be 1-256 characters");
    }
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

export class BridgeSafety {
  readonly audit: BridgeActionAuditLog;

  private readonly rateLimit: BridgeRateLimitConfig | null;
  private readonly sensitivePackages: Set<string>;
  private readonly sensitivePackageList: string[];
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly now: () => number;
  private kill: BridgeKillSwitchState = { engaged: false, reason: null, at: null };

  constructor(stateDir: string, options: BridgeSafetyOptions = {}, now: () => number = Date.now) {
    this.now = now;
    this.audit = new BridgeActionAuditLog(stateDir, options.audit);
    if (options.rateLimit === false) {
      this.rateLimit = null;
    } else {
      this.rateLimit = {
        perSecond: ensureInteger(
          "rateLimit.perSecond",
          options.rateLimit?.perSecond ?? DEFAULT_ACTION_RATE_LIMIT.perSecond,
          1,
          1000,
        ),
        burst: ensureInteger(
          "rateLimit.burst",
          options.rateLimit?.burst ?? DEFAULT_ACTION_RATE_LIMIT.burst,
          1,
          10_000,
        ),
      };
    }
    if (options.sensitivePackages === false) {
      this.sensitivePackageList = [];
    } else if (options.sensitivePackages === undefined) {
      this.sensitivePackageList = [...DEFAULT_SENSITIVE_PACKAGES];
    } else {
      this.sensitivePackageList = normalizePackageList(options.sensitivePackages);
    }
    this.sensitivePackages = new Set(this.sensitivePackageList);
  }

  get killSwitch(): BridgeKillSwitchState {
    return { ...this.kill };
  }

  get rateLimitConfig(): BridgeRateLimitConfig | null {
    return this.rateLimit !== null ? { ...this.rateLimit } : null;
  }

  get sensitivePackageNames(): string[] {
    return [...this.sensitivePackageList];
  }

  engageKillSwitch(reason?: string): BridgeKillSwitchState {
    const text =
      reason !== undefined && reason.trim().length > 0
        ? sanitizeAuditField(reason, 200)
        : "engaged by operator";
    if (!this.kill.engaged) {
      this.kill = { engaged: true, reason: text, at: this.now() };
    } else {
      this.kill = { ...this.kill, reason: text };
    }
    return this.killSwitch;
  }

  releaseKillSwitch(): BridgeKillSwitchState {
    this.kill = { engaged: false, reason: null, at: null };
    this.buckets.clear();
    return this.killSwitch;
  }

  /** Refuse control work (connect, actions, Eye control) while the kill switch is engaged. */
  assertControlAllowed(): void {
    if (!this.kill.engaged) return;
    throw new BridgeError(
      "kill_switch",
      `the local kill switch is engaged${this.kill.reason !== null ? ` (${this.kill.reason})` : ""}; control is blocked`,
      { details: { engagedAt: this.kill.at, reason: this.kill.reason } },
    );
  }

  /**
   * Enforce the kill switch, sensitive-package guard, and per-device rate
   * limit, auditing a refusal or the sent action. Returns the audit context
   * that recordResult completes after action.result.
   */
  beginAction(
    device: LinkDevice,
    input: BridgeAuditActionInput,
    targets: BridgeSafetyActionTargets = {},
  ): BridgeSafetyActionContext {
    const auditDeviceInfo = auditDevice(device);
    const action = sanitizeAuditField(input.action, 32);
    const target = auditTargetForAction(input);
    const base = {
      v: 1 as const,
      ts: this.now(),
      id: newAuditActionId(),
      device: auditDeviceInfo,
      action,
    };

    if (this.kill.engaged) {
      this.audit.record({ ...base, phase: "refused", target, code: "kill_switch" });
      throw new BridgeError(
        "kill_switch",
        `action "${action}" is blocked: the local kill switch is engaged`,
        {
          hint: 'Release it with bridge_kill_switch (action "release"), then reconnect with bridge_connect.',
          details: { reason: this.kill.reason, engagedAt: this.kill.at },
        },
      );
    }

    const denied = this.deniedPackage(action, targets);
    if (denied !== null) {
      this.audit.record({ ...base, phase: "refused", target, code: "package_denied" });
      throw new BridgeError(
        "package_denied",
        `action "${action}" is refused in sensitive package "${denied}" (package manager, permission controller, or Settings)`,
        {
          hint: "Use back, home, or recents to leave the screen. An operator can change the denylist with CLOPSIE_BRIDGE_SENSITIVE_PACKAGES.",
          details: { package: denied, action },
        },
      );
    }

    const limit = this.consumeToken(auditDeviceInfo.id);
    if (!limit.allowed) {
      this.audit.record({ ...base, phase: "refused", target, code: "rate_limited" });
      throw new BridgeError(
        "rate_limited",
        `action "${action}" exceeded the PC-side per-device limit (${this.rateLimit?.perSecond ?? 0}/s, burst ${this.rateLimit?.burst ?? 0})`,
        {
          hint: `Wait ${limit.retryAfterMs} ms for the token bucket to refill, then retry. Actions already sent are unaffected.`,
          details: { retryAfterMs: limit.retryAfterMs },
        },
      );
    }

    this.audit.record({ ...base, phase: "sent", target });
    return { id: base.id, device: auditDeviceInfo, action };
  }

  recordResult(
    context: BridgeSafetyActionContext,
    result: { ok: boolean; code: string; detail?: string; elapsedMs?: number },
  ): void {
    this.audit.record({
      v: 1,
      ts: this.now(),
      phase: "result",
      id: context.id,
      device: context.device,
      action: context.action,
      ok: result.ok,
      code: sanitizeAuditField(result.code, 64),
      ...(result.detail !== undefined ? { detail: sanitizeAuditField(result.detail, 64) } : {}),
      ...(result.elapsedMs !== undefined && Number.isFinite(result.elapsedMs)
        ? { elapsedMs: Math.max(0, Math.trunc(result.elapsedMs)) }
        : {}),
    });
  }

  status(): BridgeSafetyStatus {
    return {
      killSwitch: this.killSwitch,
      rateLimit: this.rateLimitConfig,
      sensitivePackages: this.sensitivePackageNames,
      audit: this.audit.status(),
    };
  }

  async close(): Promise<void> {
    await this.audit.close();
  }

  private deniedPackage(action: string, targets: BridgeSafetyActionTargets): string | null {
    if (this.sensitivePackages.size === 0) return null;
    if (ESCAPE_ACTIONS.has(action)) return null;
    for (const candidate of [targets.snapshotPackage, targets.targetPackage, targets.launchPackage]) {
      if (candidate !== undefined && this.sensitivePackages.has(candidate)) return candidate;
    }
    return null;
  }

  private consumeToken(deviceId: string): { allowed: boolean; retryAfterMs: number } {
    if (this.rateLimit === null) return { allowed: true, retryAfterMs: 0 };
    const { perSecond, burst } = this.rateLimit;
    const now = this.now();
    let bucket = this.buckets.get(deviceId);
    if (bucket === undefined) {
      bucket = { tokens: burst, last: now };
      this.buckets.set(deviceId, bucket);
    } else {
      const elapsedMs = Math.max(0, now - bucket.last);
      bucket.tokens = Math.min(burst, bucket.tokens + (elapsedMs * perSecond) / 1000);
      bucket.last = now;
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, retryAfterMs: 0 };
    }
    const retryAfterMs = Math.max(1, Math.ceil(((1 - bucket.tokens) / perSecond) * 1000));
    return { allowed: false, retryAfterMs };
  }
}
