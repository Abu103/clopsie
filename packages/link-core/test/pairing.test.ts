import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FilePairedPeerStore,
  LinkError,
  PairingManager,
  type LinkDevice,
  type PairedPeerRecord,
} from "../src/index.js";
import { makeTempDir, removeDir } from "./helpers.js";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await removeDir(dir);
});

const phone: LinkDevice = { id: "11111111-1111-4111-8111-111111111111", name: "Pixel", platform: "android", version: "0.1.0" };
const pc: LinkDevice = { id: "22222222-2222-4222-8222-222222222222", name: "PC", platform: "windows", version: "0.1.0" };
const fpA = "a".repeat(64);
const fpB = "b".repeat(64);

describe("one-time pairing codes", () => {
  it("generates short numeric codes with a TTL and consumes them once", () => {
    let now = 1000;
    const manager = new PairingManager({ now: () => now, ttlMs: 60_000, maxAttempts: 3 });
    const code = manager.begin();
    expect(code.code).toMatch(/^\d{6}$/);
    expect(code.expiresAt).toBe(61_000);
    expect(manager.hasActiveCode).toBe(true);
    const result = manager.verify(code.code, phone, fpA.toUpperCase());
    expect(result).toEqual({ ok: true, device: phone, fingerprint: fpA });
    expect(manager.hasActiveCode).toBe(false);
    expect(manager.verify(code.code, phone, fpA)).toMatchObject({ ok: false });
  });

  it("rejects wrong codes, expires codes, and limits attempts", () => {
    let now = 1000;
    const manager = new PairingManager({ now: () => now, ttlMs: 1000, maxAttempts: 2 });
    const code = manager.begin();
    expect(manager.verify("000000", phone, fpA)).toMatchObject({ ok: false, reason: "pairing code mismatch" });
    expect(manager.verify("000000", phone, fpA)).toMatchObject({ ok: false, reason: "too many pairing attempts" });
    expect(manager.hasActiveCode).toBe(false);
    expect(manager.verify(code.code, phone, fpA)).toMatchObject({ ok: false });

    const second = manager.begin();
    now = second.expiresAt;
    expect(manager.verify(second.code, phone, fpA)).toMatchObject({ ok: false, reason: "pairing code expired" });
  });

  it("replaces the previous code when begin is called again", () => {
    const manager = new PairingManager();
    const first = manager.begin();
    const second = manager.begin();
    if (first.code !== second.code) {
      expect(manager.verify(first.code, phone, fpA)).toMatchObject({ ok: false });
    }
    expect(manager.verify(second.code, phone, fpA).ok).toBe(true);
  });
});

describe("paired-peer store", () => {
  it("persists, updates, finds, and revokes peers atomically", async () => {
    const dir = await makeTempDir();
    tempDirs.push(dir);
    const file = join(dir, "peers.json");
    const store = new FilePairedPeerStore(file);
    await store.load();
    expect(store.list()).toEqual([]);
    const record: PairedPeerRecord = {
      device: phone,
      fingerprint: fpA.toUpperCase().replace(/(..)/g, "$1:").replace(/:$/, ""),
      pairedAt: 100,
    };
    await store.add(record);
    expect(store.get(phone.id)?.fingerprint).toBe(fpA);
    expect(store.findByFingerprint(fpA)?.device.id).toBe(phone.id);
    expect(store.findByName("pixel")?.device.id).toBe(phone.id);
    expect(store.hasFingerprint(fpA)).toBe(true);
    await store.update(phone.id, { lastSeenAt: 200, lastLan: { host: "192.168.1.2", port: 47923 } });
    const updated = store.get(phone.id);
    expect(updated?.lastSeenAt).toBe(200);
    expect(updated?.lastLan).toEqual({ host: "192.168.1.2", port: 47923 });

    const reloaded = new FilePairedPeerStore(file);
    await reloaded.load();
    expect(reloaded.list()).toHaveLength(1);
    expect(reloaded.get(phone.id)?.device.name).toBe("Pixel");
    expect(reloaded.get(phone.id)?.lastLan?.port).toBe(47923);

    const saved = JSON.parse(await readFile(file, "utf8")) as { version: number; peers: PairedPeerRecord[] };
    expect(saved.version).toBe(1);
    expect(saved.peers).toHaveLength(1);
    expect((await readdir(dir)).sort()).toEqual(["peers.json"]);

    await reloaded.add({ device: pc, fingerprint: fpB, pairedAt: 300 });
    expect(reloaded.list()).toHaveLength(2);
    expect(await reloaded.remove(fpA)).toBe(true);
    expect(reloaded.get(phone.id)).toBeUndefined();
    expect(reloaded.get(pc.id)?.device.name).toBe("PC");
    expect(await reloaded.remove("missing")).toBe(false);
  });

  it("rejects corrupt store files and invalid records", async () => {
    const dir = await makeTempDir();
    tempDirs.push(dir);
    const badJson = join(dir, "bad.json");
    await writeFile(badJson, "{", "utf8");
    await expect(new FilePairedPeerStore(badJson).load()).rejects.toBeInstanceOf(LinkError);

    const badShape = join(dir, "shape.json");
    await writeFile(badShape, JSON.stringify({ peers: "nope" }), "utf8");
    await expect(new FilePairedPeerStore(badShape).load()).rejects.toBeInstanceOf(LinkError);

    const store = new FilePairedPeerStore(join(dir, "peers.json"));
    await expect(store.add({ device: phone, fingerprint: fpA, pairedAt: 1 })).rejects.toBeInstanceOf(LinkError);
    await store.load();
    await expect(store.add({ device: phone, fingerprint: "xyz", pairedAt: 1 })).rejects.toBeInstanceOf(LinkError);
  });
});
