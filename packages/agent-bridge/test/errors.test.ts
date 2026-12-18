import { describe, expect, it } from "vitest";
import { LinkError, PairingError, ProtocolError } from "@clopsie/link-core";
import { BridgeError, formatBridgeError, hintForBridgeError, toBridgeError } from "../src/errors.js";
import { mapRemoteError } from "../src/session.js";

describe("Agent Bridge error mapping", () => {
  it("maps remote phone errors to actionable bridge errors", () => {
    const unpaired = mapRemoteError({ code: "unpaired", message: "PC certificate is not paired" });
    expect(unpaired).toBeInstanceOf(BridgeError);
    expect(unpaired.code).toBe("permission_denied");
    expect(unpaired.message).toContain("unpaired");
    expect(unpaired.hint).toBeTruthy();

    expect(mapRemoteError({ code: "permission_denied", message: "denied" }).code).toBe("permission_denied");
    expect(mapRemoteError({ code: "timeout", message: "slow" }).code).toBe("timeout");
    expect(mapRemoteError({ code: "stale_ref", message: "gone" }).code).toBe("stale_ref");
    expect(mapRemoteError({ code: "fingerprint_mismatch", message: "changed" }).code).toBe("fingerprint_mismatch");
    expect(mapRemoteError({ code: "action_failed", message: "nope" }).code).toBe("action_failed");
    expect(mapRemoteError({ code: "protocol_error", message: "bad frame" }).code).toBe("protocol_error");
    expect(mapRemoteError({ code: "snapshot_diff_mismatch", message: "stale" }).code).toBe("protocol_error");

    const other = mapRemoteError({ code: "screen_locked", message: "locked" });
    expect(other.code).toBe("remote_error");
    expect(other.message).toBe("phone error screen_locked: locked");
    expect(other.details).toEqual({ remoteCode: "screen_locked" });
  });

  it("maps Link errors and unknown values without leaking stack traces", () => {
    const mismatch = toBridgeError(new PairingError("fingerprint_mismatch", "bad cert"));
    expect(mismatch.code).toBe("fingerprint_mismatch");
    expect(mismatch.reason).toBe("fingerprint_mismatch");

    const timeout = toBridgeError(new LinkError("tls_timeout", "timed out"));
    expect(timeout.code).toBe("timeout");
    expect(timeout.reason).toBe("tls_timeout");

    const adb = toBridgeError(new LinkError("adb_forward_failed", "no device"));
    expect(adb.code).toBe("adb_unavailable");
    expect(adb.reason).toBe("adb_forward_failed");

    const state = toBridgeError(new LinkError("peer_store_invalid", "bad store"));
    expect(state.code).toBe("state_error");

    const closed = toBridgeError(new LinkError("connection_closed", "closed"));
    expect(closed.code).toBe("connection_closed");

    const unknownLink = toBridgeError(new LinkError("something_else", "weird"));
    expect(unknownLink.code).toBe("unreachable");
    expect(unknownLink.reason).toBe("something_else");

    const plain = toBridgeError(new Error("boom"), "invalid_argument");
    expect(plain.code).toBe("invalid_argument");
    expect(plain.message).toBe("boom");

    const protocol = toBridgeError(new ProtocolError("bad frame", "frame_too_large"));
    expect(protocol).toBeInstanceOf(BridgeError);
    expect(protocol.message).toBe("bad frame");

    const existing = new BridgeError("stale_ref", "gone");
    expect(toBridgeError(existing)).toBe(existing);
  });

  it("formats actionable text with stable code, message, and hint", () => {
    const error = new BridgeError("stale_ref", 'ref "n9" is not in the latest snapshot');
    const text = formatBridgeError(error);
    expect(text).toContain("stale_ref:");
    expect(text).toContain('ref "n9"');
    expect(text).toContain("Hint:");
    expect(text).toContain(hintForBridgeError("stale_ref"));
    expect(error.hint).toBeUndefined();
  });
});
