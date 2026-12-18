import { describe, expect, it } from "vitest";
import {
  filterModels,
  filterProviders,
  loadCatalog,
  resolveModel,
  resolveProvider,
  summarizeProvider,
  summarizeProviderDetail,
} from "../src/ai/catalog.js";

describe("provider lookup", () => {
  const catalog = loadCatalog();

  it("finds providers by id or display name, case-insensitively", () => {
    expect(resolveProvider(catalog, "anthropic").name).toBe("Anthropic");
    expect(resolveProvider(catalog, "ANTHROPIC").id).toBe("anthropic");
    expect(resolveProvider(catalog, "Anthropic").id).toBe("anthropic");
  });

  it("reports unknown providers with a clear error", () => {
    expect(() => resolveProvider(catalog, "definitely-not-a-provider")).toThrow("unknown provider");
    expect(() => resolveProvider(catalog, "definitely-not-a-provider")).toThrow("definitely-not-a-provider");
  });

  it("filters providers by search text", () => {
    const hits = filterProviders(catalog, "anthro");
    expect(hits.some((provider) => provider.id === "anthropic")).toBe(true);
    expect(filterProviders(catalog, "   ")).toHaveLength(catalog.length);
    expect(filterProviders(catalog, "no-such-provider-xyz")).toEqual([]);
  });

  it("filters and resolves models within a provider", () => {
    const provider = resolveProvider(catalog, "anthropic");
    const first = provider.models[0];
    expect(resolveModel(provider, first.id)).toEqual(first);
    expect(resolveModel(provider, first.id.toUpperCase()).id).toBe(first.id);
    expect(filterModels(provider, first.name.slice(0, 4).toLowerCase()).length).toBeGreaterThan(0);
    expect(filterModels(provider, "no-such-model-xyz")).toEqual([]);
    expect(() => resolveModel(provider, "no-such-model-xyz")).toThrow("unknown model");
    expect(() => resolveModel(provider, "no-such-model-xyz")).toThrow("clopsie ai models anthropic");
  });

  it("summarizes provider metadata for JSON output", () => {
    const provider = resolveProvider(catalog, "anthropic");
    expect(summarizeProvider(provider)).toMatchObject({
      id: "anthropic",
      name: "Anthropic",
      modelCount: provider.models.length,
    });
    expect(summarizeProviderDetail(provider)).toEqual({
      id: provider.id,
      name: provider.name,
      ...(provider.api === undefined ? {} : { api: provider.api }),
      ...(provider.npm === undefined ? {} : { npm: provider.npm }),
    });
  });
});
