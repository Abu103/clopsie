/** Session attachment and lifecycle for Eye daemons inside AgentBridge. */

import { BridgeError } from "./errors.js";
import { EyeDaemon, type EyeOptions } from "./eye-daemon.js";
import type {
  EyeStartOptions,
  EyeStartResult,
  EyeStopItem,
} from "./eye-types.js";
import { BRIDGE_MAX_FPS_LIMIT } from "./protocol.js";
import type { BridgeActionInput, BridgeSession } from "./session.js";

interface EyeAttachment {
  daemon: EyeDaemon;
  session: BridgeSession;
  unsubscribe: () => void;
  startedAt: number;
}

export class EyeService {
  private readonly attachments = new Map<string, EyeAttachment>();
  private readonly options: EyeOptions;

  constructor(options: EyeOptions = {}, fallbackNow?: () => number) {
    this.options =
      options.now === undefined && fallbackNow !== undefined ? { ...options, now: fallbackNow } : { ...options };
  }

  private createDaemon(deviceId: string): EyeDaemon {
    return new EyeDaemon({ ...this.options, deviceId });
  }

  has(peerId: string): boolean {
    return this.attachments.has(peerId);
  }

  get(peerId: string): { daemon: EyeDaemon; session: BridgeSession; startedAt: number } | null {
    const attachment = this.attachments.get(peerId);
    if (attachment === undefined) return null;
    return { daemon: attachment.daemon, session: attachment.session, startedAt: attachment.startedAt };
  }

  list(): Array<{ peerId: string; daemon: EyeDaemon; session: BridgeSession; startedAt: number }> {
    return [...this.attachments.entries()].map(([peerId, attachment]) => ({
      peerId,
      daemon: attachment.daemon,
      session: attachment.session,
      startedAt: attachment.startedAt,
    }));
  }

  count(): number {
    return this.attachments.size;
  }

  private async ensureSubscription(session: BridgeSession, maxFps?: number): Promise<void> {
    const current = session.getSubscription();
    const desiredFps = maxFps ?? current.maxFps;
    if (!current.includeScreenshots || desiredFps !== current.maxFps) {
      await session.setSubscription({
        includeScreenshots: true,
        maxFps: desiredFps,
        maxEvents: current.maxEvents,
      });
    }
  }

  async start(session: BridgeSession, options: EyeStartOptions = {}): Promise<EyeStartResult> {
    if (options.maxFps !== undefined) {
      if (
        typeof options.maxFps !== "number" ||
        !Number.isSafeInteger(options.maxFps) ||
        options.maxFps < 1 ||
        options.maxFps > BRIDGE_MAX_FPS_LIMIT
      ) {
        throw new BridgeError(
          "invalid_argument",
          `maxFps must be an integer between 1 and ${BRIDGE_MAX_FPS_LIMIT}`,
        );
      }
    }
    const existing = this.attachments.get(session.peerId);
    if (existing !== undefined) {
      if (existing.session === session && existing.daemon.isRunning) {
        await this.ensureSubscription(session, options.maxFps);
        return {
          running: true,
          alreadyRunning: true,
          device: { ...session.peer.device },
          fingerprint: session.peer.fingerprint,
          subscription: session.getSubscription(),
          state: existing.daemon.tryState(),
          daemon: existing.daemon.status(),
        };
      }
      this.detach(
        session.peerId,
        new BridgeError("connection_closed", "Eye daemon was replaced by a newer connection", {
          hint: "Call eye_start again to attach Eye to the new connection.",
        }),
      );
    }

    const daemon = this.createDaemon(session.peerId);
    const unsubscribe = session.addListener((update) => {
      try {
        if (update.type === "snapshot") daemon.ingestSnapshot(update.snapshot);
        else if (update.type === "event") daemon.ingestEvent(update.event);
        else daemon.ingestScreenshot(update.screenshot);
      } catch {
        // Ingestion must never break the phone connection.
      }
    });
    this.attachments.set(session.peerId, {
      daemon,
      session,
      unsubscribe,
      startedAt: daemon.startedAt,
    });
    try {
      const snapshot = session.cache.getSnapshot();
      const events = session.cache.eventsSince(0).events;
      const screenshot = session.cache.getScreenshot();
      daemon.seed(snapshot, events, screenshot);
      await this.ensureSubscription(session, options.maxFps);
    } catch (error) {
      this.detach(
        session.peerId,
        error instanceof BridgeError
          ? error
          : new BridgeError("internal_error", "failed to start the Eye daemon", { cause: error }),
      );
      throw error;
    }
    if (daemon.frameCount === 0) {
      // Seed the 60 second frame ring and OCR with one capture; failures are non-fatal.
      void session.captureScreenshot().catch(() => {});
    }
    return {
      running: true,
      alreadyRunning: false,
      device: { ...session.peer.device },
      fingerprint: session.peer.fingerprint,
      subscription: session.getSubscription(),
      state: daemon.tryState(),
      daemon: daemon.status(),
    };
  }

  recordBridgeAction(peerId: string, input: BridgeActionInput, ok: boolean, error?: string): void {
    const attachment = this.attachments.get(peerId);
    if (attachment === undefined) return;
    attachment.daemon.recordBridgeAction(input, ok, error);
  }

  private detach(peerId: string, error?: BridgeError): void {
    const attachment = this.attachments.get(peerId);
    if (attachment === undefined) return;
    this.attachments.delete(peerId);
    try {
      attachment.unsubscribe();
    } catch {
      // Listener already removed.
    }
    attachment.daemon.close(error);
  }

  stop(peerId: string, error?: BridgeError): EyeStopItem | null {
    const attachment = this.attachments.get(peerId);
    if (attachment === undefined) return null;
    const final = attachment.daemon.status();
    const item: EyeStopItem = {
      device: { ...attachment.session.peer.device },
      fingerprint: attachment.session.peer.fingerprint,
      final,
    };
    this.detach(
      peerId,
      error ??
        new BridgeError("eye_not_started", "Eye daemon was stopped", {
          hint: "Call eye_start to start the Eye daemon again.",
        }),
    );
    return item;
  }

  stopAll(error?: BridgeError): EyeStopItem[] {
    const stopped: EyeStopItem[] = [];
    for (const peerId of [...this.attachments.keys()]) {
      const item = this.stop(peerId, error);
      if (item !== null) stopped.push(item);
    }
    return stopped;
  }

  closeForSession(session: BridgeSession, error?: BridgeError): void {
    const attachment = this.attachments.get(session.peerId);
    if (attachment === undefined || attachment.session !== session) return;
    this.detach(
      session.peerId,
      error ??
        new BridgeError("connection_closed", "Phone connection closed; Eye daemon stopped", {
          hint: "Call bridge_connect, then eye_start to start the Eye daemon again.",
        }),
    );
  }

  closeAll(error?: BridgeError): void {
    for (const peerId of [...this.attachments.keys()]) this.detach(peerId, error);
  }
}
