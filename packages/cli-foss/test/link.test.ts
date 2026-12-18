import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";
import { runLinkCommand } from "../src/link/commands.js";

describe("link command shell", () => {
  it("validates arguments before reporting the missing link core", async () => {
    const command = parseArgs(["link", "send", "clip.mp4", "--to", "pixel-9", "--transport", "adb"]);
    await expect(runLinkCommand(command)).rejects.toThrow("Link core not yet available");
    await expect(runLinkCommand(command)).rejects.toThrow("no network, device, or filesystem action was performed");
  });

  it("reports the missing link core for each parsed action", async () => {
    for (const argv of [
      ["link", "status"],
      ["link", "devices", "--json"],
      ["link", "pair"],
      ["link", "listen", "--port", "47924"],
      ["link", "watch", "--adb"],
      ["link", "pull", "--all"],
      ["link", "text", "hello", "--to", "pixel-9"],
    ]) {
      const command = parseArgs(argv);
      await expect(runLinkCommand(command)).rejects.toThrow("Link core not yet available");
    }
  });
});
