import { X509Certificate, createPrivateKey } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  certificateDer,
  createSelfSignedIdentity,
  fingerprintOfCertificate,
  fingerprintOfDer,
  identityFromPem,
  loadOrCreateIdentity,
  normalizeFingerprint,
  LinkError,
} from "../src/index.js";
import { makeTempDir, removeDir } from "./helpers.js";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await removeDir(dir);
});

describe("per-device self-signed identities", () => {
  it("generates a valid self-signed X.509 certificate and matching key", () => {
    const identity = createSelfSignedIdentity({ commonName: "clopsie-test-device", validDays: 30 });
    expect(identity.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(normalizeFingerprint(fingerprintOfCertificate(identity.certificatePem))).toBe(identity.fingerprint);
    expect(fingerprintOfDer(certificateDer(identity.certificatePem))).toBe(identity.fingerprint);
    expect(() => createPrivateKey(identity.privateKeyPem)).not.toThrow();
    const certificate = new X509Certificate(identity.certificatePem);
    expect(certificate.subject).toContain("clopsie-test-device");
    expect(certificate.verify(certificate.publicKey)).toBe(true);
    expect(certificate.ca).toBe(false);
    const validFrom = new Date(certificate.validFrom).getTime();
    const validTo = new Date(certificate.validTo).getTime();
    expect(validTo).toBeGreaterThan(validFrom);
    expect(validTo - validFrom).toBeGreaterThan(25 * 24 * 60 * 60 * 1000);
  });

  it("creates distinct identities on separate runs", () => {
    const first = createSelfSignedIdentity();
    const second = createSelfSignedIdentity();
    expect(first.fingerprint).not.toBe(second.fingerprint);
    expect(first.privateKeyPem).not.toBe(second.privateKeyPem);
  });

  it("loads or creates and persists the identity in the state directory", async () => {
    const dir = await makeTempDir();
    tempDirs.push(dir);
    const created = await loadOrCreateIdentity(dir, { commonName: "persisted-device" });
    const loaded = await loadOrCreateIdentity(dir, { commonName: "ignored-on-reload" });
    expect(loaded.fingerprint).toBe(created.fingerprint);
    expect(loaded.certificatePem).toBe(created.certificatePem);
    expect(loaded.privateKeyPem).toBe(created.privateKeyPem);
    const files = await readdir(dir);
    expect(files.sort()).toEqual(["identity.crt", "identity.key"]);
    expect(await readFile(join(dir, "identity.crt"), "utf8")).toContain("BEGIN CERTIFICATE");
    expect(await readFile(join(dir, "identity.key"), "utf8")).toContain("BEGIN PRIVATE KEY");
  });

  it("rejects partial or corrupt identity files", async () => {
    const dir = await makeTempDir();
    tempDirs.push(dir);
    await writeFile(join(dir, "identity.key"), "not a key", "utf8");
    await expect(loadOrCreateIdentity(dir)).rejects.toBeInstanceOf(LinkError);
    await writeFile(join(dir, "identity.crt"), "not a cert", "utf8");
    await expect(loadOrCreateIdentity(dir)).rejects.toBeInstanceOf(LinkError);
    expect(() => identityFromPem("bad", "bad")).toThrow(LinkError);
  });
});
