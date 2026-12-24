import type { GenieEvent } from '../../src/shared/genie-events.js';
import { GenieEvent as GenieEventSchema } from '../../src/shared/genie-events.js';

/** Minimal client for the Genie HTTP API (used by the dev CLI and the evaluation runner). */
export class GenieClient {
  constructor(
    readonly base: string,
    readonly token: string,
  ) {}

  static async evalUser(base: string, profile: Record<string, unknown>): Promise<GenieClient> {
    const r = await fetch(`${base}/api/eval/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(profile),
    });
    if (r.status !== 201) throw new Error(`eval token: HTTP ${r.status}`);
    const { token } = (await r.json()) as { token: string };
    return new GenieClient(base, token);
  }

  async json(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const r = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await r.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: r.status, body: parsed };
  }

  async newConversation(): Promise<string> {
    const r = await this.json('POST', '/api/genie/conversations');
    if (r.status !== 201)
      throw new Error(`create conversation: HTTP ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.conversation.id as string;
  }

  /** Sends one message and yields events as they stream in (validated against the contract). */
  async *send(conversationId: string, message: string): AsyncGenerator<GenieEvent> {
    const r = await fetch(`${this.base}/api/genie/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message }),
    });
    if (!r.ok || !r.body) {
      throw new Error(`send: HTTP ${r.status} ${await r.text()}`);
    }
    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const data = frame
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (data) yield GenieEventSchema.parse(JSON.parse(data));
      }
    }
  }

  async decide(
    conversationId: string,
    actionId: string,
    decision: 'approve' | 'decline',
  ): Promise<GenieEvent[]> {
    const r = await this.json(
      'POST',
      `/api/genie/conversations/${conversationId}/actions/${actionId}`,
      {
        decision,
      },
    );
    if (r.status !== 200) throw new Error(`decide: HTTP ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.events as GenieEvent[];
  }
}
