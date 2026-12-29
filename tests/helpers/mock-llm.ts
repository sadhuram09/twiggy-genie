import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';

/**
 * A deterministic, scripted language model for orchestration tests (no network, no provider).
 * Each model call consumes the next step. A step either emits text, emits tool calls, throws,
 * or hangs until aborted. Steps may be functions of the call (to read earlier tool results),
 * so the script reacts to real MCP data instead of hard-coding ids.
 *
 * This is a test double: nothing produced here is presented as model behaviour.
 */

export interface ToolCallSpec {
  name: string;
  args: Record<string, unknown>;
}
export type StepResult =
  | { text: string; calls?: undefined }
  | { calls: ToolCallSpec[]; text?: string }
  | { throws: string; status?: number; body?: string }
  | { hang: true };
export type Step =
  StepResult | { gate: Promise<unknown>; then: StepResult } | ((call: RecordedCall) => StepResult);

export interface RecordedCall {
  /** The provider-level prompt (system, user, assistant and tool messages). */
  prompt: unknown[];
  /** Tool definitions offered on this call. */
  tools: { name: string; inputSchema: unknown }[];
}

const usage = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: output, text: output, reasoning: undefined },
});

export class ScriptedModel {
  readonly calls: RecordedCall[] = [];
  #queue: Step[] = [];
  #n = 0;

  readonly model = new MockLanguageModelV4({
    doStream: async (options) => {
      const call: RecordedCall = {
        prompt: options.prompt,
        tools: (options.tools ?? []).map((t) => ({
          name: (t as { name: string }).name,
          inputSchema: (t as { inputSchema?: unknown }).inputSchema,
        })),
      };
      this.calls.push(call);
      const next = this.#queue.shift() ?? { text: 'OK.' };
      let step = typeof next === 'function' ? next(call) : next;
      if ('gate' in step) {
        // Waits for the test to open the gate (or for the turn to be aborted), then continues.
        const signal = options.abortSignal;
        const gated = step;
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) reject(new Error('aborted'));
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          void gated.gate.then(() => resolve());
        });
        step = gated.then;
      }
      if ('throws' in step) {
        throw Object.assign(
          new Error(step.throws),
          step.status ? { statusCode: step.status } : {},
          step.body ? { responseBody: step.body } : {},
        );
      }
      if ('hang' in step) {
        const signal = options.abortSignal;
        await new Promise<void>((_, reject) => {
          const fail = () => reject(new Error('aborted'));
          if (signal?.aborted) fail();
          signal?.addEventListener('abort', fail, { once: true });
        });
      }
      const chunks: unknown[] = [{ type: 'stream-start', warnings: [] }];
      if ('text' in step && step.text) {
        const id = `t${++this.#n}`;
        chunks.push({ type: 'text-start', id });
        for (const piece of step.text.match(/.{1,24}/gs) ?? []) {
          chunks.push({ type: 'text-delta', id, delta: piece });
        }
        chunks.push({ type: 'text-end', id });
      }
      const calls = 'calls' in step ? (step.calls ?? []) : [];
      for (const c of calls) {
        chunks.push({
          type: 'tool-call',
          toolCallId: `call_${++this.#n}`,
          toolName: c.name,
          input: JSON.stringify(c.args),
        });
      }
      chunks.push({
        type: 'finish',
        finishReason: { unified: calls.length > 0 ? 'tool-calls' : 'stop', raw: undefined },
        usage: usage(100 + this.calls.length, 20),
      });
      return { stream: simulateReadableStream({ chunks: chunks as never[] }) };
    },
  });

  clear(): void {
    this.#queue = [];
  }

  script(...steps: Step[]): void {
    this.#queue.push(...steps);
  }

  get pending(): number {
    return this.#queue.length;
  }

  /** Concatenated prompt text of every call so far (to assert what the model could see). */
  seenText(): string {
    return JSON.stringify(this.calls.map((c) => c.prompt));
  }
}

/** The most recent tool result for `tool` in a recorded call's prompt. */
export function lastToolResult(call: RecordedCall, tool: string): Record<string, unknown> | null {
  for (let i = call.prompt.length - 1; i >= 0; i--) {
    const m = call.prompt[i] as { role?: string; content?: unknown };
    if (m.role !== 'tool' || !Array.isArray(m.content)) continue;
    for (const part of m.content as {
      type?: string;
      toolName?: string;
      output?: { type: string; value: unknown };
    }[]) {
      if (part.type === 'tool-result' && part.toolName === tool && part.output) {
        const v = part.output.value;
        return (typeof v === 'string' ? JSON.parse(v) : v) as Record<string, unknown>;
      }
    }
  }
  return null;
}
