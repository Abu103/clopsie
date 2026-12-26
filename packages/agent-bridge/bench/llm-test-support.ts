/** Shared fakes for LLM benchmark tests. No network, phone, or bridge is involved. */

import type {
  BenchModelClient,
  ModelRequest,
  ModelToolCall,
  ModelTurnResult,
  ModelUsage,
} from "./model-client.js";

export const FAKE_USAGE: ModelUsage = { promptTokens: 100, completionTokens: 20, totalTokens: 120 };

export function fakeToolCall(name: string, args: Record<string, unknown>, id = "call_1"): ModelToolCall {
  return { id, name, arguments: args };
}

export function toolTurn(
  name: string,
  args: Record<string, unknown>,
  usage: ModelUsage = FAKE_USAGE,
): ModelTurnResult {
  return { content: null, toolCalls: [fakeToolCall(name, args)], usage, finishReason: "tool_calls" };
}

export function textTurn(content: string, usage: ModelUsage = FAKE_USAGE): ModelTurnResult {
  return { content, toolCalls: [], usage, finishReason: "stop" };
}

export type FakeModelHandler = (
  request: ModelRequest,
  callIndex: number,
) => ModelTurnResult | Promise<ModelTurnResult>;

/** Scripted model client. Accepts a fixed queue or a handler inspecting each request. */
export class FakeModelClient implements BenchModelClient {
  readonly model = "fake-model";
  readonly requests: ModelRequest[] = [];
  private readonly queue: readonly ModelTurnResult[] | undefined;
  private readonly handler: FakeModelHandler | undefined;

  constructor(script: readonly ModelTurnResult[] | FakeModelHandler) {
    if (typeof script === "function") this.handler = script;
    else this.queue = script;
  }

  async complete(request: ModelRequest): Promise<ModelTurnResult> {
    const callIndex = this.requests.length;
    this.requests.push(request);
    const turn = this.handler !== undefined ? await this.handler(request, callIndex) : this.queue?.[callIndex];
    if (turn === undefined) {
      throw new Error(`FakeModelClient: no scripted turn for call ${callIndex + 1}`);
    }
    return turn;
  }
}

/** Number of tool-result messages already in the conversation for this task. */
export function toolResultCount(request: ModelRequest): number {
  return request.messages.filter((message) => message.role === "tool").length;
}
