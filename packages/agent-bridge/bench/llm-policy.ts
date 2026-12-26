/**
 * LLM policies for the benchmark arms. Both arms share one observe/decide/act
 * loop; only the tools offered to the model differ:
 * - phone_run: the model emits one inline Maestro-like YAML script per turn,
 *   validated with the real phone_run parser and executed through the recorded
 *   bench tools (the same executePhoneRun the MCP bridge uses).
 * - phone_observe_act: the model calls phone_observe and phone_act separately.
 *
 * The model sees the task goal and expected end state, never the reference
 * steps. Tool failures are fed back to the model so it can recover; only
 * deadline/timeout failures and model API failures abort the task. Persisted
 * metrics keep usage totals only: raw scripts and typed text are never stored.
 */

import type { EyeActInput, EyeState } from "../src/index.js";
import { parsePhoneRunScript } from "../src/phone-run.js";
import type { BenchmarkTask, LlmArm, ModelMetrics } from "./types.js";
import type {
  BenchModelClient,
  ModelMessage,
  ModelToolCall,
  ModelToolDefinition,
  ModelTurnResult,
} from "./model-client.js";
import { redactSecrets } from "./model-client.js";
import { BenchmarkFailure, describeFailure } from "./taxonomy.js";
import type { BenchmarkPolicy, PolicyContext } from "./runner.js";

export const PHONE_ACT_ACTIONS = [
  "tap",
  "longPress",
  "swipe",
  "type",
  "scroll",
  "focus",
  "back",
  "home",
  "recents",
  "launchApp",
  "openUrl",
  "notificationShade",
  "imeAction",
] as const;

const SCROLL_DIRECTIONS = ["forward", "backward", "left", "right"] as const;

const INT_FIELDS = ["x", "y", "x1", "y1", "x2", "y2", "durationMs", "settleTimeoutMs"] as const;
const STRING_FIELDS = ["ref", "text", "package", "url"] as const;

function objectSchema(properties: Record<string, unknown>, required: readonly string[] = []): Record<string, unknown> {
  return { type: "object", properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false };
}

export const PHONE_OBSERVE_TOOL: ModelToolDefinition = {
  type: "function",
  function: {
    name: "phone_observe",
    description:
      "Read the current phone state: foreground package, revision, visible text, and interactive nodes with stable refs. Optionally wait for a change since a revision.",
    parameters: objectSchema({
      sinceRevision: { type: "integer", description: "Revision to wait on; omit to read the current state immediately." },
      timeoutMs: { type: "integer", description: "How long to wait for a change when sinceRevision is given." },
    }),
  },
};

export const PHONE_ACT_TOOL: ModelToolDefinition = {
  type: "function",
  function: {
    name: "phone_act",
    description:
      "Perform one action on the phone using a ref from the latest phone_observe result (or coordinates). Returns the settled state. A refused action is reported back so you can observe again and retry.",
    parameters: objectSchema(
      {
        action: { type: "string", enum: [...PHONE_ACT_ACTIONS] },
        ref: { type: "string", description: "Stable ref from phone_observe, for example e2." },
        x: { type: "integer" },
        y: { type: "integer" },
        x1: { type: "integer" },
        y1: { type: "integer" },
        x2: { type: "integer" },
        y2: { type: "integer" },
        text: { type: "string", description: "Text for the type action. Synthetic task text only." },
        direction: { type: "string", enum: [...SCROLL_DIRECTIONS] },
        durationMs: { type: "integer" },
        settleTimeoutMs: { type: "integer" },
        package: { type: "string", description: "launchApp target package." },
        url: { type: "string", description: "openUrl target URL." },
        mode: { type: "string", enum: ["open", "dismiss"], description: "notificationShade mode." },
      },
      ["action"],
    ),
  },
};

export const PHONE_RUN_TOOL: ModelToolDefinition = {
  type: "function",
  function: {
    name: "phone_run",
    description:
      "Run one inline Maestro-like YAML script on the phone and report the first failed step, if any. Script steps are a YAML block list using only: launchApp/openLink, tapOn, inputText, wait/extendedWaitUntil, assertVisible/assertNotVisible. Example:\n- tapOn: \"Settings\"\n- inputText: \"battery\"\n- assertVisible: \"Battery\"",
    parameters: objectSchema({ script: { type: "string" } }, ["script"]),
  },
};

export const DONE_TOOL: ModelToolDefinition = {
  type: "function",
  function: {
    name: "done",
    description: "Call when the expected end state is reached on screen.",
    parameters: objectSchema({ summary: { type: "string" } }),
  },
};

/** Compact phone state for the model. Typed text already visible on screen is model-originated task text. */
export function compactState(state: EyeState): Record<string, unknown> {
  return {
    package: state.app.package,
    title: state.app.title,
    revision: state.revision,
    seq: state.seq,
    focusedRef: state.focused?.ref ?? null,
    visibleText: state.visibleText.slice(0, 50),
    interactive: state.interactive.slice(0, 100).map((node) => ({
      ref: node.ref,
      role: node.role,
      ...(node.label !== undefined ? { label: node.label } : {}),
      ...(node.text !== undefined && node.text !== node.label ? { text: node.text } : {}),
      flags: node.flags,
      bounds: node.bounds,
    })),
    truncated: state.truncated,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate model-supplied phone_act arguments; unknown fields are dropped, bad types are rejected. */
export function parsePhoneActArguments(args: unknown): EyeActInput {
  if (!isRecord(args)) throw new TypeError("phone_act arguments must be an object");
  const action = args["action"];
  if (typeof action !== "string" || !(PHONE_ACT_ACTIONS as readonly string[]).includes(action)) {
    throw new TypeError(`phone_act action must be one of: ${PHONE_ACT_ACTIONS.join(", ")}`);
  }
  const input: Record<string, unknown> = { action };
  for (const field of INT_FIELDS) {
    const value = args[field];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`phone_act ${field} must be a non-negative integer`);
    }
    input[field] = value;
  }
  for (const field of STRING_FIELDS) {
    const value = args[field];
    if (value === undefined) continue;
    if (typeof value !== "string") throw new TypeError(`phone_act ${field} must be a string`);
    input[field] = value;
  }
  const direction = args["direction"];
  if (direction !== undefined) {
    if (typeof direction !== "string" || !(SCROLL_DIRECTIONS as readonly string[]).includes(direction)) {
      throw new TypeError(`phone_act direction must be one of: ${SCROLL_DIRECTIONS.join(", ")}`);
    }
    input["direction"] = direction;
  }
  const mode = args["mode"];
  if (mode !== undefined) {
    if (mode !== "open" && mode !== "dismiss") throw new TypeError("phone_act mode must be open or dismiss");
    input["mode"] = mode;
  }
  return input as unknown as EyeActInput;
}

function errorText(error: unknown): string {
  return redactSecrets(describeFailure(error).message);
}

function toolErrorContent(error: unknown): string {
  const described = describeFailure(error);
  return JSON.stringify({ ok: false, category: described.category, error: redactSecrets(described.message) });
}

function doneOutcome(call: ModelToolCall): { content: string; done: true } {
  return { content: JSON.stringify({ ok: true, done: true, summary: call.arguments["summary"] ?? null }), done: true };
}

interface ToolOutcome {
  content: string;
  done?: boolean;
}

type ToolExecutor = (call: ModelToolCall) => Promise<ToolOutcome>;

function taskSystemPrompt(task: BenchmarkTask, armInstructions: string): string {
  return [
    "You are completing a synthetic Android benchmark task on a real phone.",
    "No personal data, passwords, payments, calls, or messages are involved. Type only the synthetic text the task names.",
    armInstructions,
    `Task goal: ${task.goal}`,
    `Expected end state: ${task.expectedEndState.description}`,
    `Pass criteria: ${task.passCriteria.join("; ")}`,
    "Call done when the expected end state is reached. If an action is refused or lands on the wrong screen, observe again and recover instead of stopping.",
  ].join("\n");
}

async function runModelLoop(input: {
  context: PolicyContext;
  client: BenchModelClient;
  tools: readonly ModelToolDefinition[];
  system: string;
  maxTurns: number;
  metrics: ModelMetrics;
  executeTool: ToolExecutor;
}): Promise<void> {
  const messages: ModelMessage[] = [
    { role: "system", content: input.system },
    { role: "user", content: "Start the task now." },
  ];
  for (let turn = 1; turn <= input.maxTurns; turn += 1) {
    input.context.turn();
    let result: ModelTurnResult;
    try {
      result = await input.client.complete({ messages, tools: input.tools, temperature: 0 });
    } catch (error) {
      throw new BenchmarkFailure("other", `model call failed: ${errorText(error)}`);
    }
    input.metrics.calls += 1;
    input.metrics.inputTokens += result.usage.promptTokens;
    input.metrics.outputTokens += result.usage.completionTokens;
    input.metrics.totalTokens += result.usage.totalTokens;
    messages.push({
      role: "assistant",
      content: result.content,
      ...(result.toolCalls.length > 0
        ? {
            tool_calls: result.toolCalls.map((call) => ({
              ...(call.id !== undefined ? { id: call.id } : {}),
              type: "function" as const,
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            })),
          }
        : {}),
    });
    if (result.toolCalls.length === 0) return;
    for (const call of result.toolCalls) {
      const outcome = await input.executeTool(call);
      messages.push({ role: "tool", tool_call_id: call.id ?? call.name, content: outcome.content });
      if (outcome.done === true) return;
    }
  }
  throw new BenchmarkFailure("timeout", `LLM policy exceeded maxTurns (${input.maxTurns}) without finishing`);
}

export interface LlmPolicyOptions {
  maxTurns?: number;
}

function checkedMaxTurns(options: LlmPolicyOptions): number {
  const maxTurns = options.maxTurns ?? 30;
  if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > 500) {
    throw new RangeError("maxTurns must be an integer between 1 and 500");
  }
  return maxTurns;
}

function freshMetrics(arm: LlmArm, model: string): ModelMetrics {
  return { arm, model, calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

const OBSERVE_ARM_INSTRUCTIONS =
  "Use phone_observe to read the screen, then phone_act with a ref from that observation. Observe again after every action and after any refusal before choosing the next ref.";

export class ObserveActPolicy implements BenchmarkPolicy {
  readonly name: string;
  private readonly maxTurns: number;
  private metrics: ModelMetrics;

  constructor(
    private readonly client: BenchModelClient,
    options: LlmPolicyOptions = {},
  ) {
    this.name = `llm:phone_observe_act:${client.model}`;
    this.maxTurns = checkedMaxTurns(options);
    this.metrics = freshMetrics("phone_observe_act", client.model);
  }

  modelMetrics(): ModelMetrics {
    return { ...this.metrics };
  }

  async run(context: PolicyContext): Promise<void> {
    this.metrics = freshMetrics("phone_observe_act", this.client.model);
    await runModelLoop({
      context,
      client: this.client,
      tools: [PHONE_OBSERVE_TOOL, PHONE_ACT_TOOL, DONE_TOOL],
      system: taskSystemPrompt(context.task, OBSERVE_ARM_INSTRUCTIONS),
      maxTurns: this.maxTurns,
      metrics: this.metrics,
      executeTool: async (call) => {
        if (call.name === "done") return doneOutcome(call);
        if (call.name === "phone_observe") return this.observe(context, call);
        if (call.name === "phone_act") return this.act(context, call);
        return { content: JSON.stringify({ ok: false, error: `unknown tool ${call.name}` }) };
      },
    });
  }

  private async observe(context: PolicyContext, call: ModelToolCall): Promise<ToolOutcome> {
    try {
      const sinceRevision = call.arguments["sinceRevision"];
      const timeoutMs = call.arguments["timeoutMs"];
      if (typeof sinceRevision === "number" && Number.isSafeInteger(sinceRevision)) {
        const watched = await context.tools.watch({
          sinceRevision,
          ...(typeof timeoutMs === "number" && Number.isSafeInteger(timeoutMs) && timeoutMs >= 0
            ? { timeoutMs }
            : {}),
        });
        return { content: JSON.stringify({ ok: true, timedOut: watched.timedOut, state: compactState(watched.state) }) };
      }
      const state = await context.tools.state();
      return { content: JSON.stringify({ ok: true, state: compactState(state) }) };
    } catch (error) {
      if (describeFailure(error).category === "timeout") throw error;
      return { content: toolErrorContent(error) };
    }
  }

  private async act(context: PolicyContext, call: ModelToolCall): Promise<ToolOutcome> {
    let input: EyeActInput;
    try {
      input = parsePhoneActArguments(call.arguments);
    } catch (error) {
      return { content: JSON.stringify({ ok: false, error: errorText(error) }) };
    }
    try {
      const result = await context.tools.act(input);
      return {
        content: JSON.stringify({
          ok: true,
          settled: result.settled,
          changed: result.changed,
          revision: result.revision,
          state: compactState(result.state),
        }),
      };
    } catch (error) {
      if (describeFailure(error).category === "timeout") throw error;
      return { content: toolErrorContent(error) };
    }
  }
}

const PHONE_RUN_ARM_INSTRUCTIONS =
  "Use phone_run with one inline YAML script per turn. Prefer one complete script for the whole task; if a step fails, send a corrected follow-up script starting from the reported state. Scripts are validated before they run, and a parse error is reported back so you can fix the YAML.";

export class PhoneRunPolicy implements BenchmarkPolicy {
  readonly name: string;
  private readonly maxTurns: number;
  private metrics: ModelMetrics;

  constructor(
    private readonly client: BenchModelClient,
    options: LlmPolicyOptions = {},
  ) {
    this.name = `llm:phone_run:${client.model}`;
    this.maxTurns = checkedMaxTurns(options);
    this.metrics = freshMetrics("phone_run", client.model);
  }

  modelMetrics(): ModelMetrics {
    return { ...this.metrics };
  }

  async run(context: PolicyContext): Promise<void> {
    this.metrics = freshMetrics("phone_run", this.client.model);
    await runModelLoop({
      context,
      client: this.client,
      tools: [PHONE_RUN_TOOL, DONE_TOOL],
      system: taskSystemPrompt(context.task, PHONE_RUN_ARM_INSTRUCTIONS),
      maxTurns: this.maxTurns,
      metrics: this.metrics,
      executeTool: async (call) => {
        if (call.name === "done") return doneOutcome(call);
        if (call.name === "phone_run") return this.runScript(context, call);
        return { content: JSON.stringify({ ok: false, error: `unknown tool ${call.name}` }) };
      },
    });
  }

  private async runScript(context: PolicyContext, call: ModelToolCall): Promise<ToolOutcome> {
    const script = call.arguments["script"];
    if (typeof script !== "string" || script.trim().length === 0) {
      return { content: JSON.stringify({ ok: false, stage: "arguments", error: "phone_run script must be a non-empty string" }) };
    }
    try {
      parsePhoneRunScript(script);
    } catch (error) {
      return { content: JSON.stringify({ ok: false, stage: "parse", error: errorText(error) }) };
    }
    try {
      const result = await context.tools.phoneRun(script);
      if (result.ok) {
        return { content: JSON.stringify({ ok: true, stepsRun: result.stepsRun }), done: true };
      }
      return {
        content: redactSecrets(
          JSON.stringify({
            ok: false,
            failedStep: result.failedStep ?? null,
            stepsRun: result.stepsRun,
            error: result.error ?? null,
            state: result.state ?? null,
          }),
        ),
      };
    } catch (error) {
      if (describeFailure(error).category === "timeout") throw error;
      return { content: toolErrorContent(error) };
    }
  }
}
