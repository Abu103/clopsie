export type ProviderErrorCode =
  | "invalid-config"
  | "invalid-url"
  | "unsupported-protocol"
  | "config-secret-not-allowed"
  | "missing-credential"
  | "timeout"
  | "aborted"
  | "network-error"
  | "http-error"
  | "invalid-response"
  | "response-too-large"
  | "too-many-redirects"
  | "analysis-input-rejected";

export interface ProviderErrorInfo {
  code: ProviderErrorCode | string;
  status?: number;
  provider?: string;
  retryable?: boolean;
}

/**
 * Safe provider error. Messages never include request headers, API keys, or
 * unresolved config objects; callers may show `message` and branch on `code`.
 */
export class ProviderError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly provider?: string;
  readonly retryable: boolean;

  constructor(message: string, info: ProviderErrorInfo) {
    super(message);
    this.name = "ProviderError";
    this.code = info.code;
    this.status = info.status;
    this.provider = info.provider;
    this.retryable = info.retryable ?? false;
  }
}

/** Raised when text/AREC analysis input is missing, binary, or video. */
export class AnalysisInputError extends ProviderError {
  constructor(message: string) {
    super(message, { code: "analysis-input-rejected" });
    this.name = "AnalysisInputError";
  }
}

/** Raised by catalog refresh, snapshot regeneration, and verification helpers. */
export class CatalogRefreshError extends Error {
  readonly code: string;

  constructor(message: string, code = "catalog-refresh-failed") {
    super(message);
    this.name = "CatalogRefreshError";
    this.code = code;
  }
}
