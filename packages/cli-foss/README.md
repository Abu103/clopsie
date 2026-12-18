# Clopsie CLI

A local-only, account-free screen recorder built from this repository's Apache-2.0 `@clipy/capture` package. The Clopsie CLI code is Apache-2.0.

It currently provides:

- `clopsie doctor`: verify FFmpeg and capture support;
- `clopsie sources`: list displays and windows the capture backend can see;
- `clopsie record`: capture a display and optional microphone;
- local `recording.mp4`, `recording.arec`, `capture.json`, and `interactions.json` output;
- no login, telemetry, advertising, paywall, upload, or Clipy server request.

## Build and run

All builds run in GitHub Actions. Locally you may use the built executable from CI artifacts.

```powershell
winget install Gyan.FFmpeg
.\clopsie-windows-x64.exe doctor
.\clopsie-windows-x64.exe sources
.\clopsie-windows-x64.exe record --mic --max 30
```

FFmpeg 6 or newer must be on `PATH`. Clopsie does not bundle FFmpeg.

## Current scope

This base CLI records and writes an AREC entry pointing to the video. AI provider commands (`ai`) and Link commands (`link`) are added by the parallel feature sessions using `@clopsie/ai-catalog` and `@clopsie/link-core`. Transcription and key-moment extraction can reuse the repository's `@clipy/transcribe` and `@clipy/moments` packages.
