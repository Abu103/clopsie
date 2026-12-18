import { describe, expect, it } from "vitest";
import { parseArgs } from "../src/args.js";

describe("parseArgs", () => {
  it("parses a local recording", () => {
    expect(parseArgs(["record", "--mic", "--max", "12", "--fps", "60", "--source", "display:1", "--json"])).toEqual({
      kind: "record",
      microphone: true,
      cursor: true,
      maxSeconds: 12,
      fps: 60,
      source: "display:1",
      json: true,
    });
  });

  it("supports a named microphone and cursor opt-out", () => {
    expect(parseArgs(["record", "--mic-device", "USB Mic", "--no-cursor"])).toMatchObject({
      kind: "record",
      microphone: "USB Mic",
      cursor: false,
    });
  });

  it("rejects unsafe frame rates", () => {
    expect(() => parseArgs(["record", "--fps", "121"])).toThrow("at most 120");
  });

  it("rejects unknown options", () => {
    expect(() => parseArgs(["doctor", "--upload"])).toThrow("unknown option");
  });
});
