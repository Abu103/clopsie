import { describe, expect, it } from "vitest";
import {
  AdbTunnelManager,
  allocateAdbForward,
  allocateAdbReverse,
  discoverAdbEndpoints,
  isAdbAvailable,
  LINK_ADB_REVERSE_PORT,
  LINK_DEFAULT_PORT,
  LinkError,
  parseAdbDevices,
  probeAdb,
  removeAdbTunnel,
  type AdbCommandResult,
  type AdbRunner,
} from "../src/index.js";

class FakeAdbRunner implements AdbRunner {
  calls: string[][] = [];

  constructor(private readonly handler: (args: string[]) => AdbCommandResult) {}

  async run(args: string[]): Promise<AdbCommandResult> {
    this.calls.push([...args]);
    return this.handler(args);
  }
}

const ok = (stdout = "", stderr = ""): AdbCommandResult => ({ stdout, stderr, exitCode: 0 });
const fail = (stderr: string, exitCode = 1): AdbCommandResult => ({ stdout: "", stderr, exitCode });

describe("ADB device discovery", () => {
  it("parses authorized USB and wireless devices plus unavailable states", () => {
    const output = [
      "* daemon not running; starting now at tcp:5037",
      "* daemon started successfully",
      "List of devices attached",
      "R58M123456A            device usb:1-1 product:beyond1lte model:SM_G973F device:beyond1lte transport_id:1",
      "192.168.1.50:5555      device product:phone model:Pixel_10 device:panther transport_id:2",
      "emulator-5554          unauthorized usb:1-2 transport_id:3",
      "R58M000000B            offline usb:1-3 transport_id:4",
      "ABC123                 no permissions (user in plugdev group) usb:1-4 transport_id:5",
      "",
    ].join("\r\n");
    const devices = parseAdbDevices(output);
    expect(devices).toHaveLength(5);
    expect(devices[0]).toMatchObject({
      serial: "R58M123456A",
      state: "device",
      authorized: true,
      wireless: false,
      model: "SM G973F",
      product: "beyond1lte",
      device: "beyond1lte",
      transportId: "1",
    });
    expect(devices[1]).toMatchObject({
      serial: "192.168.1.50:5555",
      authorized: true,
      wireless: true,
      model: "Pixel 10",
    });
    expect(devices[2]).toMatchObject({ serial: "emulator-5554", state: "unauthorized", authorized: false });
    expect(devices[3]).toMatchObject({ serial: "R58M000000B", state: "offline", authorized: false });
    expect(devices[4]).toMatchObject({ serial: "ABC123", state: "no permissions", authorized: false });
  });

  it("detects adb availability and probes devices", async () => {
    const available = new FakeAdbRunner((args) => {
      if (args[0] === "version") return ok("Android Debug Bridge version 1.0.41\n");
      return ok("List of devices attached\nR58M123 device usb:1-1\n");
    });
    expect(await isAdbAvailable(available)).toBe(true);
    expect(available.calls).toEqual([["version"]]);
    available.calls.length = 0;
    const probe = await probeAdb(available);
    expect(probe.adbAvailable).toBe(true);
    expect(probe.devices).toHaveLength(1);
    expect(available.calls).toEqual([["version"], ["devices", "-l"]]);

    const missing = new FakeAdbRunner(() => fail("adb: not found", 127));
    expect(await isAdbAvailable(missing)).toBe(false);
    const missingProbe = await probeAdb(missing);
    expect(missingProbe.adbAvailable).toBe(false);
    expect(missingProbe.devices).toEqual([]);
    expect(missingProbe.error).toContain("not found");
  });
});

describe("ADB tunnel management", () => {
  it("keeps the forward path on 47923 and defaults reverse to a distinct phone-side port", async () => {
    expect(LINK_ADB_REVERSE_PORT).toBe(47925);
    expect(LINK_ADB_REVERSE_PORT).not.toBe(LINK_DEFAULT_PORT);
    const runner = new FakeAdbRunner((args) => {
      if (args.includes("forward") && args.includes("tcp:0")) return ok("54321\n");
      return ok();
    });
    const forward = await allocateAdbForward(runner, "192.168.1.50:5555");
    expect(forward).toEqual({
      serial: "192.168.1.50:5555",
      direction: "forward",
      allocatedPort: 54321,
      targetPort: 47923,
      spec: "tcp:54321",
    });
    expect(runner.calls[0]).toEqual(["-s", "192.168.1.50:5555", "forward", "tcp:0", "tcp:47923"]);

    const reverse = await allocateAdbReverse(runner, "R58M123", 48000);
    expect(reverse).toEqual({
      serial: "R58M123",
      direction: "reverse",
      allocatedPort: LINK_ADB_REVERSE_PORT,
      targetPort: 48000,
      spec: `tcp:${LINK_ADB_REVERSE_PORT}`,
    });
    expect(runner.calls[1]).toEqual(["-s", "R58M123", "reverse", "tcp:47925", "tcp:48000"]);

    const customReverse = await allocateAdbReverse(runner, "R58M123", LINK_DEFAULT_PORT, 48002);
    expect(customReverse).toEqual({
      serial: "R58M123",
      direction: "reverse",
      allocatedPort: 48002,
      targetPort: LINK_DEFAULT_PORT,
      spec: "tcp:48002",
    });
    expect(runner.calls[2]).toEqual(["-s", "R58M123", "reverse", "tcp:48002", "tcp:47923"]);
  });

  it("reports allocation failures with reverse bind-conflict guidance and validates inputs", async () => {
    const failing = new FakeAdbRunner((args) => {
      if (args.includes("forward")) return fail("error: cannot bind listener");
      return ok();
    });
    await expect(allocateAdbForward(failing, "R58M123")).rejects.toBeInstanceOf(LinkError);
    const conflict = new FakeAdbRunner(() => fail("error: cannot bind listener: Address already in use"));
    await expect(allocateAdbReverse(conflict, "R58M123", 47923)).rejects.toMatchObject({
      code: "adb_reverse_failed",
      message: expect.stringContaining("--reverse-port"),
    });
    const badOutput = new FakeAdbRunner(() => ok("not-a-port\n"));
    await expect(allocateAdbForward(badOutput, "R58M123")).rejects.toMatchObject({ code: "adb_port_alloc_failed" });
    await expect(allocateAdbForward(badOutput, "")).rejects.toMatchObject({ code: "adb_invalid_serial" });
    // A serial must never be parseable as an adb option, carry control bytes,
    // or be unbounded: adb parses the token after -s itself.
    for (const badSerial of ["-s", "--help", "serial with space", "serial\nnext", "bad\u001b[31m", "x".repeat(129)]) {
      await expect(allocateAdbForward(badOutput, badSerial), JSON.stringify(badSerial)).rejects.toMatchObject({
        code: "adb_invalid_serial",
      });
    }
    await expect(allocateAdbReverse(badOutput, "-s")).rejects.toMatchObject({ code: "adb_invalid_serial" });
    await expect(allocateAdbForward(badOutput, "R58M123", 0)).rejects.toMatchObject({ code: "adb_invalid_port" });
    await expect(allocateAdbReverse(badOutput, "R58M123", 70000)).rejects.toMatchObject({ code: "adb_invalid_port" });
    await expect(allocateAdbReverse(badOutput, "R58M123", 47923, 0)).rejects.toMatchObject({
      code: "adb_invalid_port",
    });
  });

  it("cleans up allocated tunnels, honors reversePort, and is idempotent", async () => {
    let nextPort = 40000;
    const runner = new FakeAdbRunner((args) => {
      if (args.includes("forward") && args.includes("tcp:0")) return ok(`${nextPort++}\n`);
      return ok();
    });
    const manager = new AdbTunnelManager(runner);
    expect(manager.reversePort).toBe(LINK_ADB_REVERSE_PORT);
    const forward = await manager.allocateForward("SERIAL1");
    const reverse = await manager.allocateReverse("SERIAL2", 47924);
    expect(runner.calls[1]).toEqual(["-s", "SERIAL2", "reverse", "tcp:47925", "tcp:47924"]);
    expect(reverse.allocatedPort).toBe(47925);
    expect(manager.list()).toHaveLength(2);
    await manager.release(forward);
    expect(runner.calls[runner.calls.length - 1]).toEqual([
      "-s",
      "SERIAL1",
      "forward",
      "--remove",
      "tcp:40000",
    ]);
    await manager.release(forward);
    expect(runner.calls.filter((call) => call.includes("--remove"))).toHaveLength(1);
    await manager.releaseAll();
    expect(runner.calls[runner.calls.length - 1]).toEqual([
      "-s",
      "SERIAL2",
      "reverse",
      "--remove",
      "tcp:47925",
    ]);
    expect(manager.list()).toEqual([]);

    const customManager = new AdbTunnelManager(runner, LINK_DEFAULT_PORT, 48003);
    expect(customManager.reversePort).toBe(48003);
    const custom = await customManager.allocateReverse("SERIAL3");
    expect(custom).toMatchObject({ allocatedPort: 48003, targetPort: 47923, spec: "tcp:48003" });
    expect(runner.calls[runner.calls.length - 1]).toEqual([
      "-s",
      "SERIAL3",
      "reverse",
      "tcp:48003",
      "tcp:47923",
    ]);
    await customManager.releaseAll();
  });

  it("discovers authorized devices by allocating forward tunnels", async () => {
    let nextPort = 45000;
    const runner = new FakeAdbRunner((args) => {
      if (args[0] === "version") return ok("Android Debug Bridge version 1.0.41");
      if (args[0] === "devices") {
        return ok(
          [
            "List of devices attached",
            "USB123 device product:phone model:Pixel_10",
            "UNAUTH unauthorized",
            "192.168.1.50:5555 device product:phone model:Pixel_10",
          ].join("\n"),
        );
      }
      if (args.includes("forward")) return ok(`${nextPort++}\n`);
      return ok();
    });
    const manager = new AdbTunnelManager(runner);
    const discovered = await discoverAdbEndpoints(manager);
    expect(discovered.adbAvailable).toBe(true);
    expect(discovered.endpoints.map((endpoint) => endpoint.serial)).toEqual(["USB123", "192.168.1.50:5555"]);
    expect(discovered.endpoints[0]).toMatchObject({ host: "127.0.0.1", port: 45000 });
    expect(manager.list()).toHaveLength(2);

    const unavailable = new AdbTunnelManager(new FakeAdbRunner(() => fail("not found", 127)));
    const none = await discoverAdbEndpoints(unavailable);
    expect(none.adbAvailable).toBe(false);
    expect(none.endpoints).toEqual([]);
  });

  it("removeAdbTunnel throws on cleanup failure", async () => {
    const runner = new FakeAdbRunner((args) => (args.includes("--remove") ? fail("no such tunnel") : ok("40000")));
    await expect(
      removeAdbTunnel(runner, {
        serial: "SERIAL",
        direction: "forward",
        allocatedPort: 40000,
        targetPort: 47923,
        spec: "tcp:40000",
      }),
    ).rejects.toMatchObject({ code: "adb_cleanup_failed" });
  });
});
