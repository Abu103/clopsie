import bundledCatalog from "../data/models-dev.catalog.json" with { type: "json" };

/** A model offering in the compact models.dev index. */
export interface CatalogModel {
  id: string;
  name: string;
}

/** A provider in the compact models.dev index. */
export interface CatalogProvider {
  id: string;
  name: string;
  api?: string;
  npm?: string;
  env?: string[];
  models: CatalogModel[];
}

export type Catalog = CatalogProvider[];

export interface CatalogStats {
  providers: number;
  models: number;
}

export interface CatalogSearchHit {
  provider: CatalogProvider;
  model?: CatalogModel;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, context: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`catalog: ${context} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, context: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, context);
}

function optionalStringArray(value: unknown, context: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`catalog: ${context} must be an array of strings`);
  }
  return [...value];
}

/**
 * Validate the compact models.dev index and return a normalized copy.
 * Throws a descriptive error on malformed data; callers can use this before
 * replacing a cached catalog on refresh.
 */
export function validateCatalog(input: unknown): Catalog {
  if (!Array.isArray(input)) throw new Error("catalog: expected an array of providers");
  if (input.length === 0) throw new Error("catalog: expected at least one provider");

  const providerIds = new Set<string>();
  const catalog: Catalog = [];

  for (const [providerIndex, rawProvider] of input.entries()) {
    if (!isRecord(rawProvider)) {
      throw new Error(`catalog: provider at index ${providerIndex} must be an object`);
    }
    const id = requiredString(rawProvider.id, `provider[${providerIndex}].id`);
    if (providerIds.has(id)) throw new Error(`catalog: duplicate provider id "${id}"`);
    providerIds.add(id);

    const name = requiredString(rawProvider.name, `provider "${id}".name`);
    const api = optionalString(rawProvider.api, `provider "${id}".api`);
    const npm = optionalString(rawProvider.npm, `provider "${id}".npm`);
    const env = optionalStringArray(rawProvider.env, `provider "${id}".env`);

    if (!Array.isArray(rawProvider.models) || rawProvider.models.length === 0) {
      throw new Error(`catalog: provider "${id}" must list at least one model`);
    }

    const modelIds = new Set<string>();
    const models: CatalogModel[] = [];
    for (const [modelIndex, rawModel] of rawProvider.models.entries()) {
      if (!isRecord(rawModel)) {
        throw new Error(`catalog: provider "${id}" model at index ${modelIndex} must be an object`);
      }
      const modelId = requiredString(rawModel.id, `provider "${id}" model[${modelIndex}].id`);
      if (modelIds.has(modelId)) {
        throw new Error(`catalog: provider "${id}" has duplicate model id "${modelId}"`);
      }
      modelIds.add(modelId);
      const modelName = requiredString(rawModel.name, `provider "${id}" model "${modelId}".name`);
      models.push({ id: modelId, name: modelName });
    }

    catalog.push({
      id,
      name,
      ...(api === undefined ? {} : { api }),
      ...(npm === undefined ? {} : { npm }),
      ...(env === undefined ? {} : { env }),
      models,
    });
  }

  return catalog;
}

/** Load and validate the catalog bundled in this package. */
export function loadBundledCatalog(): Catalog {
  // A static JSON import lets Bun embed the catalog in the compiled Windows executable.
  return validateCatalog(structuredClone(bundledCatalog) as unknown);
}

export function catalogStats(catalog: Catalog): CatalogStats {
  return {
    providers: catalog.length,
    models: catalog.reduce((total, provider) => total + provider.models.length, 0),
  };
}

/**
 * Case-insensitive search across provider ids/names and model ids/names.
 * Provider hits come before model hits, each in catalog order.
 */
export function searchCatalog(catalog: Catalog, query: string, limit = 50): CatalogSearchHit[] {
  const needle = query.trim().toLowerCase();
  if (limit <= 0) return [];
  if (needle === "") {
    return catalog.slice(0, limit).map((provider) => ({ provider }));
  }

  const hits: CatalogSearchHit[] = [];
  for (const provider of catalog) {
    if (hits.length >= limit) break;
    if (
      provider.id.toLowerCase().includes(needle) ||
      provider.name.toLowerCase().includes(needle)
    ) {
      hits.push({ provider });
    }
  }
  for (const provider of catalog) {
    for (const model of provider.models) {
      if (hits.length >= limit) return hits;
      if (
        model.id.toLowerCase().includes(needle) ||
        model.name.toLowerCase().includes(needle)
      ) {
        hits.push({ provider, model });
      }
    }
  }
  return hits;
}
