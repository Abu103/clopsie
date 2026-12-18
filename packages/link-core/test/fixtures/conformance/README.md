# Link v1 conformance fixtures

These JSON fixtures are the shared conformance vectors for the TypeScript
`@clopsie/link-core` implementation and the Android Kotlin client. They are
plain data with no TypeScript dependencies.

## Files

- `frames.json` - exact J/B frame bytes (`frameHex`), payload bytes
  (`payloadHex`), limits, invalid frames, and headers that must be rejected on
  length alone (`rejectHeaders`). Binary chunks also include the parsed chunk
  fields with `dataHex`.
- `control-messages.json` - valid control messages for every type (each must
  validate and round-trip through a J frame) and invalid control messages that
  must be rejected.
- `paths.json` - file-name sanitization, bundle member relative path
  validation, and conflict-safe naming vectors for receivers.
- `transport-selection.json` - scoring/override cases for `scoreCandidate` and
  `chooseTransport`.

## Encoding rules

- Frame layout: `kind:u8 | length:u32 big-endian | payload[length]`.
  - `J` = `0x4a`: UTF-8 JSON control message, payload <= 1,048,576 bytes.
  - `B` = `0x42`: 36-byte ASCII UUID transfer id, 8-byte big-endian unsigned
    offset, then data. Total payload <= 1,048,576 bytes (max data 1,048,532).
- JSON control messages use the exact field names and types in
  `docs/contracts/link-v1.md`. Fingerprints and SHA-256 digests are 64
  lowercase hex characters.
- Text bodies are limited to 65,536 UTF-8 bytes.
- Invalid frames, oversized headers, invalid UTF-8/JSON, and invalid control
  messages are protocol errors that close the connection.

## Running in TypeScript

`packages/link-core/test/conformance.test.ts` loads these files and asserts the
codec, validator, paths, and transport scoring against them.

## Consuming in Kotlin

Read the files from test resources (or copy them into Android test assets).
Parse `frameHex` with a small hex decoder, feed the bytes to the Kotlin frame
decoder, and assert the decoded control message or binary chunk matches. For
`rejectHeaders`, pass a synthesized header (`kind + u32 length`) with no payload
and assert the decoder rejects before buffering 1 MiB of payload. For
`transport-selection.json`, compare the chosen transport kind and reason
substring.
