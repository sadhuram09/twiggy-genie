import { randomUUID } from 'node:crypto';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

/**
 * Genie's connection to the Twiggy MCP server: the trusted orchestration boundary.
 *
 * Genie calls the real /mcp endpoint over HTTP with a short-lived, Genie-scoped bearer token;
 * it never calls the commerce services directly. Two properties matter for safety:
 *
 * 1. `place_order` is never offered to the model. `modelTools()` omits it and
 *    `callModelTool('place_order')` is refused locally, so a prompt-injected model cannot
 *    place an order on its own.
 * 2. Confirmation ids never reach the model. A `preview_order` result is stored here and the
 *    model sees the preview with the id withheld. Only `placeApproved()`, called by the app
 *    after the human has approved the preview in the Genie UI (M4), uses the held id.
 *
 * Events emitted to `onEvent` carry tool names, outcomes, error codes and durations only.
 */

export const MODEL_HIDDEN_TOOLS: ReadonlySet<string> = new Set(['place_order']);
const WITHHELD = 'withheld: Genie keeps this; the user approves the order in the app';

export interface GenieMcpOptions {
  /** Absolute URL of the MCP endpoint, e.g. http://127.0.0.1:3000/mcp. */
  url: string;
  /** A Genie-scoped bearer token for the signed-in user (15-minute lifetime). */
  token: string;
  /** Upper bound per tool call; the call is aborted after it. Default 20 s. */
  timeoutMs?: number;
  onEvent?: (event: GenieToolEvent) => void;
}

export interface GenieToolEvent {
  type: 'tool_call';
  tool: string;
  ok: boolean;
  error_code: string | null;
  duration_ms: number;
}

export interface ModelTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export type ToolOutcome =
  | { ok: true; data: Record<string, unknown> }
  | {
      ok: false;
      error: { code: string; message: string; retryable: boolean; next_action: string };
    };

interface HeldPreview {
  confirmationId: string;
  previewId: string;
  totalInr: number;
  expiresAt: string;
}

export class GenieMcpSession {
  #held: HeldPreview | null = null;

  private constructor(
    private readonly client: Client,
    private readonly tools: ModelTool[],
    private readonly opts: GenieMcpOptions,
  ) {}

  static async open(opts: GenieMcpOptions): Promise<GenieMcpSession> {
    const client = new Client({ name: 'twiggy-genie', version: '0.3.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(opts.url), {
        requestInit: { headers: { authorization: `Bearer ${opts.token}` } },
      }),
    );
    try {
      const { tools } = await client.listTools();
      const visible = tools
        .filter((t) => !MODEL_HIDDEN_TOOLS.has(t.name))
        .map((t) => ({
          name: t.name,
          description: t.description ?? '',
          input_schema: t.inputSchema,
        }));
      return new GenieMcpSession(client, visible, opts);
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  /** Tool definitions to offer the model: everything except the order-placing tool. */
  modelTools(): readonly ModelTool[] {
    return this.tools;
  }

  /** The preview awaiting the user's approval, without its confirmation id. */
  pendingApproval(): Omit<HeldPreview, 'confirmationId'> | null {
    if (!this.#held) return null;
    const { previewId, totalInr, expiresAt } = this.#held;
    return { previewId, totalInr, expiresAt };
  }

  /** Runs a tool on the model's behalf. place_order is refused here, before any request. */
  async callModelTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolOutcome> {
    if (MODEL_HIDDEN_TOOLS.has(name) || !this.tools.some((t) => t.name === name)) {
      return {
        ok: false,
        error: {
          code: 'TOOL_NOT_AVAILABLE',
          message: `${name} is not available to the assistant.`,
          retryable: false,
          next_action:
            name === 'place_order'
              ? 'Show the preview to the user; the app places the order after they approve it.'
              : 'Use one of the listed tools.',
        },
      };
    }
    const outcome = await this.#call(name, args, signal);
    if (outcome.ok && name === 'preview_order') return { ok: true, data: this.#hold(outcome.data) };
    // Any cart change invalidates a held preview on the server; forget it here too.
    if (outcome.ok && name === 'add_to_cart') this.#held = null;
    return outcome;
  }

  /**
   * Places the held order. Only the application calls this, after the human approved the
   * preview identified by `previewId` in the Genie UI; the model has no path to it.
   */
  async placeApproved(previewId: string, signal?: AbortSignal): Promise<ToolOutcome> {
    const held = this.#held;
    if (!held || held.previewId !== previewId) {
      return {
        ok: false,
        error: {
          code: 'NO_APPROVED_PREVIEW',
          message: 'There is no matching preview waiting for approval.',
          retryable: false,
          next_action: 'Preview the order again and ask the user to approve it.',
        },
      };
    }
    const outcome = await this.#call(
      'place_order',
      { confirmation_id: held.confirmationId },
      signal,
    );
    if (outcome.ok) this.#held = null;
    return outcome;
  }

  async close(): Promise<void> {
    this.#held = null;
    await this.client.close();
  }

  #hold(data: Record<string, unknown>): Record<string, unknown> {
    const id = data['confirmation_id'];
    if (typeof id !== 'string') {
      this.#held = null;
      return data;
    }
    this.#held = {
      confirmationId: id,
      // A local handle for the UI's approve button; it is not a credential.
      previewId: randomUUID(),
      totalInr: Number(data['total_inr'] ?? 0),
      expiresAt: typeof data['expires_at'] === 'string' ? data['expires_at'] : '',
    };
    return { ...data, confirmation_id: WITHHELD };
  }

  async #call(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ToolOutcome> {
    const started = performance.now();
    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 20_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let outcome: ToolOutcome;
    try {
      const r = await this.client.callTool({ name, arguments: args }, { signal: combined });
      outcome = r.isError
        ? { ok: false, error: parseError(r.content) }
        : { ok: true, data: (r.structuredContent ?? {}) as Record<string, unknown> };
    } catch (error) {
      const aborted = combined.aborted;
      outcome = {
        ok: false,
        error: {
          code: aborted ? (signal?.aborted ? 'CANCELLED' : 'TIMEOUT') : 'MCP_UNAVAILABLE',
          message: aborted ? 'The request was stopped.' : 'The ordering service did not respond.',
          retryable: !signal?.aborted,
          next_action: 'Check the cart or order status before trying again.',
        },
      };
      if (!aborted && !(error instanceof Error)) throw error;
    }
    this.opts.onEvent?.({
      type: 'tool_call',
      tool: name,
      ok: outcome.ok,
      error_code: outcome.ok ? null : outcome.error.code,
      duration_ms: Math.round(performance.now() - started),
    });
    return outcome;
  }
}

function parseError(content: unknown): Extract<ToolOutcome, { ok: false }>['error'] {
  const blocks = Array.isArray(content) ? (content as { type?: string; text?: string }[]) : [];
  for (const b of blocks) {
    if (b.type === 'text' && b.text?.startsWith('{"error"')) {
      try {
        const e = (JSON.parse(b.text) as { error: Record<string, unknown> }).error;
        return {
          code: String(e['code']),
          message: String(e['message']),
          retryable: e['retryable'] === true,
          next_action: typeof e['next_action'] === 'string' ? e['next_action'] : '',
        };
      } catch {
        break;
      }
    }
  }
  return {
    code: 'VALIDATION_ERROR',
    message: (blocks[0]?.text ?? 'The tool rejected the request.').slice(0, 300),
    retryable: false,
    next_action: 'Correct the arguments and try again.',
  };
}
