import { describe, expect, it } from "vitest";
import { loadAiAdapter } from "../src/ai/adapters.js";

describe("AI adapter feature detection", () => {
  it("returns null when the catalog package has no adapter exports", () => {
    expect(loadAiAdapter({})).toBeNull();
    expect(loadAiAdapter({ version: 1 })).toBeNull();
  });

  it("wires top-level test and analyze exports when present", async () => {
    const adapter = loadAiAdapter({
      testConnection: async () => ({ ok: true, message: "ready" }),
      analyzeInput: async () => ({ text: "summary", meta: { tokens: 3 } }),
    });
    expect(adapter).not.toBeNull();
    const fetchStub = (() => Promise.reject(new Error("no network in test"))) as unknown as typeof fetch;
    expect(await adapter?.testConnection({} as never, { fetch: fetchStub })).toEqual({ ok: true, message: "ready" });
    expect(await adapter?.analyze({} as never, { fetch: fetchStub })).toEqual({
      text: "summary",
      meta: { tokens: 3 },
    });
  });

  it("rejects malformed adapter results and missing methods", async () => {
    const fetchStub = (() => Promise.reject(new Error("no network in test"))) as unknown as typeof fetch;
    const onlyTest = loadAiAdapter({ testConnection: async () => ({ ok: "yes" }) });
    expect(onlyTest).not.toBeNull();
    await expect(onlyTest?.testConnection({} as never, { fetch: fetchStub })).rejects.toThrow("invalid connection test result");
    await expect(onlyTest?.analyze({} as never, { fetch: fetchStub })).rejects.toThrow("not yet available");
  });
});
