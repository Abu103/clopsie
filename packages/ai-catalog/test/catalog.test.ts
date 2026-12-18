import { describe, expect, it } from "vitest";
import {
  catalogStats,
  loadBundledCatalog,
  searchCatalog,
  validateCatalog,
  type Catalog,
} from "../src/index.js";

describe("bundled models.dev catalog", () => {
  it("loads the complete compact index", () => {
    const catalog = loadBundledCatalog();
    expect(catalogStats(catalog)).toEqual({ providers: 332, models: 10353 });
    expect(new Set(catalog.map((provider) => provider.id)).size).toBe(332);
  });

  it("keeps endpoints and environment hints for configurable providers", () => {
    const catalog = loadBundledCatalog();
    const provider = catalog.find((item) => item.id === "302ai");
    expect(provider?.name).toBe("302.AI");
    expect(provider?.api).toBe("https://api.302.ai/v1");
    expect(provider?.npm).toBe("@ai-sdk/openai-compatible");
    expect(provider?.models.length).toBeGreaterThan(0);
  });

  it("searches provider names and model names case-insensitively", () => {
    const catalog = loadBundledCatalog();
    const providerHits = searchCatalog(catalog, "ANTHROPIC", 5);
    expect(providerHits[0]?.provider.id).toBe("anthropic");
    expect(providerHits[0]?.model).toBeUndefined();

    const modelHits = searchCatalog(catalog, "gemini-3.8-flash", 100);
    expect(modelHits.some((hit) => hit.model?.id === "gemini-3.8-flash")).toBe(true);
    expect(modelHits.every((hit) => hit.model !== undefined || hit.provider.name.toLowerCase().includes("gemini"))).toBe(true);
  });

  it("returns the first providers for an empty query and respects the limit", () => {
    const catalog = loadBundledCatalog();
    expect(searchCatalog(catalog, "   ", 3)).toHaveLength(3);
    expect(searchCatalog(catalog, "ai", 0)).toEqual([]);
  });
});

describe("validateCatalog", () => {
  const valid: unknown = [
    { id: "demo", name: "Demo", api: "https://example.test/v1", env: ["DEMO_KEY"], models: [{ id: "m1", name: "Model One" }] },
  ];

  it("returns a normalized copy of valid data", () => {
    const catalog = validateCatalog(valid);
    expect(catalog).toEqual(valid);
    expect(catalog).not.toBe(valid);
  });

  it("rejects non-arrays and empty catalogs", () => {
    expect(() => validateCatalog({})).toThrow("array of providers");
    expect(() => validateCatalog([])).toThrow("at least one provider");
  });

  it("rejects duplicate providers and malformed models", () => {
    expect(() => validateCatalog([...(valid as Catalog), ...(valid as Catalog)])).toThrow("duplicate provider");
    expect(() => validateCatalog([{ id: "demo", name: "Demo", models: [] }])).toThrow("at least one model");
    expect(() => validateCatalog([{ id: "demo", name: "Demo", models: [{ id: "m", name: "" }] }])).toThrow("non-empty string");
    expect(() =>
      validateCatalog([{ id: "demo", name: "Demo", env: "DEMO_KEY", models: [{ id: "m", name: "M" }] }]),
    ).toThrow("array of strings");
  });
});
