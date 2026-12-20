/** Compact agent-facing text for Eye tools. No base64 blobs or secrets in text. */

import { formatEventLine, formatTimestamp } from "./format.js";
import { EYE_CLIP_MAX_SECONDS } from "./eye-types.js";
import { translateWeakText } from "./weak-surface.js";
import type {
  EyeActToolResult,
  EyeAskToolResult,
  EyeClipToolResult,
  EyeDaemonStatus,
  EyeNodeSummary,
  EyeStartResult,
  EyeState,
  EyeStateDiff,
  EyeStatusResult,
  EyeStopResult,
  EyeVideoToolResult,
  EyeWatchToolResult,
} from "./eye-types.js";

export interface EyeFormatOptions {
  /** Translate only server-generated prose for the weak phone_* profile; phone data stays verbatim. */
  weak?: boolean;
}

function proseFor(options: EyeFormatOptions): (text: string) => string {
  return options.weak === true ? translateWeakText : (text) => text;
}

function quote(value: string, maxChars = 120): string {
  const trimmed = value.trim();
  const shortened = trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}...` : trimmed;
  return JSON.stringify(shortened);
}

function kb(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function describeNode(node: EyeNodeSummary): string {
  let line = `${node.ref} ${node.role}`;
  if (node.label !== undefined && node.label.length > 0) line += ` ${quote(node.label, 100)}`;
  if (node.text !== undefined && node.text.length > 0 && node.text !== node.label) {
    line += ` text=${quote(node.text, 140)}`;
  }
  line += ` @${node.bounds.join(",")}`;
  if (node.flags.length > 0) line += ` flags=${node.flags.join(",")}`;
  if (node.parentRef !== undefined) line += ` parent=${node.parentRef}`;
  return line;
}

export function formatEyeStateText(
  state: EyeState,
  deviceName?: string,
  options: EyeFormatOptions = {},
): string {
  const prose = proseFor(options);
  const lines: string[] = [];
  lines.push(
    `Eye state rev ${state.revision} | seq ${state.seq} | ${state.app.package}${state.app.title !== null ? ` (${quote(state.app.title, 80)})` : ""} | ${state.screen.width}x${state.screen.height} | ${formatTimestamp(state.timestamp)}${deviceName !== undefined ? ` | ${deviceName}` : ""}`,
  );
  lines.push(`Focused: ${state.focused !== null ? describeNode(state.focused) : "none"}`);
  lines.push(`Interactive nodes (${state.interactive.length}):`);
  if (state.interactive.length === 0) {
    lines.push("  (none)");
  } else {
    for (const node of state.interactive.slice(0, 40)) lines.push(`  ${describeNode(node)}`);
    if (state.interactive.length > 40) lines.push(`  ... ${state.interactive.length - 40} more in structuredContent`);
  }
  lines.push(
    `Visible text (${state.visibleText.length}): ${state.visibleText.length > 0 ? state.visibleText.slice(0, 25).map((item) => quote(item, 100)).join(" | ") : "(none)"}`,
  );
  if (state.visibleText.length > 25) lines.push(`  ... ${state.visibleText.length - 25} more in structuredContent`);
  lines.push(
    `OCR text (${state.ocrText.length}): ${state.ocrText.length > 0 ? state.ocrText.slice(0, 10).map((item) => quote(item, 120)).join(" | ") : "(none; configure an Eye OCR provider to add OCR)"}`,
  );
  if (state.ocrText.length > 10) lines.push(`  ... ${state.ocrText.length - 10} more in structuredContent`);
  lines.push(
    state.frame !== null
      ? `Frame: seq ${state.frame.seq} ${state.frame.width}x${state.frame.height} ${kb(state.frame.bytes)} | ${formatTimestamp(state.frame.timestamp)}`
      : prose("Frame: none yet; call eye_start so screenshots stream, then retry."),
  );
  if (state.truncated) {
    lines.push("Note: lists/text were truncated to Eye size limits; bounded data is in structuredContent.");
  }
  return lines.join("\n");
}

export function formatEyeDiffText(diff: EyeStateDiff | null): string {
  if (diff === null) return "No materialized diff.";
  const lines: string[] = [];
  lines.push(
    `Diff rev ${diff.baseRevision} -> ${diff.revision} | seq ${diff.baseSeq ?? "none"} -> ${diff.seq} | ${diff.changed ? "changed" : "no materialized change"}`,
  );
  lines.push(
    `App: ${diff.app.package}${diff.app.title !== null ? ` (${quote(diff.app.title, 80)})` : ""}${diff.appChanged ? " [changed]" : ""} | Screen: ${diff.screen.width}x${diff.screen.height}${diff.screenChanged ? " [changed]" : ""}`,
  );
  if (diff.focus !== null) {
    lines.push(`Focus: ${diff.focus.from ?? "none"} -> ${diff.focus.to ?? "none"}`);
  }
  for (const node of diff.added.slice(0, 20)) lines.push(`+ added: ${describeNode(node)}`);
  if (diff.added.length > 20) lines.push(`+ ... ${diff.added.length - 20} more added in structuredContent`);
  for (const item of diff.updated.slice(0, 20)) {
    lines.push(`~ updated ${item.ref} (${item.changes.join(",")}): ${describeNode(item.node)}`);
  }
  if (diff.updated.length > 20) lines.push(`~ ... ${diff.updated.length - 20} more updated in structuredContent`);
  for (const node of diff.removed.slice(0, 20)) lines.push(`- removed: ${describeNode(node)}`);
  if (diff.removed.length > 20) lines.push(`- ... ${diff.removed.length - 20} more removed in structuredContent`);
  if (diff.visibleText.added.length > 0) {
    lines.push(`Visible text +: ${diff.visibleText.added.slice(0, 10).map((item) => quote(item, 100)).join(" | ")}`);
  }
  if (diff.visibleText.removed.length > 0) {
    lines.push(`Visible text -: ${diff.visibleText.removed.slice(0, 10).map((item) => quote(item, 100)).join(" | ")}`);
  }
  if (diff.ocrText.added.length > 0 || diff.ocrText.removed.length > 0) {
    lines.push(
      `OCR +${diff.ocrText.added.length}/-${diff.ocrText.removed.length}${diff.ocrText.added.length > 0 ? `: ${diff.ocrText.added.slice(0, 5).map((item) => quote(item, 100)).join(" | ")}` : ""}`,
    );
  }
  if (diff.events.length > 0) {
    lines.push(`Events (${diff.events.length}):`);
    for (const event of diff.events.slice(0, 20)) lines.push(`  ${formatEventLine(event)}`);
    if (diff.events.length > 20) lines.push(`  ... ${diff.events.length - 20} more events in structuredContent`);
  }
  if (!diff.changed && lines.length === 2) lines.push("No materialized state changes.");
  return lines.join("\n");
}

function formatWatchCursor(result: EyeWatchToolResult): string {
  if (result.sinceRevision !== null) return `revision ${result.sinceRevision}`;
  if (result.sinceSeq !== null) return `seq ${result.sinceSeq}`;
  return "now";
}

export function formatEyeWatchText(
  result: EyeWatchToolResult,
  options: EyeFormatOptions = {},
): string {
  const prose = proseFor(options);
  const lines: string[] = [];
  if (result.timedOut) {
    lines.push(
      `No Eye change after ${formatWatchCursor(result)} before timeout | latest rev ${result.revision} | seq ${result.seq} | ${result.state.app.package} | ${result.state.interactive.length} interactive node(s).`,
    );
    lines.push(
      prose("Call eye_watch again with a larger timeoutMs, or call eye_state for the current materialized state."),
    );
    return lines.join("\n");
  }
  lines.push(
    `Eye change after ${formatWatchCursor(result)} | rev ${result.revision} | seq ${result.seq} | ${result.state.app.package} | ${result.state.interactive.length} interactive node(s).`,
  );
  if (result.diff !== null) lines.push(formatEyeDiffText(result.diff));
  else lines.push("No diff payload is available for this change.");
  return lines.join("\n");
}

export function formatEyeActText(
  result: EyeActToolResult,
  options: EyeFormatOptions = {},
): string {
  const prose = proseFor(options);
  const lines: string[] = [];
  const settleLabel = result.settled ? "settled" : result.timedOut ? "timed out" : "not settled";
  lines.push(
    `Action ok: ${result.action.action} on ${result.device.name} (id ${result.action.id}, ${result.actionElapsedMs} ms) | ${settleLabel} in ${result.settleMs} ms (quiet ${result.quietMs} ms, settle timeout ${result.settleTimeoutMs} ms) | changed: ${result.changed ? "yes" : "no"}`,
  );
  if (result.diff !== null) {
    lines.push(formatEyeDiffText(result.diff));
  } else {
    lines.push(
      prose(
        "No materialized UI change was observed before the settle timeout. Check eye_state or retry with a larger settleTimeoutMs for slower transitions.",
      ),
    );
  }
  lines.push(
    `Now: rev ${result.revision} | seq ${result.seq} | ${result.state.app.package} | focused ${result.state.focused?.ref ?? "none"} | ${result.state.interactive.length} interactive node(s).`,
  );
  return lines.join("\n");
}

export function formatEyeClipText(
  result: EyeClipToolResult,
  options: EyeFormatOptions & { maxSeconds?: number } = {},
): string {
  const maxSeconds = options.maxSeconds ?? EYE_CLIP_MAX_SECONDS;
  const prose = proseFor(options);
  const lines: string[] = [];
  lines.push(
    `Eye clip last ${result.window.seconds}s | ${formatTimestamp(result.window.from)}..${formatTimestamp(result.window.to)} | ${result.framesInWindow} frame(s) in window, ${result.totalFramesInRing} in ring | ${result.keyframes.length} keyframe(s) | ${result.timeline.length} timeline entry(ies)${result.truncated ? " | truncated" : ""}`,
  );
  if (result.keyframes.length === 0) {
    lines.push(
      prose(
        `Keyframes: none in this window. Call eye_start so screenshots stream, wait for frames, or use a larger seconds value (up to ${maxSeconds}).`,
      ),
    );
  } else {
    result.keyframes.forEach((keyframe, index) => {
      const ocr = keyframe.ocrText.length > 0 ? ` | OCR ${quote(keyframe.ocrText.join(" | "), 140)}` : "";
      lines.push(
        `Keyframe ${index + 1}: seq ${keyframe.seq} ${keyframe.width}x${keyframe.height} ${kb(keyframe.bytes)} at ${formatTimestamp(keyframe.timestamp)}${ocr}`,
      );
    });
  }
  lines.push(
    `OCR (${result.ocr.length} region(s)): ${result.ocrText.length > 0 ? result.ocrText.slice(0, 10).map((item) => quote(item, 140)).join(" | ") : "(none)"}`,
  );
  if (result.transcript.length === 0) {
    lines.push("Transcript: no events, actions, state changes, or OCR updates in this window.");
  } else {
    lines.push(`Transcript (${result.transcript.length} line(s)):`);
    for (const line of result.transcript.slice(0, 40)) lines.push(`  ${line}`);
    if (result.transcript.length > 40) lines.push(`  ... ${result.transcript.length - 40} more in structuredContent`);
  }
  lines.push(`State: ${formatEyeStateText(result.state, result.device.name).split("\n")[0]}`);
  return lines.join("\n");
}

export function formatEyeVideoText(result: EyeVideoToolResult): string {
  const lines: string[] = [
    `Exported MP4: ${result.fileName} | ${result.width}x${result.height} | ${result.frames} frame(s) at ${result.fps} fps | ${(result.durationMs / 1000).toFixed(1)}s | ${kb(result.bytes)} | sha256 ${result.sha256}`,
    `Path: ${result.path}${result.framesInWindow < result.frames ? " (frames repeated to fill the requested segment)" : ""}`,
  ];
  if (result.dataBase64 !== undefined) lines.push("Embedded MP4 bytes are included as an MCP resource block.");
  else if (result.dataOmitted !== undefined) lines.push(`Video bytes not embedded: ${result.dataOmitted}. Read the file path for the MP4.`);
  else lines.push("Video bytes were not embedded; read the file path or call eye_video with includeData:true.");
  if (result.truncated) lines.push("Note: the frame ring did not cover the whole window; consider a shorter seconds value.");
  return lines.join("\n");
}

export function formatEyeAskText(result: EyeAskToolResult): string {
  return [
    `Answer (${result.provider}/${result.model}, ${result.elapsedMs} ms, state rev ${result.revision} seq ${result.seq}):`,
    result.answer,
  ].join("\n");
}

function formatDaemonStatus(daemon: EyeDaemonStatus): string[] {
  const lines: string[] = [];
  lines.push(
    `  daemon: rev ${daemon.revision} | seq ${daemon.seq} | state ${daemon.hasState ? "materialized" : "waiting"} | uptime ${(daemon.uptimeMs / 1000).toFixed(1)}s`,
  );
  lines.push(
    `  event log: ${daemon.eventLog.entries} entr${daemon.eventLog.entries === 1 ? "y" : "ies"} (${daemon.eventLog.windowMs / 1000}s window, max ${daemon.eventLog.maxEntries}) | evicted ${daemon.eventLog.evicted}`,
  );
  lines.push(
    `  frame ring: ${daemon.frameRing.frames} frame(s), ${kb(daemon.frameRing.bytes)} (${daemon.frameRing.windowMs / 1000}s window, max ${daemon.frameRing.maxFrames} frames / ${kb(daemon.frameRing.maxBytes)}) | evicted ${daemon.frameRing.evicted}`,
  );
  lines.push(
    `  OCR: provider ${daemon.ocr.provider}${daemon.ocr.configured ? "" : " (not configured)"} | pending ${daemon.ocr.pending ? "yes" : "no"} | completed ${daemon.ocr.completed} | failed ${daemon.ocr.failed} | dropped ${daemon.ocr.droppedFrames} | cache ${daemon.ocr.cache.entries}/${daemon.ocr.cache.maxEntries} entries, ${daemon.ocr.cache.hits} hits, ${daemon.ocr.cache.misses} misses, ${daemon.ocr.cache.evictions} evictions${daemon.ocr.lastError !== null ? ` | last error: ${daemon.ocr.lastError}` : ""}`,
  );
  lines.push(
    `  stable refs: ${daemon.stableRefs.current} current, ${daemon.stableRefs.assigned} assigned | ask: ${daemon.ask.provider}/${daemon.ask.model} | video: ${daemon.video.encoder} -> ${daemon.video.outputDir}`,
  );
  return lines;
}

export function formatEyeStatusText(
  result: EyeStatusResult,
  options: EyeFormatOptions = {},
): string {
  const prose = proseFor(options);
  const lines: string[] = [];
  if (!result.running || result.daemon === null) {
    lines.push(`Eye daemon: not running | active daemons: ${result.activeDaemons}`);
    if (result.device !== null) lines.push(`Device: ${result.device.name} [${result.device.id}]`);
    lines.push(prose("Call bridge_connect, then eye_start to start the Eye daemon."));
    return lines.join("\n");
  }
  lines.push(
    `Eye daemon: running | device ${result.device?.name ?? result.daemon.deviceId}${result.device ? ` [${result.device.id}]` : ""} | active daemons: ${result.activeDaemons}`,
  );
  lines.push(...formatDaemonStatus(result.daemon));
  if (result.daemon.ocr.provider === "none") {
    lines.push(
      prose("  tip: no OCR provider is configured; eye_state/eye_clip still report accessibility text and frames."),
    );
  }
  return lines.join("\n");
}

export function formatEyeStartText(
  result: EyeStartResult,
  options: EyeFormatOptions = {},
): string {
  const prose = proseFor(options);
  const lines: string[] = [
    `Eye daemon ${result.alreadyRunning ? "already running" : "started"} for ${result.device.name} [${result.device.id}] | screenshots ${result.subscription.includeScreenshots ? "on" : "off"} at ${result.subscription.maxFps} fps | rev ${result.daemon.revision} | seq ${result.daemon.seq}`,
  ];
  if (result.state !== null) {
    lines.push(formatEyeStateText(result.state, result.device.name, options));
  } else {
    lines.push(prose("Waiting for the first snapshot; call eye_state after the phone screen updates."));
  }
  lines.push(...formatDaemonStatus(result.daemon));
  return lines.join("\n");
}

export function formatEyeStopText(result: EyeStopResult): string {
  const lines: string[] = [];
  if (result.stopped.length === 0) {
    lines.push(`Eye daemon was not running. Active daemons: ${result.activeDaemons}.`);
    return lines.join("\n");
  }
  for (const item of result.stopped) {
    lines.push(
      `Stopped Eye daemon for ${item.device.name} [${item.device.id}] | final rev ${item.final.revision} | seq ${item.final.seq} | events ${item.final.eventLog.entries} | frames ${item.final.frameRing.frames} | OCR cache ${item.final.ocr.cache.entries} entries (${item.final.ocr.cache.hits} hits, ${item.final.ocr.cache.misses} misses)`,
    );
  }
  lines.push(`Active daemons: ${result.activeDaemons}.`);
  return lines.join("\n");
}
