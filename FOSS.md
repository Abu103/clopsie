# Fork policy and licensing

Clopsie starts from Clipy Local, copyright its existing contributors and licensed under Apache-2.0. Existing copyright, patent, trademark, and attribution notices are preserved.

## License of this fork

All original Clopsie code in this repository is licensed under **Apache-2.0**, the same license as the upstream code it is based on. This applies to `android/`, `packages/cli-foss/`, `packages/ai-catalog/`, `packages/link-core/`, shared contracts, scripts, and CI workflows.

Apache-2.0 is compatible with the upstream license, so the combined work can be distributed under Apache-2.0 with the original notices intact. The earlier AGPL-3.0-or-later labeling from the pre-base port was removed; no third-party AGPL code was imported into this base.

## Product rules

Clopsie will:

- work without an account;
- have no advertising, behavioural analytics, or hidden telemetry;
- make no request to Clipy's hosted service;
- keep recordings local unless the user explicitly configures and invokes an external provider or export;
- use open, documented output formats;
- publish complete corresponding source and build instructions for released binaries;
- preserve upstream and third-party attribution;
- document every optional network destination and the exact data sent;
- use its own name and visual identity and avoid implying endorsement by the upstream Clipy project.

## Branding and trademark

Apache-2.0 does not grant trademark rights to the Clipy name or logos. Clopsie uses its own product name, application ID (`org.clopsie.app`), and icon. Upstream Clipy attribution is kept in `NOTICE`, `README.md`, and source history.

## Release compliance checklist

- Keep `LICENSE`, `NOTICE`, and `THIRD_PARTY_NOTICES.md` with every binary release.
- Include the licenses screen in the Android app and license files in Windows CLI zips.
- Keep third-party dependencies within the allowlist checked by `scripts/check-licenses.mjs`.
- Do not bundle FFmpeg in the Windows CLI; require the user's installed FFmpeg and document its license.
- Publish releases from a tagged commit and retain the matching source archive.
