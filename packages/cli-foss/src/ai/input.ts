import { extname } from "node:path";

export type AnalysisFormat = "arec" | "text";

/** Accept only visible-text analysis inputs; video and binary files are rejected. */
export function analysisFormatForPath(path: string): AnalysisFormat | null {
  const extension = extname(path).toLowerCase();
  if (extension === ".arec") return "arec";
  if (extension === ".txt") return "text";
  return null;
}

export const ANALYSIS_FORMAT_ERROR =
  "ai analyze accepts only .arec or .txt text inputs; video and binary files such as .mp4 are never uploaded";
