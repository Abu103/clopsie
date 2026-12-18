import { describe, expect, it } from "vitest";
import {
  createPairingSecret,
  deriveSpake2PasswordScalar,
  deriveSpake2Sas,
  encodePairingQr,
  PairingError,
  PairingManager,
  parsePairingQr,
  Spake2Session,
  verifySpake2Sas,
} from "../src/index.js";

const RFC_A = "server";
const RFC_B = "client";
const RFC_W = 0x2ee57912099d31560b3a44b1184b9b4866e904c49d12ac5042c97dca461b1a5fn;
const RFC_X = 0x43dd0fd7215bdcb482879fca3220c6a968e66d70b1356cac18bb26c84a78d729n;
const RFC_Y = 0xdcb60106f276b02606d8ef0a328c02e4b629f84f89786af5befb0bc75b6e66ben;
const RFC_PA =
  "04a56fa807caaa53a4d28dbb9853b9815c61a411118a6fe516a8798434751470" +
  "f9010153ac33d0d5f2047ffdb1a3e42c9b4e6be662766e1eeb4116988ede5f912c";
const RFC_PB =
  "0406557e482bd03097ad0cbaa5df82115460d951e3451962f1eaf4367a420676" +
  "d09857ccbc522686c83d1852abfa8ed6e4a1155cf8f1543ceca528afb591a1e0b7";
const RFC_TT =
  "06000000000000007365727665720600000000000000636c69656e74410000000000000004a5" +
  "6fa807caaa53a4d28dbb9853b9815c61a411118a6fe516a8798434751470f9010153ac33d0d5" +
  "f2047ffdb1a3e42c9b4e6be662766e1eeb4116988ede5f912c41000000000000000406557e48" +
  "2bd03097ad0cbaa5df82115460d951e3451962f1eaf4367a420676d09857ccbc522686c83d18" +
  "52abfa8ed6e4a1155cf8f1543ceca528afb591a1e0b741000000000000000412af7e89717850" +
  "671913e6b469ace67bd90a4df8ce45c2af19010175e37eed69f75897996d539356e2fa6a406d" +
  "528501f907e04d97515fbe83db277b715d332520000000000000002ee57912099d31560b3a44" +
  "b1184b9b4866e904c49d12ac5042c97dca461b1a5f";

describe("SPAKE2 RFC 9382 P256-SHA256-HKDF-HMAC vectors", () => {
  it("matches the RFC 9382 P-256 test vector (A='server', B='client')", () => {
    const alice = new Spake2Session({
      role: "A",
      passwordScalar: RFC_W,
      ephemeralScalar: RFC_X,
      identityA: RFC_A,
      identityB: RFC_B,
    });
    const bob = new Spake2Session({
      role: "B",
      passwordScalar: RFC_W,
      ephemeralScalar: RFC_Y,
      identityA: RFC_A,
      identityB: RFC_B,
    });
    expect(alice.messageHex).toBe(RFC_PA);
    expect(bob.messageHex).toBe(RFC_PB);
    const aliceResult = alice.finish(RFC_PB);
    const bobResult = bob.finish(RFC_PA);
    expect(aliceResult.pAHex).toBe(RFC_PA);
    expect(aliceResult.pBHex).toBe(RFC_PB);
    expect(aliceResult.kHex).toBe(
      "0412af7e89717850671913e6b469ace67bd90a4df8ce45c2af19010175e37eed" +
        "69f75897996d539356e2fa6a406d528501f907e04d97515fbe83db277b715d3325",
    );
    expect(aliceResult.transcriptHex).toBe(RFC_TT);
    expect(aliceResult.hashTranscriptHex).toBe("0e0672dc86f8e45565d338b0540abe6915bdf72e2b35b5c9e5663168e960a91b");
    expect(aliceResult.keHex).toBe("0e0672dc86f8e45565d338b0540abe69");
    expect(aliceResult.kaHex).toBe("15bdf72e2b35b5c9e5663168e960a91b");
    expect(aliceResult.kcAHex).toBe("00c12546835755c86d8c0db7851ae86f");
    expect(aliceResult.kcBHex).toBe("a9fa3406c3b781b93d804485430ca27a");
    expect(aliceResult.confirmAHex).toBe("58ad4aa88e0b60d5061eb6b5dd93e80d9c4f00d127c65b3b35b1b5281fee38f0");
    expect(aliceResult.confirmBHex).toBe("d3e2e547f1ae04f2dbdbf0fc4b79f8ecff2dff314b5d32fe9fcef2fb26dc459b");
    expect(bobResult.keHex).toBe(aliceResult.keHex);
    expect(bobResult.confirmAHex).toBe(aliceResult.confirmAHex);
    expect(bobResult.confirmBHex).toBe(aliceResult.confirmBHex);
    expect(alice.verifyConfirmation("A", bobResult.confirmAHex)).toBe(true);
    expect(alice.verifyPeerConfirmation(bobResult.confirmBHex)).toBe(true);
    expect(bob.verifyPeerConfirmation(aliceResult.confirmAHex)).toBe(true);
    expect(alice.verifyConfirmation("B", "00".repeat(32))).toBe(false);
  });

  it("is deterministic for injected randomness and derives a code scalar without sending the code", () => {
    const first = deriveSpake2PasswordScalar("123456");
    const second = deriveSpake2PasswordScalar("123456");
    expect(first).toBe(second);
    expect(deriveSpake2PasswordScalar("123457")).not.toBe(first);
    expect(deriveSpake2PasswordScalar("123456") > 0n).toBe(true);
  });
});

describe("SPAKE2 wrong code, confirmation MACs, and SAS", () => {
  function exchange(passwordA: string, passwordB: string, aad = "ctx", x?: bigint, y?: bigint) {
    const identityA = "client-device";
    const identityB = "host-device";
    const alice = new Spake2Session({
      role: "A",
      password: passwordA,
      identityA,
      identityB,
      aad,
      ...(x === undefined ? {} : { ephemeralScalar: x }),
    });
    const bob = new Spake2Session({
      role: "B",
      password: passwordB,
      identityA,
      identityB,
      aad,
      ...(y === undefined ? {} : { ephemeralScalar: y }),
    });
    const aliceResult = alice.finish(bob.messageHex);
    const bobResult = bob.finish(alice.messageHex);
    return { alice, bob, aliceResult, bobResult };
  }

  it("derives the same key and mutual confirmations for matching codes", () => {
    const { alice, bob, aliceResult, bobResult } = exchange("123456", "123456");
    expect(aliceResult.keHex).toBe(bobResult.keHex);
    expect(aliceResult.sas).toBe(bobResult.sas);
    expect(alice.verifyPeerConfirmation(bobResult.confirmBHex)).toBe(true);
    expect(bob.verifyPeerConfirmation(aliceResult.confirmAHex)).toBe(true);
    expect(alice.verifySas(bobResult.sas)).toBe(true);
    alice.requireSas(bobResult.sas);
  });

  it("fails both confirmation MACs and keys when the active MITM has the wrong code", () => {
    const { alice, bob, aliceResult, bobResult } = exchange("123456", "654321");
    expect(aliceResult.keHex).not.toBe(bobResult.keHex);
    expect(aliceResult.sas).not.toBe(bobResult.sas);
    expect(bob.verifyPeerConfirmation(aliceResult.confirmAHex)).toBe(false);
    expect(alice.verifyPeerConfirmation(bobResult.confirmBHex)).toBe(false);
    expect(alice.verifyConfirmation("A", aliceResult.confirmAHex)).toBe(true);
    expect(bob.verifyConfirmation("A", aliceResult.confirmAHex)).toBe(false);
  });

  it("binds AAD into the key confirmation keys", () => {
    const one = exchange("123456", "123456", "ctx-one", 7n, 9n);
    const two = exchange("123456", "123456", "ctx-two", 7n, 9n);
    expect(one.aliceResult.keHex).toBe(two.aliceResult.keHex);
    expect(one.aliceResult.kcAHex).not.toBe(two.aliceResult.kcAHex);
    expect(one.aliceResult.confirmAHex).not.toBe(two.aliceResult.confirmAHex);
  });

  it("rejects malformed and invalid group elements", () => {
    const session = new Spake2Session({
      role: "A",
      password: "123456",
      identityA: "a",
      identityB: "b",
    });
    expect(() => session.finish("00")).toThrow(PairingError);
    expect(() => session.finish("04" + "00".repeat(64))).toThrow(PairingError);
    const huge = "04" + "ff".repeat(64);
    expect(() => session.finish(huge)).toThrow(PairingError);
    // A session cannot be reused.
    const bob = new Spake2Session({ role: "B", password: "123456", identityA: "a", identityB: "b" });
    session.finish(bob.messageHex);
    expect(() => session.finish(bob.messageHex)).toThrow(PairingError);
  });

  it("derives and verifies numeric SAS, rejecting mismatch", () => {
    const sas = deriveSpake2Sas("0e0672dc86f8e45565d338b0540abe69", 6);
    expect(sas).toMatch(/^\d{6}$/);
    expect(verifySpake2Sas(sas, sas)).toBe(true);
    const other = sas === "000000" ? "000001" : "000000";
    expect(verifySpake2Sas(sas, other)).toBe(false);
    const { alice, bobResult } = exchange("123456", "123456");
    expect(() => alice.requireSas(other)).toThrowError(PairingError);
    expect(alice.verifySas(other)).toBe(false);
    expect(alice.sas).toBe(bobResult.sas);
  });
});

describe("pairing QR payloads", () => {
  const fingerprint = "ab".repeat(32);
  const secret = createPairingSecret();

  it("round-trips host, port, fingerprint, and high-entropy secret", () => {
    const uri = encodePairingQr({
      host: "192.168.1.20",
      port: 47923,
      fingerprint: fingerprint.toUpperCase(),
      secret,
      name: "Pixel 10",
      id: "11111111-1111-4111-8111-111111111111",
    });
    expect(uri.startsWith("clopsie://pair/v1?")).toBe(true);
    const parsed = parsePairingQr(uri);
    expect(parsed).toEqual({
      version: 1,
      host: "192.168.1.20",
      port: 47923,
      fingerprint,
      secret,
      name: "Pixel 10",
      id: "11111111-1111-4111-8111-111111111111",
    });
    expect(parsePairingQr(JSON.stringify({ host: "10.0.0.2", port: 47924, fp: fingerprint, secret }))).toMatchObject({
      host: "10.0.0.2",
      port: 47924,
      fingerprint,
      secret,
    });
    expect(parsePairingQr({ host: "10.0.0.2", port: 47924, fingerprint, secret }).host).toBe("10.0.0.2");
    expect(secret.length).toBeGreaterThanOrEqual(22);
  });

  it("rejects short secrets, bad schemes, bad fingerprints, and tampered payloads", () => {
    expect(() => createPairingSecret(8)).toThrow();
    expect(() =>
      encodePairingQr({ host: "h", port: 47923, fingerprint, secret: "short" }),
    ).toThrow();
    expect(() => parsePairingQr("https://pair/v1?host=h")).toThrow();
    expect(() =>
      parsePairingQr(encodePairingQr({ host: "h", port: 47923, fingerprint, secret }).replace(/fp=[0-9a-f]+/, "fp=00")),
    ).toThrow();
    expect(() => parsePairingQr("clopsie://pair/v1?host=h&port=47923&fp=zz&secret=" + secret)).toThrow();
    expect(() =>
      parsePairingQr(`clopsie://pair/v1?host=h&port=70000&fp=${fingerprint}&secret=${secret}`),
    ).toThrow();
    expect(() => parsePairingQr(`clopsie://pair/v1?port=47923&fp=${fingerprint}&secret=${secret}`)).toThrow();
    expect(() =>
      parsePairingQr(
        `clopsie://pair/v1?host=h&port=47923&fp=${fingerprint}&secret=${secret}&v=9`,
      ),
    ).toThrow();
  });

  it("keeps the high-entropy secret opaque in the QR URI", () => {
    const uri = encodePairingQr({ host: "192.168.1.20", port: 47923, fingerprint, secret });
    expect(uri).toContain(`secret=${secret}`);
    const parsed = parsePairingQr(uri);
    expect(parsed.secret).toBe(secret);
  });
});

describe("PairingManager SPAKE2 attempts", () => {
  it("tracks attempts, expiry, secrets, and rate limits without legacy wire codes", () => {
    let now = 1000;
    const manager = new PairingManager({
      now: () => now,
      ttlMs: 1000,
      maxAttempts: 2,
      rateLimit: { maxAttempts: 4, windowMs: 500 },
    });
    const code = manager.begin({ secret: createPairingSecret() });
    expect(code.code).toMatch(/^\d{6}$/);
    expect(code.secret).toBeTruthy();

    const first = manager.beginSpake2Attempt("secret");
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.password).toBe(code.secret);
    manager.failSpake2Attempt();

    const second = manager.beginSpake2Attempt("code");
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.password).toBe(code.code);
    const complete = manager.completeSpake2(
      { id: "11111111-1111-4111-8111-111111111111", name: "Pixel", platform: "android", version: "1" },
      "ab".repeat(32),
    );
    expect(complete.ok).toBe(true);
    expect(manager.hasActiveCode).toBe(false);
    expect(manager.beginSpake2Attempt("code")).toMatchObject({ ok: false, reason: "no active pairing code" });

    const next = manager.begin();
    expect(manager.beginSpake2Attempt("secret")).toMatchObject({ ok: false, reason: "no active pairing secret" });
    expect(manager.beginSpake2Attempt("code").ok).toBe(true);
    expect(manager.beginSpake2Attempt("code").ok).toBe(true);
    expect(manager.beginSpake2Attempt("code")).toMatchObject({ ok: false });
    now += 2000;
    expect(manager.beginSpake2Attempt("code")).toMatchObject({ ok: false });
    expect(manager.beginSpake2Attempt("code")).toMatchObject({ ok: false, reason: "no active pairing code" });
    expect(next.code).toMatch(/^\d{6}$/);
  });

  it("rate limits rapid attempts across codes", () => {
    let now = 5000;
    const manager = new PairingManager({
      now: () => now,
      ttlMs: 60_000,
      maxAttempts: 10,
      rateLimit: { maxAttempts: 2, windowMs: 1000 },
    });
    manager.begin();
    expect(manager.beginSpake2Attempt("code").ok).toBe(true);
    expect(manager.beginSpake2Attempt("code").ok).toBe(true);
    expect(manager.beginSpake2Attempt("code")).toMatchObject({ ok: false, reason: "pairing rate limited" });
    now += 1001;
    expect(manager.beginSpake2Attempt("code").ok).toBe(true);
  });
});
