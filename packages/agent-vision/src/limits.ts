export const PCM_SAMPLE_RATE = 16_000 as const;

export const MAX_AREC_BYTES = 4 * 1024 * 1024;
export const MAX_SIDECAR_BYTES = 4 * 1024 * 1024;
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_FRAME_BYTES = 48 * 1024 * 1024;
export const MAX_FRAME_DIMENSION = 8192;
export const MAX_FRAME_PIXELS = 20_000_000;
export const MAX_FRAMES = 500;
/** Default `maxRetainedBytes` budget for live ingest: bounds retained frame memory. */
export const DEFAULT_RETAINED_BYTES = 512 * 1024 * 1024;
/** Largest accepted `maxRetainedBytes` budget (8 GiB sanity cap); larger values are rejected. */
export const MAX_RETAINED_BYTES = 8 * 1024 * 1024 * 1024;
export const MAX_A11Y_EVENTS = 5_000;
export const MAX_TRANSCRIPT_SEGMENTS = 5_000;
export const MAX_TRANSCRIPT_WORDS = 5_000;
export const MAX_TEXT_CHARS = 16_384;
export const MAX_CAPTION_CHARS = 160;
export const MAX_KEYFRAMES = 240;
export const MAX_TIMELINE_EVENTS = 24;
export const MIN_THUMBNAILS = 3;
export const MAX_THUMBNAILS = 6;
export const THUMBNAIL_SIZE_PX = 768;
export const GEMINI_LIVE_SIZE_PX = 768;
export const GEMINI_LIVE_MIN_INTERVAL_MS = 1_000;

export const MAX_AUDIO_CHUNK_BYTES = 1024 * 1024;
export const MAX_AUDIO_TOTAL_MS = 10 * 60 * 1000;
export const MAX_MCP_BRIDGE_MESSAGES = 500;
export const MAX_MCP_BRIDGE_PAYLOAD_BYTES = 8 * 1024 * 1024;
export const MAX_MCP_AUDIO_CHUNKS = 256;
export const MAX_MCP_TRANSCRIPT_SEGMENTS = 5_000;
export const MAX_ADAPTER_PAYLOAD_BYTES = 6 * 1024 * 1024;
export const MAX_ADAPTER_AUDIO_MS = 120_000;
export const MAX_ADAPTER_FRAMES = 60;

export const DEFAULT_TOTAL_BUDGET_UNITS = 8_000;
export const DEFAULT_DETAIL_RESERVE_RATIO = 0.25;
export const DEFAULT_THUMBNAIL_COST_UNITS = 250;
