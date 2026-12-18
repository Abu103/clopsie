# @clopsie/link-core

Shared protocol contract and transport selection for Clopsie Link version 1.

This base package exports:

- protocol constants (`LINK_PROTOCOL_VERSION`, default port `47923`, mDNS service `_clopsie-link._tcp`, frame limits);
- TypeScript control-message types matching `docs/contracts/link-v1.md`;
- `scoreCandidate()` and `chooseTransport()` for ADB vs LAN selection with latency, throughput, failure penalties, and explicit overrides.

The feature session adds framing, TLS pairing, mDNS discovery, ADB tunnel transport, the sync engine, and conformance vectors. The Android implementation must consume the same contract.
