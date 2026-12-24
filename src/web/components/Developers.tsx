import { useEffect, useState } from 'react';

import type { TokenInfo } from '../lib/api';
import { ApiError, api } from '../lib/api';
import { relTime } from '../lib/format';
import { Button, CopyButton, Icon, Notice } from './ui';

const TOOLS: { name: string; what: string; kind: 'read' | 'write' | 'consequential' }[] = [
  {
    name: 'search_restaurants',
    what: 'Find restaurants and matching dishes; profile rules applied',
    kind: 'read',
  },
  { name: 'get_menu', what: 'One restaurant’s menu with per-dish compatibility', kind: 'read' },
  {
    name: 'add_to_cart',
    what: 'Add, set or swap a dish (unsafe dishes are refused)',
    kind: 'write',
  },
  { name: 'view_cart', what: 'Current cart with warnings and checkout readiness', kind: 'read' },
  { name: 'preview_order', what: 'Exact total and a short-lived confirmation id', kind: 'write' },
  {
    name: 'place_order',
    what: 'Place the previewed order (needs the confirmation id)',
    kind: 'consequential',
  },
  { name: 'track_order', what: 'Simulated delivery status and timeline', kind: 'read' },
  {
    name: 'cancel_order',
    what: 'Cancel while the order is still cancellable',
    kind: 'consequential',
  },
];

export function Developers() {
  const origin = window.location.origin;
  const mcpUrl = `${origin}/mcp`;
  const [tokens, setTokens] = useState<TokenInfo[] | null>(null);
  const [created, setCreated] = useState<{ token: string; expires_at: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = () =>
    api<{ tokens: TokenInfo[] }>('GET', '/auth/tokens')
      .then((r) => setTokens(r.tokens.filter((t) => t.kind === 'mcp')))
      .catch(() => setTokens([]));
  useEffect(() => {
    void load();
  }, []);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ token: string; expires_at: string }>('POST', '/auth/tokens', {
        kind: 'mcp',
      });
      setCreated(r);
      void load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not create a token.');
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (id: string) => {
    await api('DELETE', `/auth/tokens/${id}`).catch(() => undefined);
    void load();
  };

  const inspector = `npx @modelcontextprotocol/inspector@2.20.0 --cli ${mcpUrl} --transport http \\\n  --header "Authorization: Bearer $TOKEN" --method tools/list`;
  const evalCurl = `curl -s -X POST ${origin}/api/eval/token \\\n  -H 'content-type: application/json' \\\n  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'`;

  return (
    <section className="page" aria-labelledby="dev-h">
      <h1 id="dev-h">Connect an MCP client</h1>
      <p className="lede-sm">
        Genie is an ordinary MCP client of this server: every step you see in its trace is one of
        these tools, called over Streamable HTTP with a short-lived token. Your own MCP client can
        use the same tools with the same safety rules.
      </p>

      <div className="panel">
        <h2>Endpoint</h2>
        <div className="code-row">
          <code>{mcpUrl}</code>
          <CopyButton text={mcpUrl} />
        </div>
        <p className="muted small">
          Streamable HTTP · authentication: <code>Authorization: Bearer &lt;token&gt;</code> · no
          OAuth.
        </p>
      </div>

      <div className="panel">
        <h2>The eight tools</h2>
        <ul className="tool-list">
          {TOOLS.map((t) => (
            <li key={t.name}>
              <code>{t.name}</code>
              <span>{t.what}</span>
              <span className={`mini ${t.kind === 'consequential' ? 'mini-warn' : ''}`}>
                {t.kind}
              </span>
            </li>
          ))}
        </ul>
        <p className="hint">
          Diet, allergens and spending limits are enforced by the server for every client.{' '}
          <code>place_order</code> needs a confirmation id from <code>preview_order</code>; a client
          should show the preview to its user first. Genie’s own model is never given{' '}
          <code>place_order</code>.
        </p>
      </div>

      <div className="panel">
        <h2>Your MCP tokens</h2>
        <p className="muted">
          A token acts as you (your profile, cart and orders). It is shown once; store it like a
          password.
        </p>
        {created ? (
          <Notice tone="ok">
            <strong>New token (shown only now):</strong>
            <div className="code-row">
              <code className="secret">{created.token}</code>
              <CopyButton text={created.token} />
            </div>
            Expires {new Date(created.expires_at).toLocaleDateString('en-IN')}.{' '}
            <button type="button" className="link" onClick={() => setCreated(null)}>
              Hide
            </button>
          </Notice>
        ) : null}
        {error ? <Notice tone="error">{error}</Notice> : null}
        <Button variant="primary" busy={busy} onClick={() => void create()}>
          <Icon name="plus" /> Create MCP token
        </Button>
        {tokens?.length ? (
          <ul className="token-list">
            {tokens.map((t) => (
              <li key={t.id}>
                <span>
                  Created {relTime(t.created_at)} · expires{' '}
                  {new Date(t.expires_at).toLocaleDateString('en-IN')}
                  {t.last_used_at ? ` · last used ${relTime(t.last_used_at)}` : ' · never used'}
                </span>
                <Button size="sm" variant="ghost" onClick={() => void revoke(t.id)}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        ) : tokens ? (
          <p className="muted small">No active MCP tokens.</p>
        ) : null}
      </div>

      <div className="panel">
        <h2>Try it with MCP Inspector</h2>
        <div className="code-block">
          <pre>{inspector}</pre>
          <CopyButton text={inspector} />
        </div>
        <h3>Evaluation token (official contract)</h3>
        <p className="muted small">
          Creates a fresh isolated user with these preferences and returns its bearer token.
        </p>
        <div className="code-block">
          <pre>{evalCurl}</pre>
          <CopyButton text={evalCurl} />
        </div>
      </div>

      <div className="panel">
        <h2>Tested compatibility</h2>
        <ul className="plain">
          <li>
            Official MCP TypeScript SDK client 2.6.0 (Streamable HTTP; legacy and auto protocol
            negotiation) — automated smoke tests in CI.
          </li>
          <li>
            MCP Inspector 2.20.0 CLI — tools/list and tool calls verified against a local server.
          </li>
          <li>Genie itself (AI SDK 7 + Gemini) — every chat turn.</li>
        </ul>
        <p className="hint">
          Other clients (desktop assistants, IDEs) are not claimed: they have not been tested.
        </p>
      </div>
    </section>
  );
}
