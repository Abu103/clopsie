import {
  loadBundledCatalog,
  searchCatalog,
  type Catalog,
  type CatalogModel,
  type CatalogProvider,
} from "@clopsie/ai-catalog";

export type { Catalog, CatalogModel, CatalogProvider };

export function loadCatalog(): Catalog {
  return loadBundledCatalog();
}

/** Filter providers by case-insensitive id or name substring. */
export function filterProviders(catalog: Catalog, query?: string): CatalogProvider[] {
  const needle = (query ?? "").trim().toLowerCase();
  if (needle === "") return [...catalog];
  return catalog.filter(
    (provider) => provider.id.toLowerCase().includes(needle) || provider.name.toLowerCase().includes(needle),
  );
}

function suggestionText(catalog: Catalog, query: string): string {
  const suggestions = searchCatalog(catalog, query, 8)
    .filter((hit) => hit.model === undefined)
    .slice(0, 3)
    .map((hit) => hit.provider.id);
  return suggestions.length > 0 ? ` (did you mean: ${suggestions.join(", ")}?)` : "";
}

/** Look up a provider by exact id (case-insensitive), then exact name. */
export function resolveProvider(catalog: Catalog, query: string): CatalogProvider {
  const wanted = query.trim();
  if (wanted === "") throw new Error("a provider id is required");
  const lower = wanted.toLowerCase();
  const byId = catalog.find((provider) => provider.id.toLowerCase() === lower);
  if (byId) return byId;
  const byName = catalog.find((provider) => provider.name.toLowerCase() === lower);
  if (byName) return byName;
  throw new Error(`unknown provider: ${wanted}${suggestionText(catalog, wanted)}`);
}

/** Filter a provider's model offerings by case-insensitive id or name substring. */
export function filterModels(provider: CatalogProvider, query?: string): CatalogModel[] {
  const needle = (query ?? "").trim().toLowerCase();
  if (needle === "") return [...provider.models];
  return provider.models.filter(
    (model) => model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle),
  );
}

export function resolveModel(provider: CatalogProvider, query: string): CatalogModel {
  const wanted = query.trim();
  if (wanted === "") throw new Error("a model id is required");
  const lower = wanted.toLowerCase();
  const exact = provider.models.find((model) => model.id === wanted);
  if (exact) return exact;
  const insensitive = provider.models.find((model) => model.id.toLowerCase() === lower);
  if (insensitive) return insensitive;
  const suggestions = provider.models
    .filter((model) => model.id.toLowerCase().includes(lower) || model.name.toLowerCase().includes(lower))
    .slice(0, 3)
    .map((model) => model.id);
  const hint = suggestions.length > 0 ? ` (did you mean: ${suggestions.join(", ")}?)` : "";
  throw new Error(`unknown model "${wanted}" for provider "${provider.id}"${hint}; run: clopsie ai models ${provider.id}`);
}

export interface ProviderSummary {
  id: string;
  name: string;
  api?: string;
  npm?: string;
  modelCount: number;
}

export function summarizeProvider(provider: CatalogProvider): ProviderSummary {
  return {
    id: provider.id,
    name: provider.name,
    ...(provider.api === undefined ? {} : { api: provider.api }),
    ...(provider.npm === undefined ? {} : { npm: provider.npm }),
    modelCount: provider.models.length,
  };
}

export function summarizeProviderDetail(provider: CatalogProvider): Omit<CatalogProvider, "models" | "env"> {
  return {
    id: provider.id,
    name: provider.name,
    ...(provider.api === undefined ? {} : { api: provider.api }),
    ...(provider.npm === undefined ? {} : { npm: provider.npm }),
  };
}
