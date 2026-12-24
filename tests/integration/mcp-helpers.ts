import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

export type Era = 'legacy' | 'auto';

/** A real MCP client from the official SDK, over real HTTP, with a bearer token. */
export async function connect(
  baseUrl: string,
  token: string | null,
  mode: Era = 'legacy',
): Promise<Client> {
  const client = new Client(
    { name: 'twiggy-test-client', version: '1.0.0' },
    { versionNegotiation: { mode } },
  );
  const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers } }),
  );
  return client;
}

export interface ToolError {
  code: string;
  message: string;
  retryable: boolean;
  next_action: string;
  details?: Record<string, any>;
}

/** Calls a tool that must succeed; the SDK client has already validated outputSchema. */
export async function ok(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) {
    throw new Error(`${name} failed: ${JSON.stringify(r.content).slice(0, 400)}`);
  }
  return r.structuredContent as any;
}

/** Calls a tool that must fail with a business error; returns the parsed error envelope. */
export async function fail(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<ToolError> {
  const r = await client.callTool({ name, arguments: args });
  if (!r.isError) throw new Error(`${name} unexpectedly succeeded`);
  const blocks = r.content as { type: string; text: string }[];
  const json = blocks.find((b) => b.text.startsWith('{"error"'));
  if (!json) {
    // SDK-level argument validation (before our handler) has no envelope.
    return {
      code: 'SDK_VALIDATION',
      message: blocks[0]?.text ?? '',
      retryable: false,
      next_action: '',
    };
  }
  return (JSON.parse(json.text) as { error: ToolError }).error;
}

/** Raw JSON-RPC POST, for transport-level assertions the SDK client would hide. */
export async function rpc(
  baseUrl: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string; headers: Headers }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body,
  });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

export const INIT = (version = '2025-06-18') =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: 'raw', version: '1' },
    },
  });
