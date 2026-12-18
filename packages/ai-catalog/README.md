# @clopsie/ai-catalog

Bundled models.dev catalog helpers shared by the Windows CLI and contract tests for the Android client.

- `data/models-dev.catalog.json`: compact index of 332 providers and 10,353 model offerings from models.dev (MIT).
- `loadBundledCatalog()`: reads and validates the bundled index.
- `validateCatalog(input)`: validates untrusted catalog data before a refresh replaces the cached index.
- `searchCatalog(catalog, query, limit)`: case-insensitive provider and model search.
- `catalogStats(catalog)`: provider and model counts.

Provider API adapters, catalog refresh, and connection testing are implemented on top of this package by the feature sessions.
