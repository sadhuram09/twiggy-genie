import { useEffect, useState } from 'react';

type CheckState = 'checking' | 'ok' | 'not_ready' | 'unreachable';

interface ReadyBody {
  status: 'ready' | 'not_ready';
  checks: { database: { status: string } };
}

async function probe(): Promise<{ api: CheckState; database: string }> {
  try {
    const health = await fetch('/healthz', { cache: 'no-store' });
    if (!health.ok) return { api: 'unreachable', database: 'unknown' };
    const ready = await fetch('/readyz', { cache: 'no-store' });
    const body = (await ready.json()) as ReadyBody;
    return {
      api: body.status === 'ready' ? 'ok' : 'not_ready',
      database: body.checks.database.status,
    };
  } catch {
    return { api: 'unreachable', database: 'unknown' };
  }
}

const LABEL: Record<CheckState, string> = {
  checking: 'Checking…',
  ok: 'Ready',
  not_ready: 'Running, not ready',
  unreachable: 'Unreachable',
};

export function App() {
  const [api, setApi] = useState<CheckState>('checking');
  const [database, setDatabase] = useState('checking');

  useEffect(() => {
    let cancelled = false;
    void probe().then((result) => {
      if (cancelled) return;
      setApi(result.api);
      setDatabase(result.database);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="shell">
      <header className="brand">
        <span className="logo" aria-hidden="true">
          🧞
        </span>
        <h1>Twiggy Genie</h1>
      </header>
      <p className="lede">
        Food ordering with an AI assistant that never orders without your explicit approval.
      </p>
      <section className="notice" aria-labelledby="status-heading">
        <h2 id="status-heading">Under construction</h2>
        <p>
          Ordering, the MCP server and Genie are being built. This page only reports live service
          status.
        </p>
        <dl className="status" aria-live="polite">
          <div>
            <dt>Service</dt>
            <dd data-state={api}>{LABEL[api]}</dd>
          </div>
          <div>
            <dt>Database</dt>
            <dd>{database.replace('_', ' ')}</dd>
          </div>
        </dl>
      </section>
    </main>
  );
}
