/**
 * phone_run: a bounded Maestro-like YAML subset executed over the existing
 * Agent Bridge Eye actions and state. Five command families only: open, tap,
 * type, wait, expect. The parser is hand-rolled (no YAML dependency) and every
 * action still passes the existing Bridge validation, capability gate,
 * sensitive-package guard, rate limit, and audit choke point.
 */

import { redactUrlToOrigin, validateLaunchPackage, validateOpenUrl } from "./action-policy.js";
import { BridgeError, bridgeErrorHint, toBridgeError, type BridgeErrorCode } from "./errors.js";
import type {
  EyeActInput,
  EyeActResult,
  EyeActToolResult,
  EyeNodeSummary,
  EyeState,
  EyeStateToolResult,
  EyeWatchOptions,
  EyeWatchToolResult,
} from "./eye-types.js";
import {
  BRIDGE_MAX_ACTION_COORDINATE,
  BRIDGE_MAX_ACTION_TEXT_BYTES,
  BRIDGE_REF_PATTERN,
} from "./protocol.js";
import { weakBridgeErrorHint, weakErrorMessage } from "./weak-surface.js";

export const PHONE_RUN_MAX_SCRIPT_BYTES = 32 * 1024;
export const PHONE_RUN_DEFAULT_MAX_STEPS = 50;
export const PHONE_RUN_MAX_STEPS = 50;
export const PHONE_RUN_DEFAULT_WAIT_TIMEOUT_MS = 5_000;
export const PHONE_RUN_MAX_WAIT_TIMEOUT_MS = 60_000;

const SCRIPT_COMMAND_HINT =
  "Supported command families: open (open, launchApp, openLink), tap (tapOn, tap), type (inputText, type), wait (wait, extendedWaitUntil), expect (expect, assertVisible, assertNotVisible). See the README for examples.";

const SCRIPT_FORMAT_HINT =
  'Use a YAML block list of steps, for example \'- tapOn: "Save"\' or \'- wait:\' followed by indented \'visible: "Done"\' and \'timeout: 5000\'. ' +
  SCRIPT_COMMAND_HINT;

export type PhoneRunCommandName = "open" | "tap" | "type" | "wait" | "expect";

export type PhoneRunOpenTarget =
  | { type: "launchApp"; package: string }
  | { type: "openUrl"; url: string };

export type PhoneRunTextMatch = "exact" | "contains";

export type PhoneRunTapTarget =
  | { type: "text"; text: string; match: PhoneRunTextMatch }
  | { type: "id"; id: string }
  | { type: "ref"; ref: string }
  | { type: "coords"; x: number; y: number }
  | { type: "percent"; xPercent: number; yPercent: number };

export type PhoneRunWaitTarget =
  | { type: "change" }
  | { type: "visible"; text: string; match: PhoneRunTextMatch }
  | { type: "notVisible"; text: string; match: PhoneRunTextMatch };

interface PhoneRunStepBase {
  /** 1-based step index in script order. */
  index: number;
  /** 1-based source line in the script. */
  line: number;
  /** Command family. */
  command: PhoneRunCommandName;
  /** Alias written in the script, for example tapOn. */
  alias: string;
}

export interface PhoneRunOpenStep extends PhoneRunStepBase {
  command: "open";
  target: PhoneRunOpenTarget;
}

export interface PhoneRunTapStep extends PhoneRunStepBase {
  command: "tap";
  target: PhoneRunTapTarget;
}

export interface PhoneRunTypeStep extends PhoneRunStepBase {
  command: "type";
  text: string;
}

export interface PhoneRunWaitStep extends PhoneRunStepBase {
  command: "wait";
  target: PhoneRunWaitTarget;
  timeoutMs: number;
}

export interface PhoneRunExpectStep extends PhoneRunStepBase {
  command: "expect";
  visible: boolean;
  text: string;
  match: PhoneRunTextMatch;
}

export type PhoneRunStep =
  | PhoneRunOpenStep
  | PhoneRunTapStep
  | PhoneRunTypeStep
  | PhoneRunWaitStep
  | PhoneRunExpectStep;

export interface PhoneRunPlan {
  appId?: string;
  steps: PhoneRunStep[];
}

export interface PhoneRunStepResult {
  index: number;
  command: PhoneRunCommandName;
  ok: boolean;
  detail: string;
}

export interface PhoneRunErrorInfo {
  code: string;
  message: string;
  hint: string;
  reason?: string;
  stepIndex?: number;
}

export interface PhoneRunStateSummary {
  revision: number;
  seq: number;
  app: { package: string; title: string | null };
  screen: { width: number; height: number };
  focused: string | null;
  interactiveCount: number;
  visibleTextCount: number;
  visibleText: string[];
  truncated: boolean;
}

export interface PhoneRunResult {
  ok: boolean;
  dryRun: boolean;
  stopOnFailure: boolean;
  steps: PhoneRunStepResult[];
  stepsRun: number;
  failedStep?: number;
  revision?: number;
  seq?: number;
  state?: PhoneRunStateSummary;
  error?: PhoneRunErrorInfo;
}

export interface PhoneRunExecuteOptions {
  script: string;
  device?: string;
  dryRun?: boolean;
  stopOnFailure?: boolean;
  maxSteps?: number;
  /** Translate only server-generated error prose for the weak phone_* profile. */
  weak?: boolean;
}

/** Minimal bridge surface used by phone_run; AgentBridge satisfies it. */
export interface PhoneRunBridge {
  eyeState(deviceRef?: string): EyeStateToolResult;
  eyeWatch(deviceRef?: string, options?: EyeWatchOptions): Promise<EyeWatchToolResult>;
  eyeAct(deviceRef: string | undefined, input: EyeActInput | Record<string, unknown>): Promise<EyeActToolResult>;
}

interface ParsedScalar {
  value: string;
  quoted: boolean;
}

interface PendingField {
  key: string;
  scalar: ParsedScalar;
  line: number;
}

interface PendingStep {
  line: number;
  indent: number;
  family: PhoneRunCommandName;
  alias: string;
  inline?: ParsedScalar;
  fields: PendingField[];
  fieldIndent: number | null;
}

interface StepOutcome {
  ok: boolean;
  detail: string;
  state?: EyeState;
  error?: BridgeError;
}

interface AliasEntry {
  family: PhoneRunCommandName;
  alias: string;
}

const COMMAND_ALIASES = new Map<string, AliasEntry>([
  ["open", { family: "open", alias: "open" }],
  ["launchapp", { family: "open", alias: "launchApp" }],
  ["openlink", { family: "open", alias: "openLink" }],
  ["tapon", { family: "tap", alias: "tapOn" }],
  ["tap", { family: "tap", alias: "tap" }],
  ["inputtext", { family: "type", alias: "inputText" }],
  ["type", { family: "type", alias: "type" }],
  ["wait", { family: "wait", alias: "wait" }],
  ["extendedwaituntil", { family: "wait", alias: "extendedWaitUntil" }],
  ["expect", { family: "expect", alias: "expect" }],
  ["assertvisible", { family: "expect", alias: "assertVisible" }],
  ["assertnotvisible", { family: "expect", alias: "assertNotVisible" }],
]);

function scriptError(line: number, message: string, hint: string = SCRIPT_FORMAT_HINT): BridgeError {
  return new BridgeError("invalid_argument", `phone_run script line ${line}: ${message}`, {
    reason: "invalid_script",
    hint,
  });
}

function globalScriptError(message: string, hint: string = SCRIPT_FORMAT_HINT): BridgeError {
  return new BridgeError("invalid_argument", `phone_run script: ${message}`, {
    reason: "invalid_script",
    hint,
  });
}

function withLineContext(error: unknown, line: number): BridgeError {
  if (error instanceof BridgeError) {
    return new BridgeError(error.code, `phone_run script line ${line}: ${error.message}`, {
      hint: error.hint ?? SCRIPT_FORMAT_HINT,
      ...(error.reason !== undefined ? { reason: error.reason } : {}),
      cause: error,
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return scriptError(line, message);
}

function quoteText(value: string, maxChars = 120): string {
  const clipped = value.length > maxChars ? `${value.slice(0, maxChars)}...` : value;
  return JSON.stringify(clipped);
}

function containsSuffix(match: PhoneRunTextMatch): string {
  return match === "contains" ? " (contains)" : "";
}

/** Remove a YAML comment starting with "#" outside single or double quotes. */
function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line.charAt(i);
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (line.charAt(i + 1) === "'") {
          i += 1;
          continue;
        }
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(line.charAt(i - 1)))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseScalar(raw: string, line: number, context: string): ParsedScalar {
  const text = raw.trim();
  if (text.length === 0) {
    throw scriptError(line, `${context} is missing a value`);
  }
  if (text.startsWith('"')) {
    if (text.length < 2 || !text.endsWith('"')) {
      throw scriptError(line, `unterminated double-quoted string for ${context}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw scriptError(line, `invalid double-quoted string for ${context}`);
    }
    if (typeof parsed !== "string") {
      throw scriptError(line, `invalid double-quoted string for ${context}`);
    }
    return { value: parsed, quoted: true };
  }
  if (text.startsWith("'")) {
    if (text.length < 2 || !text.endsWith("'")) {
      throw scriptError(line, `unterminated single-quoted string for ${context}`);
    }
    return { value: text.slice(1, -1).replace(/''/g, "'"), quoted: true };
  }
  if (text.startsWith("{") || text.startsWith("[")) {
    throw scriptError(
      line,
      `flow-style values are not supported for ${context}; use indented "field: value" lines`,
    );
  }
  return { value: text, quoted: false };
}

function rejectUnknownFields(
  alias: string,
  line: number,
  fieldMap: ReadonlyMap<string, ParsedScalar>,
  allowed: readonly string[],
): void {
  for (const key of fieldMap.keys()) {
    if (!allowed.includes(key)) {
      throw scriptError(line, `unknown field "${key}" for ${alias}; allowed: ${allowed.join(", ")}`);
    }
  }
}

function requireNonEmptyText(value: string, line: number, name: string): string {
  if (value.trim().length === 0) {
    throw scriptError(line, `${name} must not be empty`);
  }
  return value;
}

/**
 * A quoted value is always substring text (so `contains: "true"` searches for
 * the literal text "true"). An unquoted true/false toggles substring matching
 * for the step's text field instead.
 */
function parseContainsField(
  scalar: ParsedScalar,
  line: number,
): { kind: "mode"; match: PhoneRunTextMatch } | { kind: "text"; text: string } {
  if (!scalar.quoted && (scalar.value === "true" || scalar.value === "false")) {
    return { kind: "mode", match: scalar.value === "true" ? "contains" : "exact" };
  }
  return { kind: "text", text: requireNonEmptyText(scalar.value, line, "contains") };
}

function parseRefLike(value: string, line: number, name: string): string {
  if (value.length === 0 || value.length > 64 || !BRIDGE_REF_PATTERN.test(value)) {
    throw scriptError(line, `${name} must match ${BRIDGE_REF_PATTERN}`);
  }
  return value;
}

function parseCoordinate(value: string, line: number, name: string): number {
  if (!/^\d+$/.test(value)) {
    throw scriptError(line, `${name} must be an integer between 0 and ${BRIDGE_MAX_ACTION_COORDINATE}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > BRIDGE_MAX_ACTION_COORDINATE) {
    throw scriptError(line, `${name} must be an integer between 0 and ${BRIDGE_MAX_ACTION_COORDINATE}`);
  }
  return parsed;
}

function parsePoint(value: string, line: number): PhoneRunTapTarget {
  const parts = value.split(",").map((part) => part.trim());
  if (parts.length !== 2 || parts[0] === undefined || parts[1] === undefined) {
    throw scriptError(line, `point must be "x,y" or "x%,y%"`);
  }
  const rawX = parts[0];
  const rawY = parts[1];
  const xPercent = rawX.endsWith("%");
  const yPercent = rawY.endsWith("%");
  if (xPercent || yPercent) {
    if (!xPercent || !yPercent) {
      throw scriptError(line, `point must use either pixels or percentages for both coordinates`);
    }
    const parsePercent = (raw: string, name: string): number => {
      const numberText = raw.slice(0, -1).trim();
      if (!/^\d+(?:\.\d+)?$/.test(numberText)) {
        throw scriptError(line, `${name} percentage must be between 0 and 100`);
      }
      const parsed = Number(numberText);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
        throw scriptError(line, `${name} percentage must be between 0 and 100`);
      }
      return parsed;
    };
    return {
      type: "percent",
      xPercent: parsePercent(rawX, "point x"),
      yPercent: parsePercent(rawY, "point y"),
    };
  }
  return {
    type: "coords",
    x: parseCoordinate(rawX, line, "point x"),
    y: parseCoordinate(rawY, line, "point y"),
  };
}

function parseTimeout(value: string, line: number, name: string): number {
  if (!/^\d+$/.test(value)) {
    throw scriptError(line, `${name} must be an integer between 0 and ${PHONE_RUN_MAX_WAIT_TIMEOUT_MS}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > PHONE_RUN_MAX_WAIT_TIMEOUT_MS) {
    throw scriptError(line, `${name} must be an integer between 0 and ${PHONE_RUN_MAX_WAIT_TIMEOUT_MS}`);
  }
  return parsed;
}

function parseOpenTarget(
  pending: PendingStep,
  line: number,
  fieldMap: ReadonlyMap<string, ParsedScalar>,
  appId: string | undefined,
): PhoneRunOpenTarget {
  const { alias } = pending;
  let packageName: string | undefined;
  let url: string | undefined;
  if (pending.inline !== undefined) {
    const value = pending.inline.value;
    if (alias === "launchApp") {
      packageName = value;
    } else if (alias === "openLink") {
      url = value;
    } else if (/^https?:\/\//i.test(value)) {
      url = value;
    } else if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) {
      throw scriptError(
        line,
        "open URL must use http or https; use package for an app",
        'Use openLink or url: for an http/https URL, or package: for a dotted Android package.',
      );
    } else {
      packageName = value;
    }
  }
  if (alias === "launchApp") {
    rejectUnknownFields(alias, line, fieldMap, ["package"]);
    const field = fieldMap.get("package");
    if (field !== undefined) packageName = field.value;
  } else if (alias === "openLink") {
    rejectUnknownFields(alias, line, fieldMap, ["url"]);
    const field = fieldMap.get("url");
    if (field !== undefined) url = field.value;
  } else {
    rejectUnknownFields(alias, line, fieldMap, ["package", "url"]);
    const pkg = fieldMap.get("package");
    if (pkg !== undefined) packageName = pkg.value;
    const link = fieldMap.get("url");
    if (link !== undefined) url = link.value;
  }
  if (alias === "launchApp" && packageName === undefined && fieldMap.size === 0 && appId !== undefined) {
    packageName = appId;
  }
  if (alias === "launchApp" && packageName === undefined) {
    throw scriptError(
      line,
      "launchApp requires a package or appId: set package, pass a scalar package, or add an appId: header",
      'Add a package such as "- launchApp: com.example.app", a package: field, or an appId: header.',
    );
  }
  if (packageName !== undefined && url !== undefined) {
    throw scriptError(line, "open accepts package or url, not both");
  }
  if (packageName === undefined && url === undefined) {
    throw scriptError(
      line,
      "open requires package or url",
      'Use "- open: com.example.app", "package: com.example.app", or "url: https://example.com".',
    );
  }
  if (packageName !== undefined) {
    try {
      return { type: "launchApp", package: validateLaunchPackage(packageName) };
    } catch (error) {
      throw withLineContext(error, line);
    }
  }
  if (url === undefined) {
    throw scriptError(line, "open requires package or url");
  }
  try {
    return { type: "openUrl", url: validateOpenUrl(url) };
  } catch (error) {
    throw withLineContext(error, line);
  }
}

function parseTapTarget(
  pending: PendingStep,
  line: number,
  fieldMap: ReadonlyMap<string, ParsedScalar>,
): PhoneRunTapTarget {
  const { alias } = pending;
  rejectUnknownFields(alias, line, fieldMap, ["text", "id", "ref", "x", "y", "point", "contains"]);
  let target: PhoneRunTapTarget | undefined;
  const setTarget = (next: PhoneRunTapTarget): void => {
    if (target !== undefined) {
      throw scriptError(line, `${alias} accepts only one target (text, id, ref, x and y, or point)`);
    }
    target = next;
  };
  if (pending.inline !== undefined) {
    setTarget({
      type: "text",
      text: requireNonEmptyText(pending.inline.value, line, `${alias} text`),
      match: "exact",
    });
  }
  const textField = fieldMap.get("text");
  if (textField !== undefined) {
    setTarget({ type: "text", text: requireNonEmptyText(textField.value, line, "text"), match: "exact" });
  }
  const idField = fieldMap.get("id");
  if (idField !== undefined) {
    setTarget({ type: "id", id: parseRefLike(idField.value, line, "id") });
  }
  const refField = fieldMap.get("ref");
  if (refField !== undefined) {
    setTarget({ type: "ref", ref: parseRefLike(refField.value, line, "ref") });
  }
  const xField = fieldMap.get("x");
  const yField = fieldMap.get("y");
  if (xField !== undefined || yField !== undefined) {
    if (xField === undefined || yField === undefined) {
      throw scriptError(line, `${alias} requires both x and y coordinates`);
    }
    setTarget({
      type: "coords",
      x: parseCoordinate(xField.value, line, "x"),
      y: parseCoordinate(yField.value, line, "y"),
    });
  }
  const pointField = fieldMap.get("point");
  if (pointField !== undefined) {
    setTarget(parsePoint(pointField.value, line));
  }
  const containsField = fieldMap.get("contains");
  if (containsField !== undefined) {
    const parsed = parseContainsField(containsField, line);
    if (parsed.kind === "text") {
      setTarget({ type: "text", text: parsed.text, match: "contains" });
    } else if (target === undefined) {
      throw scriptError(
        line,
        `${alias} contains: ${parsed.match === "contains" ? "true" : "false"} requires text: or a contains text value`,
        'Use "text: \\"Delete\\"" with "contains: true", or "contains: \\"Delete\\"".',
      );
    } else if (target.type !== "text") {
      throw scriptError(line, `${alias} contains applies only to a text target`);
    } else {
      target = { ...target, match: parsed.match };
    }
  }
  if (target === undefined) {
    throw scriptError(
      line,
      `${alias} requires one of text, id, ref, x and y, or point (contains: adds substring text matching)`,
      'Use "- tapOn: \\"Save\\"" for exact text, or fields text, contains, id, ref, x and y, or point.',
    );
  }
  return target;
}

function parseTypeText(pending: PendingStep, line: number, fieldMap: ReadonlyMap<string, ParsedScalar>): string {
  const { alias } = pending;
  rejectUnknownFields(alias, line, fieldMap, ["text"]);
  let textValue: string | undefined;
  if (pending.inline !== undefined) textValue = pending.inline.value;
  const textField = fieldMap.get("text");
  if (textField !== undefined) textValue = textField.value;
  if (textValue === undefined) {
    throw scriptError(line, `${alias} requires text`, 'Use "- inputText: \\"hello\\"" or a text: field.');
  }
  if (textValue.length === 0) {
    throw scriptError(line, `${alias} text must not be empty`);
  }
  if (Buffer.byteLength(textValue, "utf8") > BRIDGE_MAX_ACTION_TEXT_BYTES) {
    throw scriptError(line, `${alias} text exceeds ${BRIDGE_MAX_ACTION_TEXT_BYTES} bytes UTF-8`);
  }
  return textValue;
}

function parseWaitStep(
  pending: PendingStep,
  line: number,
  fieldMap: ReadonlyMap<string, ParsedScalar>,
): { target: PhoneRunWaitTarget; timeoutMs: number } {
  const { alias } = pending;
  rejectUnknownFields(alias, line, fieldMap, ["visible", "notVisible", "timeout", "timeoutMs", "contains"]);
  let target: PhoneRunWaitTarget = { type: "change" };
  let timeoutMs = PHONE_RUN_DEFAULT_WAIT_TIMEOUT_MS;
  let inlineTimeout = false;
  if (pending.inline !== undefined) {
    if (!pending.inline.quoted && /^\d+$/.test(pending.inline.value)) {
      timeoutMs = parseTimeout(pending.inline.value, line, "timeout");
      inlineTimeout = true;
    } else {
      target = {
        type: "visible",
        text: requireNonEmptyText(pending.inline.value, line, "wait text"),
        match: "exact",
      };
    }
  }
  const visibleField = fieldMap.get("visible");
  const notVisibleField = fieldMap.get("notVisible");
  if (visibleField !== undefined && notVisibleField !== undefined) {
    throw scriptError(line, `${alias} accepts visible or notVisible, not both`);
  }
  if (visibleField !== undefined) {
    target = { type: "visible", text: requireNonEmptyText(visibleField.value, line, "visible"), match: "exact" };
  } else if (notVisibleField !== undefined) {
    target = {
      type: "notVisible",
      text: requireNonEmptyText(notVisibleField.value, line, "notVisible"),
      match: "exact",
    };
  }
  const containsField = fieldMap.get("contains");
  if (containsField !== undefined) {
    const parsed = parseContainsField(containsField, line);
    if (parsed.kind === "text") {
      if (visibleField !== undefined || notVisibleField !== undefined) {
        throw scriptError(line, `${alias} accepts only one of visible, notVisible, or contains`);
      }
      target = { type: "visible", text: parsed.text, match: "contains" };
    } else if (target.type === "change") {
      throw scriptError(
        line,
        `${alias} contains: ${parsed.match === "contains" ? "true" : "false"} requires visible, notVisible, or a contains text value`,
        'Use "visible: \\"Done\\"" with "contains: true", or "contains: \\"Done\\"".',
      );
    } else {
      target = { ...target, match: parsed.match };
    }
  }
  const timeoutField = fieldMap.get("timeout");
  const timeoutMsField = fieldMap.get("timeoutMs");
  if (timeoutField !== undefined && timeoutMsField !== undefined) {
    throw scriptError(line, `${alias} accepts timeout or timeoutMs, not both`);
  }
  if (inlineTimeout && (timeoutField !== undefined || timeoutMsField !== undefined)) {
    throw scriptError(line, `${alias} gives the timeout twice`);
  }
  if (timeoutField !== undefined) timeoutMs = parseTimeout(timeoutField.value, line, "timeout");
  if (timeoutMsField !== undefined) timeoutMs = parseTimeout(timeoutMsField.value, line, "timeoutMs");
  return { target, timeoutMs };
}

function parseExpectStep(
  pending: PendingStep,
  line: number,
  fieldMap: ReadonlyMap<string, ParsedScalar>,
): { visible: boolean; text: string; match: PhoneRunTextMatch } {
  const { alias } = pending;
  rejectUnknownFields(alias, line, fieldMap, ["visible", "notVisible", "text", "contains"]);
  let visible: boolean | undefined;
  let textValue: string | undefined;
  let match: PhoneRunTextMatch = "exact";
  if (pending.inline !== undefined) {
    textValue = pending.inline.value;
    visible = alias !== "assertNotVisible";
  }
  const visibleField = fieldMap.get("visible");
  const notVisibleField = fieldMap.get("notVisible");
  const textField = fieldMap.get("text");
  if (visibleField !== undefined && alias === "assertNotVisible") {
    throw scriptError(line, "assertNotVisible cannot use visible; use notVisible or text");
  }
  if (notVisibleField !== undefined && alias === "assertVisible") {
    throw scriptError(line, "assertVisible cannot use notVisible; use visible or text");
  }
  const sources = [visibleField, notVisibleField, textField].filter((entry) => entry !== undefined);
  if (sources.length > 1) {
    throw scriptError(line, `${alias} accepts only one of visible, notVisible, or text`);
  }
  if (visibleField !== undefined) {
    visible = true;
    textValue = visibleField.value;
  } else if (notVisibleField !== undefined) {
    visible = false;
    textValue = notVisibleField.value;
  } else if (textField !== undefined) {
    textValue = textField.value;
    visible = alias !== "assertNotVisible";
  }
  const containsField = fieldMap.get("contains");
  if (containsField !== undefined) {
    const parsed = parseContainsField(containsField, line);
    if (parsed.kind === "text") {
      if (sources.length > 0) {
        throw scriptError(line, `${alias} accepts only one of visible, notVisible, or text, or contains`);
      }
      textValue = parsed.text;
      visible = alias !== "assertNotVisible";
      match = "contains";
    } else if (visible === undefined || textValue === undefined) {
      throw scriptError(
        line,
        `${alias} contains: ${parsed.match === "contains" ? "true" : "false"} requires visible, notVisible, text, or a contains text value`,
        'Use "- assertVisible: \\"Done\\"" with "contains: true", or "- assertVisible:" with "contains: \\"Done\\"".',
      );
    } else {
      match = parsed.match;
    }
  }
  if (visible === undefined || textValue === undefined) {
    throw scriptError(
      line,
      `${alias} requires visible, notVisible, or text`,
      'Use "- assertVisible: \\"Done\\"", "- assertNotVisible: \\"Error\\"", or "- expect:" with visible/notVisible.',
    );
  }
  return { visible, text: requireNonEmptyText(textValue, line, alias), match };
}

function finalizeStep(pending: PendingStep, appId: string | undefined, stepIndex: number): PhoneRunStep {
  const line = pending.line;
  const fieldMap = new Map<string, ParsedScalar>();
  for (const field of pending.fields) {
    if (fieldMap.has(field.key)) {
      throw scriptError(field.line, `duplicate field "${field.key}" in ${pending.alias}`);
    }
    fieldMap.set(field.key, field.scalar);
  }
  if (pending.inline !== undefined && pending.fields.length > 0) {
    throw scriptError(line, `${pending.alias} mixes an inline value with nested fields`);
  }
  const base = { index: stepIndex, line, alias: pending.alias };
  if (pending.family === "open") {
    return { ...base, command: "open", target: parseOpenTarget(pending, line, fieldMap, appId) };
  }
  if (pending.family === "tap") {
    return { ...base, command: "tap", target: parseTapTarget(pending, line, fieldMap) };
  }
  if (pending.family === "type") {
    return { ...base, command: "type", text: parseTypeText(pending, line, fieldMap) };
  }
  if (pending.family === "wait") {
    const wait = parseWaitStep(pending, line, fieldMap);
    return { ...base, command: "wait", target: wait.target, timeoutMs: wait.timeoutMs };
  }
  const expect = parseExpectStep(pending, line, fieldMap);
  return { ...base, command: "expect", visible: expect.visible, text: expect.text, match: expect.match };
}

export function parsePhoneRunScript(script: string, options: { maxSteps?: number } = {}): PhoneRunPlan {
  if (typeof script !== "string") {
    throw new BridgeError("invalid_argument", "script must be a string", {
      hint: "Pass the YAML script as the script string.",
    });
  }
  const maxSteps = options.maxSteps ?? PHONE_RUN_DEFAULT_MAX_STEPS;
  if (
    typeof maxSteps !== "number" ||
    !Number.isSafeInteger(maxSteps) ||
    maxSteps < 1 ||
    maxSteps > PHONE_RUN_MAX_STEPS
  ) {
    throw new BridgeError(
      "invalid_argument",
      `maxSteps must be an integer between 1 and ${PHONE_RUN_MAX_STEPS}`,
      { hint: "Use a smaller script or split it into separate phone_run calls." },
    );
  }
  const normalized = script.replace(/^\uFEFF/, "");
  if (Buffer.byteLength(normalized, "utf8") > PHONE_RUN_MAX_SCRIPT_BYTES) {
    throw new BridgeError(
      "invalid_argument",
      `phone_run script exceeds ${PHONE_RUN_MAX_SCRIPT_BYTES} bytes UTF-8`,
      { hint: "Shorten the script or split it into separate phone_run calls." },
    );
  }
  const lines = normalized.split(/\r?\n/);
  let appId: string | undefined;
  let pending: PendingStep | null = null;
  let stepsStarted = false;
  const steps: PhoneRunStep[] = [];

  const finalizePending = (): void => {
    if (pending === null) return;
    const current = pending;
    pending = null;
    steps.push(finalizeStep(current, appId, steps.length + 1));
  };

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const rawLine = lines[index] ?? "";
    if (rawLine.includes("\t")) {
      throw scriptError(lineNumber, "tabs are not supported; use spaces for indentation");
    }
    const stripped = stripComment(rawLine).replace(/[ ]+$/g, "");
    if (stripped.trim().length === 0) continue;
    const listMatch = /^([ ]*)-(?:[ ]+(.*))?$/.exec(stripped);
    if (listMatch !== null) {
      finalizePending();
      stepsStarted = true;
      const indent = (listMatch[1] ?? "").length;
      const rest = (listMatch[2] ?? "").trim();
      if (rest.length === 0) {
        throw scriptError(lineNumber, "empty step; expected a command");
      }
      const commandMatch = /^([A-Za-z][A-Za-z0-9_]*)(?:[ ]*:[ ]*(.*))?$/.exec(rest);
      if (commandMatch === null) {
        throw scriptError(lineNumber, `could not parse step "${rest.slice(0, 60)}"`);
      }
      const rawCommand = commandMatch[1] ?? "";
      const aliasEntry = COMMAND_ALIASES.get(rawCommand.toLowerCase());
      if (aliasEntry === undefined) {
        throw scriptError(lineNumber, `unknown command "${rawCommand}"`, SCRIPT_COMMAND_HINT);
      }
      const inlineText = commandMatch[2];
      let inline: ParsedScalar | undefined;
      if (inlineText !== undefined && inlineText.trim().length > 0) {
        inline = parseScalar(inlineText, lineNumber, `value for ${aliasEntry.alias}`);
      }
      pending = {
        line: lineNumber,
        indent,
        family: aliasEntry.family,
        alias: aliasEntry.alias,
        ...(inline !== undefined ? { inline } : {}),
        fields: [],
        fieldIndent: null,
      };
      continue;
    }
    if (pending !== null) {
      const current = pending;
      const leading = (/^([ ]*)/.exec(stripped)?.[1] ?? "").length;
      if (leading <= current.indent) {
        throw scriptError(
          lineNumber,
          `unexpected line; expected an indented field for ${current.alias} or a new "- " step`,
        );
      }
      const trimmed = stripped.trim();
      const fieldMatch = /^([A-Za-z][A-Za-z0-9_]*)[ ]*:[ ]*(.*)$/.exec(trimmed);
      if (fieldMatch === null) {
        throw scriptError(lineNumber, `expected "field: value" inside ${current.alias}`);
      }
      if (current.inline !== undefined) {
        throw scriptError(lineNumber, `${current.alias} mixes an inline value with nested fields`);
      }
      if (current.fieldIndent === null) current.fieldIndent = leading;
      else if (current.fieldIndent !== leading) {
        throw scriptError(lineNumber, `inconsistent indentation in ${current.alias}`);
      }
      const key = fieldMatch[1] ?? "";
      const valueText = fieldMatch[2] ?? "";
      if (valueText.trim().length === 0) {
        throw scriptError(
          lineNumber,
          `field "${key}" in ${current.alias} is missing a value (nested maps are not supported)`,
        );
      }
      current.fields.push({
        key,
        scalar: parseScalar(valueText, lineNumber, `field "${key}"`),
        line: lineNumber,
      });
      continue;
    }
    const trimmed = stripped.trim();
    if (trimmed === "---") continue;
    const headerMatch = /^([A-Za-z][A-Za-z0-9_]*)[ ]*:[ ]*(.*)$/.exec(trimmed);
    if (headerMatch === null || headerMatch[1] !== "appId") {
      throw scriptError(
        lineNumber,
        'expected appId or a step list (for example \'- tapOn: "Save"\')',
      );
    }
    if (stepsStarted || steps.length > 0) {
      throw scriptError(lineNumber, "appId must come before the step list");
    }
    if (appId !== undefined) {
      throw scriptError(lineNumber, "duplicate appId header");
    }
    const valueText = headerMatch[2] ?? "";
    if (valueText.trim().length === 0) {
      throw scriptError(lineNumber, "appId is missing a value");
    }
    const scalar = parseScalar(valueText, lineNumber, "appId");
    try {
      appId = validateLaunchPackage(scalar.value, "appId");
    } catch (error) {
      throw withLineContext(error, lineNumber);
    }
  }
  finalizePending();
  if (steps.length === 0) {
    throw globalScriptError("contains no steps");
  }
  if (steps.length > maxSteps) {
    throw new BridgeError(
      "invalid_argument",
      `phone_run script has ${steps.length} steps, above maxSteps ${maxSteps}`,
      {
        reason: "invalid_script",
        hint: `Shorten the script or pass a larger maxSteps (up to ${PHONE_RUN_MAX_STEPS}).`,
      },
    );
  }
  return { ...(appId !== undefined ? { appId } : {}), steps };
}

function describeStep(step: PhoneRunStep): string {
  if (step.command === "open") {
    if (step.target.type === "launchApp") return `launchApp ${step.target.package}`;
    return `openUrl ${redactUrlToOrigin(step.target.url)} (path/query redacted)`;
  }
  if (step.command === "tap") {
    const target = step.target;
    if (target.type === "text") return `tap text ${quoteText(target.text)}${containsSuffix(target.match)}`;
    if (target.type === "id") return `tap id ${target.id}`;
    if (target.type === "ref") return `tap ref ${target.ref}`;
    if (target.type === "coords") return `tap at ${target.x},${target.y}`;
    return `tap at ${target.xPercent}%,${target.yPercent}%`;
  }
  if (step.command === "type") {
    return `type ${Buffer.byteLength(step.text, "utf8")} byte(s) into focused field (text redacted)`;
  }
  if (step.command === "wait") {
    if (step.target.type === "change") return `wait for change (timeout ${step.timeoutMs} ms)`;
    return `wait ${step.target.type} ${quoteText(step.target.text)}${containsSuffix(step.target.match)} (timeout ${step.timeoutMs} ms)`;
  }
  return `expect ${step.visible ? "visible" : "notVisible"} ${quoteText(step.text)}${containsSuffix(step.match)}`;
}

function settleSummary(result: EyeActResult): string {
  return `settled=${result.settled ? "yes" : "no"} changed=${result.changed ? "yes" : "no"} rev=${result.revision}`;
}

function textMatches(entry: string, text: string, match: PhoneRunTextMatch): boolean {
  return match === "exact" ? entry === text : entry.includes(text);
}

/** Distinct visible texts that match; duplicate identical entries count once. */
function matchVisibleTexts(state: EyeState, text: string, match: PhoneRunTextMatch): string[] {
  const candidates = new Set<string>();
  for (const entry of state.visibleText) {
    if (textMatches(entry, text, match)) candidates.add(entry);
  }
  return [...candidates];
}

function interactiveNodeMatches(node: EyeNodeSummary, text: string, match: PhoneRunTextMatch): boolean {
  return [node.label, node.text].some(
    (candidate) => candidate !== undefined && textMatches(candidate, text, match),
  );
}

function matchInteractiveNodes(state: EyeState, text: string, match: PhoneRunTextMatch): EyeNodeSummary[] {
  const seen = new Set<string>();
  const matches: EyeNodeSummary[] = [];
  for (const node of state.interactive) {
    if (!interactiveNodeMatches(node, text, match) || seen.has(node.ref)) continue;
    seen.add(node.ref);
    matches.push(node);
  }
  return matches;
}

function candidateTexts(candidates: readonly string[]): string {
  return candidates.map((entry) => quoteText(entry)).join(", ");
}

function candidateNodes(nodes: readonly EyeNodeSummary[]): string {
  return nodes
    .map((node) => {
      const label = node.label ?? node.text ?? "(unlabeled)";
      return `${quoteText(label)} (${node.ref})`;
    })
    .join(", ");
}

function summarizeState(state: EyeState): PhoneRunStateSummary {
  return {
    revision: state.revision,
    seq: state.seq,
    app: { package: state.app.package, title: state.app.title },
    screen: { width: state.screen.width, height: state.screen.height },
    focused: state.focused?.ref ?? null,
    interactiveCount: state.interactive.length,
    visibleTextCount: state.visibleText.length,
    visibleText: state.visibleText.slice(0, 25),
    truncated: state.truncated,
  };
}

function errorInfo(error: unknown, weak: boolean, stepIndex?: number): PhoneRunErrorInfo {
  const mapped = toBridgeError(error, "action_failed");
  const info: PhoneRunErrorInfo = {
    code: mapped.code,
    message: weak ? weakErrorMessage(mapped) : mapped.message,
    hint: weak ? weakBridgeErrorHint(mapped) : bridgeErrorHint(mapped),
  };
  if (mapped.reason !== undefined) info.reason = mapped.reason;
  if (stepIndex !== undefined) info.stepIndex = stepIndex;
  return info;
}

function stepFailure(
  code: BridgeErrorCode,
  message: string,
  hint: string,
  reason: string,
  state: EyeState,
  detail: string,
): StepOutcome {
  return {
    ok: false,
    detail,
    state,
    error: new BridgeError(code, message, { reason, hint }),
  };
}

async function executeOpen(
  bridge: PhoneRunBridge,
  device: string | undefined,
  step: PhoneRunOpenStep,
): Promise<StepOutcome> {
  const input: EyeActInput =
    step.target.type === "launchApp"
      ? { action: "launchApp", package: step.target.package }
      : { action: "openUrl", url: step.target.url };
  const result = await bridge.eyeAct(device, input);
  return { ok: true, detail: `${describeStep(step)} | ${settleSummary(result)}`, state: result.state };
}

async function executeTap(
  bridge: PhoneRunBridge,
  device: string | undefined,
  step: PhoneRunTapStep,
  state: EyeState,
): Promise<StepOutcome> {
  const target = step.target;
  let input: EyeActInput;
  let detailPrefix: string;
  if (target.type === "text") {
    const matchLabel = target.match;
    const nodes = matchInteractiveNodes(state, target.text, matchLabel);
    if (nodes.length === 0) {
      const visible = matchVisibleTexts(state, target.text, matchLabel).length > 0;
      const containsHint = matchLabel === "exact" ? " Use contains: if a substring match is intended." : "";
      return stepFailure(
        "action_failed",
        `no interactive node matches text ${quoteText(target.text)} (${matchLabel} match)`,
        visible
          ? `Text ${quoteText(target.text)} is visible but not on an interactive node. Call eye_state to inspect refs, or tap by coordinates or ref.${containsHint}`
          : `No interactive node matches text ${quoteText(target.text)}. Call eye_state to inspect the current screen, or wait for the text with extendedWaitUntil first.${containsHint}`,
        "target_not_found",
        state,
        `${describeStep(step)} | failed: no interactive node matched`,
      );
    }
    if (nodes.length > 1) {
      return stepFailure(
        "action_failed",
        `multiple interactive nodes match text ${quoteText(target.text)} (${matchLabel}): ${candidateNodes(nodes)}`,
        `Several interactive nodes match text ${quoteText(target.text)}. Call eye_state to inspect refs and tap by ref or id, or use a more specific text or coordinates.`,
        "ambiguous_target",
        state,
        `${describeStep(step)} | failed: ${nodes.length} interactive nodes matched`,
      );
    }
    const node = nodes[0];
    if (node === undefined) {
      throw new BridgeError("internal_error", "matched interactive node list was empty");
    }
    input = { action: "tap", ref: node.ref };
    detailPrefix = `tap text ${quoteText(target.text)}${containsSuffix(target.match)} -> ${node.ref}`;
  } else if (target.type === "id") {
    const node = state.interactive.find((entry) => entry.ref === target.id || entry.phoneRef === target.id);
    if (node === undefined) {
      return stepFailure(
        "action_failed",
        `no interactive node has ref or id ${quoteText(target.id)}`,
        "Call eye_state to inspect the current interactive refs, then retry tapOn with a current ref or id.",
        "target_not_found",
        state,
        `${describeStep(step)} | failed: no interactive node matched`,
      );
    }
    input = { action: "tap", ref: node.ref };
    detailPrefix = `tap id ${target.id} -> ${node.ref}`;
  } else if (target.type === "ref") {
    input = { action: "tap", ref: target.ref };
    detailPrefix = `tap ref ${target.ref}`;
  } else if (target.type === "coords") {
    input = { action: "tap", x: target.x, y: target.y };
    detailPrefix = `tap at ${target.x},${target.y}`;
  } else {
    const x = Math.round((target.xPercent / 100) * state.screen.width);
    const y = Math.round((target.yPercent / 100) * state.screen.height);
    input = { action: "tap", x, y };
    detailPrefix = `tap at ${x},${y}`;
  }
  const result = await bridge.eyeAct(device, input);
  return { ok: true, detail: `${detailPrefix} | ${settleSummary(result)}`, state: result.state };
}

async function executeType(
  bridge: PhoneRunBridge,
  device: string | undefined,
  step: PhoneRunTypeStep,
): Promise<StepOutcome> {
  const result = await bridge.eyeAct(device, { action: "type", text: step.text });
  return { ok: true, detail: `${describeStep(step)} | ${settleSummary(result)}`, state: result.state };
}

type WaitTargetState =
  | { status: "satisfied" }
  | { status: "pending"; candidates: string[] }
  | { status: "ambiguous"; candidates: string[] };

type StepAttempt = { outcome: StepOutcome } | { error: unknown };

/** Only tap steps that resolve a node by text, id, or ref can hit a stale ref. */
function isRefTargetTap(step: PhoneRunStep): boolean {
  if (step.command !== "tap") return false;
  return step.target.type === "text" || step.target.type === "id" || step.target.type === "ref";
}

/**
 * True only for a stale_ref that explicitly proves the action was refused and
 * not executed: a local pre-send ref resolution/cache validation error (code
 * stale_ref), or a phone action.result refusal with code stale_ref
 * (action_failed with reason stale_ref). Session-level phone error frames
 * (details.remoteCode) are not tied to an action result, and timeouts or
 * unknown results never match.
 */
function isRefusedStaleRefError(error: unknown): boolean {
  const mapped = toBridgeError(error, "action_failed");
  if (mapped.code === "stale_ref") {
    return mapped.details?.remoteCode === undefined;
  }
  if (mapped.code === "action_failed") {
    if (mapped.reason === "stale_ref") return true;
    return mapped.details?.code === "stale_ref";
  }
  return false;
}

function isStaleRefFailure(step: PhoneRunStep, attempt: StepAttempt): boolean {
  if (!isRefTargetTap(step)) return false;
  if ("error" in attempt) return isRefusedStaleRefError(attempt.error);
  return !attempt.outcome.ok && attempt.outcome.error !== undefined && isRefusedStaleRefError(attempt.outcome.error);
}

async function attemptStep(
  bridge: PhoneRunBridge,
  device: string | undefined,
  step: PhoneRunStep,
  state: EyeState,
): Promise<StepAttempt> {
  try {
    return { outcome: await executeStep(bridge, device, step, state) };
  } catch (error) {
    return { error };
  }
}

function evaluateWaitTarget(state: EyeState, target: PhoneRunWaitTarget): WaitTargetState {
  if (target.type === "change") return { status: "pending", candidates: [] };
  const matches = matchVisibleTexts(state, target.text, target.match);
  if (target.type === "visible") {
    if (matches.length === 1) return { status: "satisfied" };
    if (matches.length > 1) return { status: "ambiguous", candidates: matches };
    return { status: "pending", candidates: matches };
  }
  if (matches.length === 0) return { status: "satisfied" };
  return { status: "pending", candidates: matches };
}

async function executeWait(
  bridge: PhoneRunBridge,
  device: string | undefined,
  step: PhoneRunWaitStep,
  state: EyeState,
): Promise<StepOutcome> {
  const target = step.target;
  const timeoutMs = step.timeoutMs;
  let current = state;
  if (target.type === "change") {
    const watch = await bridge.eyeWatch(device, { sinceRevision: current.revision, timeoutMs });
    current = watch.state;
    if (watch.changed) {
      return {
        ok: true,
        detail: `wait for change | changed at rev ${watch.revision}`,
        state: current,
      };
    }
    return stepFailure(
      "timeout",
      `wait timed out after ${timeoutMs} ms with no UI change`,
      `No UI change was observed within ${timeoutMs} ms. Call eye_state to inspect the current screen, or raise timeout (max ${PHONE_RUN_MAX_WAIT_TIMEOUT_MS} ms).`,
      "wait_timeout",
      current,
      `wait for change (timeout ${timeoutMs} ms) | timed out`,
    );
  }
  const ambiguousFailure = (matches: readonly string[]): StepOutcome =>
    stepFailure(
      "action_failed",
      `wait ${target.type} ${quoteText(target.text)} (${target.match} match) matches multiple visible texts: ${candidateTexts(matches)}`,
      `Several visible texts match ${quoteText(target.text)}. Use a more specific text or an exact value; contains: matches every text that includes it.`,
      "ambiguous_target",
      current,
      `${describeStep(step)} | failed: ${matches.length} visible texts matched`,
    );
  const initial = evaluateWaitTarget(current, target);
  if (initial.status === "ambiguous") return ambiguousFailure(initial.candidates);
  if (initial.status === "satisfied") {
    return {
      ok: true,
      detail: `wait ${target.type} ${quoteText(target.text)}${containsSuffix(target.match)} | already ${target.type === "visible" ? "visible" : "not visible"} at rev ${current.revision}`,
      state: current,
    };
  }
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const previousRevision = current.revision;
    const watch = await bridge.eyeWatch(device, { sinceRevision: previousRevision, timeoutMs: remaining });
    current = watch.state;
    const next = evaluateWaitTarget(current, target);
    if (next.status === "ambiguous") return ambiguousFailure(next.candidates);
    if (next.status === "satisfied") {
      return {
        ok: true,
        detail: `wait ${target.type} ${quoteText(target.text)}${containsSuffix(target.match)} | observed at rev ${current.revision}`,
        state: current,
      };
    }
    if (!watch.changed || watch.timedOut) break;
    // The deadline bounds the wait; only a watch result that does not advance the revision ends it early.
    if (current.revision <= previousRevision) break;
  }
  const error =
    target.type === "visible"
      ? new BridgeError(
          "timeout",
          `wait timed out after ${timeoutMs} ms waiting for text ${quoteText(target.text)} (${target.match} match)`,
          {
            reason: "wait_timeout",
            hint: `Text ${quoteText(target.text)} did not become visible within ${timeoutMs} ms. Call eye_state to inspect the current screen, or increase timeout (max ${PHONE_RUN_MAX_WAIT_TIMEOUT_MS} ms).${target.match === "exact" ? " Use contains: if a substring match is intended." : ""}`,
          },
        )
      : new BridgeError(
          "timeout",
          `wait timed out after ${timeoutMs} ms waiting for text ${quoteText(target.text)} to disappear (${target.match} match)`,
          {
            reason: "wait_timeout",
            hint: `Text ${quoteText(target.text)} was still visible after ${timeoutMs} ms. Dismiss or navigate away first, or increase timeout (max ${PHONE_RUN_MAX_WAIT_TIMEOUT_MS} ms).`,
          },
        );
  return {
    ok: false,
    detail: `wait ${target.type} ${quoteText(target.text)}${containsSuffix(target.match)} (timeout ${timeoutMs} ms) | timed out`,
    state: current,
    error,
  };
}

function executeExpect(step: PhoneRunExpectStep, state: EyeState): StepOutcome {
  const matches = matchVisibleTexts(state, step.text, step.match);
  if (step.visible) {
    if (matches.length === 1) {
      return {
        ok: true,
        detail: `expect visible ${quoteText(step.text)}${containsSuffix(step.match)} | matched at rev ${state.revision}`,
        state,
      };
    }
    if (matches.length > 1) {
      return stepFailure(
        "action_failed",
        `text ${quoteText(step.text)} (${step.match} match) matches multiple visible texts: ${candidateTexts(matches)}`,
        `Several visible texts match ${quoteText(step.text)}. Use a more specific text or an exact value; contains: matches every text that includes it.`,
        "ambiguous_target",
        state,
        `expect visible ${quoteText(step.text)}${containsSuffix(step.match)} | failed: ${matches.length} visible texts matched`,
      );
    }
    return stepFailure(
      "action_failed",
      `text ${quoteText(step.text)} is not visible (${step.match} match)`,
      `Text ${quoteText(step.text)} is not visible in the latest state (${step.match} match). Call eye_state to inspect visible text, or use extendedWaitUntil visible before asserting.${step.match === "exact" ? " Use contains: if a substring match is intended." : ""}`,
      "expect_failed",
      state,
      `expect visible ${quoteText(step.text)}${containsSuffix(step.match)} | not visible at rev ${state.revision}`,
    );
  }
  if (matches.length === 0) {
    return {
      ok: true,
      detail: `expect notVisible ${quoteText(step.text)}${containsSuffix(step.match)} | not visible at rev ${state.revision}`,
      state,
    };
  }
  const matchedSuffix = matches.length > 1 ? `: ${candidateTexts(matches)}` : "";
  return stepFailure(
    "action_failed",
    `text ${quoteText(step.text)} is still visible (${step.match} match)${matchedSuffix}`,
    `Text ${quoteText(step.text)} is still visible in the latest state (${step.match} match). Dismiss or navigate away, then retry, or use extendedWaitUntil notVisible.`,
    "expect_failed",
    state,
    `expect notVisible ${quoteText(step.text)}${containsSuffix(step.match)} | still visible at rev ${state.revision}`,
  );
}

async function executeStep(
  bridge: PhoneRunBridge,
  device: string | undefined,
  step: PhoneRunStep,
  state: EyeState,
): Promise<StepOutcome> {
  if (step.command === "open") return executeOpen(bridge, device, step);
  if (step.command === "tap") return executeTap(bridge, device, step, state);
  if (step.command === "type") return executeType(bridge, device, step);
  if (step.command === "wait") return executeWait(bridge, device, step, state);
  return executeExpect(step, state);
}

export async function executePhoneRun(
  bridge: PhoneRunBridge,
  options: PhoneRunExecuteOptions,
): Promise<PhoneRunResult> {
  const maxSteps = options.maxSteps ?? PHONE_RUN_DEFAULT_MAX_STEPS;
  const dryRun = options.dryRun === true;
  const stopOnFailure = options.stopOnFailure !== false;
  const weak = options.weak === true;
  const plan = parsePhoneRunScript(options.script, { maxSteps });
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      stopOnFailure,
      steps: plan.steps.map((step) => ({
        index: step.index,
        command: step.command,
        ok: true,
        detail: `dry-run: ${describeStep(step)}`,
      })),
      stepsRun: 0,
    };
  }
  let currentState: EyeState | undefined;
  const results: PhoneRunStepResult[] = [];
  let stepsRun = 0;
  let failedStep: number | undefined;
  let firstError: PhoneRunErrorInfo | undefined;
  for (const step of plan.steps) {
    stepsRun = step.index;
    let retriedStaleRef = false;
    try {
      currentState = bridge.eyeState(options.device).state;
      let attempt = await attemptStep(bridge, options.device, step, currentState);
      if (isStaleRefFailure(step, attempt)) {
        retriedStaleRef = true;
        currentState = bridge.eyeState(options.device).state;
        attempt = await attemptStep(bridge, options.device, step, currentState);
      }
      if ("error" in attempt) throw attempt.error;
      const outcome = attempt.outcome;
      if (outcome.state !== undefined) currentState = outcome.state;
      const detail = retriedStaleRef ? `${outcome.detail} | retried after stale_ref` : outcome.detail;
      results.push({ index: step.index, command: step.command, ok: outcome.ok, detail });
      if (!outcome.ok) {
        if (failedStep === undefined) {
          failedStep = step.index;
          firstError = errorInfo(
            outcome.error ?? new BridgeError("action_failed", "step failed", { reason: "step_failed" }),
            weak,
            step.index,
          );
        }
        if (stopOnFailure) break;
      }
    } catch (error) {
      const info = errorInfo(error, weak, step.index);
      const retrySuffix = retriedStaleRef ? " (retried after stale_ref)" : "";
      results.push({
        index: step.index,
        command: step.command,
        ok: false,
        detail: `${describeStep(step)} | failed: ${info.message}${retrySuffix}`,
      });
      if (failedStep === undefined) {
        failedStep = step.index;
        firstError = info;
      }
      if (stopOnFailure) break;
    }
  }
  const result: PhoneRunResult = {
    ok: failedStep === undefined,
    dryRun: false,
    stopOnFailure,
    steps: results,
    stepsRun,
  };
  if (failedStep !== undefined) result.failedStep = failedStep;
  if (currentState !== undefined) {
    result.revision = currentState.revision;
    result.seq = currentState.seq;
    result.state = summarizeState(currentState);
  }
  if (firstError !== undefined) result.error = firstError;
  return result;
}

export function formatPhoneRunText(result: PhoneRunResult): string {
  const lines: string[] = [];
  if (result.dryRun) {
    lines.push(`Phone run dry-run: ${result.steps.length} step(s) planned, nothing sent.`);
    for (const step of result.steps) {
      lines.push(`${step.index}. ${step.command} | ${step.detail}`);
    }
    return lines.join("\n");
  }
  const stateBits =
    result.state !== undefined
      ? ` | rev ${result.state.revision} seq ${result.state.seq} ${result.state.app.package} | ${result.state.interactiveCount} interactive | ${result.state.visibleTextCount} visible text`
      : "";
  if (result.ok) {
    lines.push(`Phone run ok: ${result.stepsRun}/${result.steps.length} step(s) run${stateBits}`);
  } else {
    const codeSuffix = result.error !== undefined ? ` (${result.error.code})` : "";
    lines.push(
      `Phone run failed at step ${result.failedStep ?? "?"}: ${result.stepsRun}/${result.steps.length} step(s) run${codeSuffix}${stateBits}`,
    );
  }
  for (const step of result.steps) {
    lines.push(`${step.index}. ${step.command} ${step.ok ? "ok" : "FAILED"}: ${step.detail}`);
  }
  if (result.error !== undefined) {
    lines.push(`Error: ${result.error.message}`);
    lines.push(`Hint: ${result.error.hint}`);
  }
  return lines.join("\n");
}
