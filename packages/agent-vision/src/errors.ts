export type VisionErrorCode =
  | "invalid_argument"
  | "invalid_bundle"
  | "path_outside_bundle"
  | "file_too_large"
  | "too_many_items"
  | "invalid_image"
  | "invalid_audio"
  | "limit_exceeded"
  | "explicit_action_required"
  | "transport_unavailable"
  | "provider_error"
  | "internal_error";

const HINTS: Record<VisionErrorCode, string> = {
  invalid_argument: "Check the argument shape and value ranges.",
  invalid_bundle: "Pass a valid AREC 1.x recording document and keep its sidecar files in the same folder.",
  path_outside_bundle: "Use relative asset paths that stay inside the AREC bundle folder.",
  file_too_large: "Reduce the file or frame size and try again.",
  too_many_items: "Send fewer frames, events, or messages per call.",
  invalid_image: "Pass a well-formed JPEG image within the supported size limits.",
  invalid_audio: "Pass 16 kHz mono signed 16-bit PCM audio with an even byte length.",
  limit_exceeded: "Raise the limit only if you trust the input, or reduce the prepared payload.",
  explicit_action_required:
    "Model adapters never run automatically. Call invoke with explicit: true only after a user action that approves sending this data.",
  transport_unavailable:
    "No network transport is configured. Inject an explicit transport when you intend to call a provider.",
  provider_error: "Inspect the provider error and retry only if the request is safe to repeat.",
  internal_error: "Inspect the input and error details, then retry.",
};

export class VisionError extends Error {
  readonly code: VisionErrorCode;
  readonly hint: string;
  readonly reason?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: VisionErrorCode,
    message: string,
    options: { hint?: string; reason?: string; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = "VisionError";
    this.code = code;
    this.hint = options.hint ?? HINTS[code];
    if (options.reason !== undefined) this.reason = options.reason;
    if (options.details !== undefined) this.details = options.details;
  }
}

export function isVisionError(value: unknown): value is VisionError {
  return value instanceof VisionError;
}

export function toVisionError(error: unknown, fallback: VisionErrorCode = "internal_error"): VisionError {
  if (error instanceof VisionError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new VisionError(fallback, message.length > 0 ? message : "Unknown vision error");
}

export function formatVisionError(error: VisionError): string {
  const parts = [`Vision error [${error.code}]: ${error.message}`];
  if (error.reason !== undefined) parts.push(`Reason: ${error.reason}`);
  parts.push(`Hint: ${error.hint}`);
  return parts.join("\n");
}

export function visionErrorHint(error: VisionError): string {
  return error.hint;
}
