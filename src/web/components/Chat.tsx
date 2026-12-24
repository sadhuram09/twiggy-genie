import type { FormEvent, KeyboardEvent } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { DishCard, GenieEvent } from '../../shared/genie-events';
import type { ConversationDetail, ConversationSummary, OrderSummary, Profile } from '../lib/api';
import { ApiError, api, streamMessage } from '../lib/api';
import { DIET_LABEL, allergenLabel, inr } from '../lib/format';
import { href } from '../lib/router';
import type { ActionCard, Turn } from '../lib/turns';
import { TOOL_ICON, applyEvent, emptyAssistant, liveActionAfter, userTurn } from '../lib/turns';
import { Button, DietMark, Icon, Notice, Spice } from './ui';

const SUGGESTIONS = [
  'Find something spicy under ₹300',
  'Suggest a vegetarian lunch',
  'Find Jain-friendly food nearby',
  'Show me something without peanuts',
  'Recommend a quick dinner',
];

/** Fired by the cart panel's "Review order" button; handled here so events join the chat. */
export const REVIEW_EVENT = 'genie:review';

export function Chat({
  conversationId,
  conversations,
  profile,
  cartEpoch,
  onConversations,
  onCartChanged,
  onLimit,
}: {
  conversationId: string | null;
  conversations: ConversationSummary[];
  profile: Profile;
  cartEpoch: number;
  onConversations: () => Promise<ConversationSummary[]>;
  onCartChanged: () => Promise<void>;
  /** Reports this conversation's hard spending limit (set from the user's own words). */
  onLimit: (limit: number | null) => void;
}) {
  const [convId, setConvId] = useState<string | null>(conversationId);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [loading, setLoading] = useState(conversationId !== null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [limit, setLimit] = useState<number | null>(null);
  const [liveAction, setLiveAction] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [expired, setExpired] = useState<Set<string>>(new Set());
  const [draft, setDraft] = useState('');
  const [status, setStatus] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const epochAtMount = useRef(cartEpoch);

  // Restore an existing conversation (messages + pending action handle) from the server.
  useEffect(() => {
    if (!conversationId) {
      onLimit(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    api<ConversationDetail>('GET', `/genie/conversations/${conversationId}`)
      .then((d) => {
        if (cancelled) return;
        const restored: Turn[] = d.messages.map((m) => ({
          ...(m.role === 'user' ? userTurn(m.content) : emptyAssistant()),
          text: m.content,
          streaming: false,
        }));
        if (d.state.pending) {
          const card: ActionCard = {
            kind: 'restored',
            action_id: d.state.pending.action_id,
            pendingKind: d.state.pending.kind,
            total_inr: d.state.pending.total_inr,
          };
          const last = restored.at(-1);
          if (last?.role === 'assistant') last.action = card;
          else restored.push({ ...emptyAssistant(), streaming: false, action: card });
          setLiveAction(d.state.pending.action_id);
        }
        setTurns(restored);
        setLimit(d.state.limit_inr);
        onLimit(d.state.limit_inr);
        setLoadError(null);
      })
      .catch((e: unknown) => {
        if (!cancelled)
          setLoadError(
            e instanceof ApiError && e.status === 404
              ? 'This conversation no longer exists.'
              : 'Could not load this conversation.',
          );
      })
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [conversationId, onLimit]);

  // A cart change made outside Genie (cart panel, dish card) makes any open preview stale.
  useEffect(() => {
    if (cartEpoch !== epochAtMount.current) {
      epochAtMount.current = cartEpoch;
      setLiveAction(null);
    }
  }, [cartEpoch]);

  // Keep the newest message in view unless the user scrolled up to read.
  useEffect(() => {
    const el = logRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [turns]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const ensureConversation = useCallback(async (): Promise<string> => {
    if (convId) return convId;
    const r = await api<{ conversation: ConversationSummary }>('POST', '/genie/conversations', {});
    setConvId(r.conversation.id);
    history.replaceState(null, '', href({ page: 'chat', id: r.conversation.id }));
    void onConversations();
    return r.conversation.id;
  }, [convId, onConversations]);

  const patchLast = (fn: (t: Turn) => Turn) =>
    setTurns((list) => {
      const copy = list.slice();
      const i = copy.length - 1;
      if (i >= 0 && copy[i]!.role === 'assistant') copy[i] = fn(copy[i]!);
      return copy;
    });

  const absorb = useCallback(
    (events: GenieEvent[]) => {
      const live = liveActionAfter(events);
      if (live !== undefined) setLiveAction(live);
      if (events.some((e) => e.type === 'cart-updated' || e.type === 'order-placed'))
        void onCartChanged();
    },
    [onCartChanged],
  );

  /** The authoritative conversation state (limit) after a turn; never inferred from text. */
  const syncState = useCallback(
    async (id: string | null) => {
      if (!id) return;
      const d = await api<ConversationDetail>('GET', `/genie/conversations/${id}`).catch(
        () => null,
      );
      if (!d) return;
      setLimit(d.state.limit_inr);
      onLimit(d.state.limit_inr);
    },
    [onLimit],
  );

  const send = async (text: string) => {
    const message = text.trim();
    if (!message || busy) return;
    setBusy(true);
    setDraft('');
    stick.current = true;
    setLiveAction(null); // any new message supersedes an open approval (server enforces it too)
    const user = userTurn(message);
    setTurns((t) => [...t, user, emptyAssistant()]);
    setStatus('Genie is working…');
    const ac = new AbortController();
    abortRef.current = ac;
    let started = false;
    const seen: GenieEvent[] = [];
    let id: string | null = convId;
    try {
      id = await ensureConversation();
      for await (const e of streamMessage(id, message, ac.signal)) {
        started = true;
        seen.push(e);
        if (e.type === 'tool-started') setStatus(`${e.label}…`);
        if (e.type === 'cart-updated') void onCartChanged();
        if (e.type === 'state' && e.phase === 'preview_invalidated') setLiveAction(null);
        patchLast((t) => applyEvent(t, e));
      }
      if (ac.signal.aborted) {
        patchLast((t) => ({
          ...t,
          streaming: false,
          errors: [
            ...t.errors,
            {
              code: 'STOPPED',
              message:
                'Stopped. Anything shown above has already happened; your cart shows the current state.',
              recoverable: false,
            },
          ],
        }));
      }
      absorb(seen);
      setStatus('Genie replied.');
    } catch (err) {
      const e = err instanceof ApiError ? err : new ApiError(0, 'NETWORK', 'Connection problem.');
      if (!started) {
        // Nothing reached Genie: safe to offer a retry of the same message.
        setTurns((list) => {
          const copy = list.slice(0, -1);
          const u = copy.at(-1);
          if (u) copy[copy.length - 1] = { ...u, failedToSend: true };
          return [
            ...copy,
            {
              ...emptyAssistant(),
              streaming: false,
              errors: [{ code: e.code, message: friendly(e), recoverable: true }],
            },
          ];
        });
      } else {
        patchLast((t) => ({
          ...t,
          streaming: false,
          errors: [
            ...t.errors,
            {
              code: 'STREAM_INTERRUPTED',
              message:
                'The connection dropped mid-answer. Steps shown above may have completed; your cart shows the current state.',
              recoverable: false,
            },
          ],
        }));
      }
      absorb(seen);
      void onCartChanged();
      setStatus('Message failed.');
    } finally {
      abortRef.current = null;
      setBusy(false);
      void onConversations();
      void syncState(id);
    }
  };

  /** Approve / decline on screen: trusted server path, bound to this action handle. */
  const decide = async (actionId: string, decision: 'approve' | 'decline') => {
    if (!convId || deciding) return;
    setDeciding(actionId);
    stick.current = true;
    try {
      const r = await api<{ events: GenieEvent[] }>(
        'POST',
        `/genie/conversations/${convId}/actions/${actionId}`,
        { decision },
      );
      let turn = { ...emptyAssistant(), streaming: false };
      for (const e of r.events) turn = applyEvent(turn, e);
      setTurns((t) => [
        ...t,
        { ...userTurn(decision === 'approve' ? 'Approved on screen' : 'Declined on screen') },
        turn,
      ]);
      absorb(r.events);
      setStatus(decision === 'approve' ? 'Approved.' : 'Declined.');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'NO_PENDING_ACTION') {
        setExpired((s) => new Set(s).add(actionId));
        setLiveAction(null);
      } else {
        setTurns((t) => [
          ...t,
          {
            ...emptyAssistant(),
            streaming: false,
            errors: [
              {
                code: (err as ApiError).code ?? 'ERROR',
                message: friendly(err),
                recoverable: true,
              },
            ],
          },
        ]);
      }
      void onCartChanged();
    } finally {
      setDeciding(null);
      void syncState(convId);
    }
  };

  const review = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    stick.current = true;
    try {
      const id = await ensureConversation();
      const r = await api<{ events: GenieEvent[] }>(
        'POST',
        `/genie/conversations/${id}/preview`,
        {},
      );
      let turn = { ...emptyAssistant(), streaming: false };
      for (const e of r.events) turn = applyEvent(turn, e);
      setTurns((t) => [...t, userTurn('Review my order'), turn]);
      absorb(r.events);
    } catch (err) {
      setTurns((t) => [
        ...t,
        {
          ...emptyAssistant(),
          streaming: false,
          errors: [
            { code: (err as ApiError).code ?? 'ERROR', message: friendly(err), recoverable: true },
          ],
        },
      ]);
    } finally {
      setBusy(false);
      void syncState(convId);
    }
  }, [busy, convId, ensureConversation, absorb, syncState]);

  useEffect(() => {
    const on = () => void review();
    window.addEventListener(REVIEW_EVENT, on);
    return () => window.removeEventListener(REVIEW_EVENT, on);
  }, [review]);

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send(draft);
    }
  };

  const title = conversations.find((c) => c.id === convId)?.title ?? 'New conversation';
  const lastUser = [...turns].reverse().find((t) => t.role === 'user');

  return (
    <section className="chat" aria-labelledby="chat-h">
      <header className="chat-head">
        <h1 id="chat-h" className="chat-title">
          {convId ? title : 'Genie'}
        </h1>
        <div className="applied" aria-label="Preferences Genie applies">
          <span className="tag">
            <DietMark
              vegType={
                profile.diet === 'nonveg' ? 'nonveg' : profile.diet === 'eggetarian' ? 'egg' : 'veg'
              }
            />
            {DIET_LABEL[profile.diet]}
          </span>
          {profile.allergens.map((a) => (
            <span key={a} className="tag tag-warn">
              No {allergenLabel(a).toLowerCase()}
            </span>
          ))}
          {profile.default_budget_inr ? (
            <span className="tag">Budget {inr(profile.default_budget_inr)}</span>
          ) : null}
          {limit !== null ? (
            <span className="tag tag-strong">Limit {inr(limit)} (this chat)</span>
          ) : null}
        </div>
      </header>

      <div
        className="log"
        ref={logRef}
        role="log"
        aria-label="Conversation with Genie"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {loading ? (
          <div className="center muted" role="status">
            <span className="spinner" aria-hidden="true" /> Loading conversation…
          </div>
        ) : loadError ? (
          <Notice tone="error">{loadError}</Notice>
        ) : turns.length === 0 ? (
          <EmptyState profile={profile} onPick={(s) => void send(s)} />
        ) : (
          turns.map((t, i) =>
            t.role === 'user' ? (
              <div key={t.id} className="msg msg-user">
                <p>{t.text}</p>
                {t.failedToSend && i === turns.length - 2 ? (
                  <button
                    type="button"
                    className="link small"
                    onClick={() => {
                      setTurns((list) => list.slice(0, -2));
                      void send(t.text);
                    }}
                  >
                    <Icon name="refresh" size={14} /> Retry
                  </button>
                ) : null}
              </div>
            ) : (
              <AssistantTurn
                key={t.id}
                turn={t}
                live={liveAction}
                expired={expired}
                deciding={deciding}
                profile={profile}
                onDecide={(id, d) => void decide(id, d)}
                onCartChanged={onCartChanged}
                onRetry={
                  i === turns.length - 1 &&
                  lastUser &&
                  t.tools.length === 0 &&
                  t.errors.some((e) => RETRYABLE.has(e.code))
                    ? () => {
                        setTurns((list) => list.slice(0, -2));
                        void send(lastUser.text);
                      }
                    : null
                }
              />
            ),
          )
        )}
      </div>

      <div className="sr-only" role="status" aria-live="polite">
        {status}
      </div>

      <form
        className="composer"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          void send(draft);
        }}
      >
        <label htmlFor="composer-input" className="sr-only">
          Message Genie
        </label>
        <textarea
          id="composer-input"
          rows={1}
          maxLength={2000}
          placeholder="Ask for a dish, a budget, a cuisine…"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          enterKeyHint="send"
        />
        {busy && abortRef.current ? (
          <Button
            variant="secondary"
            onClick={() => abortRef.current?.abort()}
            aria-label="Stop generating"
          >
            <Icon name="stop" /> <span className="hide-mobile">Stop</span>
          </Button>
        ) : (
          <Button
            type="submit"
            variant="primary"
            disabled={!draft.trim() || busy}
            aria-label="Send message"
          >
            <Icon name="send" /> <span className="hide-mobile">Send</span>
          </Button>
        )}
      </form>
    </section>
  );
}

const RETRYABLE = new Set([
  'RATE_LIMITED',
  'PROVIDER_BUSY',
  'PROVIDER_ERROR',
  'TIMEOUT',
  'NETWORK',
  'CONVERSATION_BUSY',
  'HTTP_502',
  'HTTP_503',
  'GENIE_UNAVAILABLE',
]);

function friendly(err: unknown): string {
  if (!(err instanceof ApiError)) return 'Something went wrong. Please try again.';
  switch (err.code) {
    case 'RATE_LIMITED':
      return 'You are sending requests quickly. Please wait a moment and try again.';
    case 'CONVERSATION_BUSY':
      return 'Genie is still finishing the previous message in this conversation.';
    case 'CONVERSATION_FULL':
      return 'This conversation is full. Start a new conversation.';
    case 'GENIE_UNAVAILABLE':
      return 'Genie is not available on this server right now. You can still browse your cart and orders.';
    case 'NETWORK':
      return 'Could not reach Twiggy. Check your connection and try again.';
    default:
      return err.status >= 500
        ? 'The server is unavailable right now. Please try again shortly.'
        : err.message;
  }
}

function EmptyState({ profile, onPick }: { profile: Profile; onPick: (s: string) => void }) {
  const [recent, setRecent] = useState<OrderSummary[]>([]);
  useEffect(() => {
    api<{ orders: OrderSummary[] }>('GET', '/orders?limit=5')
      .then((r) => {
        const seen = new Set<string>();
        setRecent(
          r.orders
            .filter(
              (o) =>
                o.status !== 'CANCELLED' && !seen.has(o.restaurant.id) && seen.add(o.restaurant.id),
            )
            .slice(0, 2),
        );
      })
      .catch(() => undefined);
  }, []);
  return (
    <div className="empty">
      <div className="empty-mark" aria-hidden="true">
        <Icon name="spark" size={28} />
      </div>
      <h2>What would you like to eat?</h2>
      <p className="muted">
        Genie searches live menus in {profile.city} and only suggests dishes that fit your profile.
        Nothing is ordered until you confirm.
      </p>
      <div className="suggestions" role="list">
        {SUGGESTIONS.map((s) => (
          <button
            key={s}
            type="button"
            role="listitem"
            className="suggestion"
            onClick={() => onPick(s)}
          >
            {s}
          </button>
        ))}
      </div>
      {recent.length ? (
        <div className="again">
          <h3>Order again</h3>
          <p className="hint">
            Genie re-checks today&apos;s menu, prices and your restrictions first.
          </p>
          <div className="suggestions">
            {recent.map((o) => (
              <button
                key={o.order_id}
                type="button"
                className="suggestion suggestion-quiet"
                onClick={() =>
                  onPick(`I'd like to order again from ${o.restaurant.name}. What do you suggest?`)
                }
              >
                <Icon name="refresh" size={14} /> {o.restaurant.name}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function AssistantTurn({
  turn,
  live,
  expired,
  deciding,
  profile,
  onDecide,
  onCartChanged,
  onRetry,
}: {
  turn: Turn;
  live: string | null;
  expired: Set<string>;
  deciding: string | null;
  profile: Profile;
  onDecide: (id: string, d: 'approve' | 'decline') => void;
  onCartChanged: () => Promise<void>;
  onRetry: (() => void) | null;
}) {
  const waiting = turn.streaming && !turn.text && turn.tools.length === 0;
  return (
    <div className="msg msg-genie" aria-busy={turn.streaming || undefined}>
      <div className="avatar" aria-hidden="true">
        <Icon name="spark" size={16} />
      </div>
      <div className="msg-body">
        {turn.tools.length ? <Trace turn={turn} /> : null}
        {turn.dishes.length ? (
          <DishGrid dishes={turn.dishes} onCartChanged={onCartChanged} />
        ) : null}
        {waiting ? (
          <p className="typing" aria-label="Genie is thinking">
            <span />
            <span />
            <span />
          </p>
        ) : null}
        {turn.text ? <Prose text={turn.text} /> : null}
        {turn.order ? <OrderPlacedCard order={turn.order} /> : null}
        {turn.action ? (
          <ActionView
            card={turn.action}
            active={live === turn.action.action_id && !expired.has(turn.action.action_id)}
            expired={expired.has(turn.action.action_id)}
            busy={deciding === turn.action.action_id}
            disabled={deciding !== null}
            profile={profile}
            onDecide={onDecide}
          />
        ) : null}
        {turn.errors.map((e, i) => (
          <Notice key={i} tone={e.code === 'STOPPED' ? 'info' : 'warn'}>
            {e.message}
            {onRetry && i === turn.errors.length - 1 ? (
              <>
                {' '}
                <button type="button" className="link" onClick={onRetry}>
                  Try again
                </button>
              </>
            ) : null}
          </Notice>
        ))}
        {turn.usage ? (
          <p className="meta" title="Measured on the server for this turn">
            {turn.usage.model} · {(turn.usage.total_ms / 1000).toFixed(1)} s ·{' '}
            {turn.usage.tool_calls} tool call
            {turn.usage.tool_calls === 1 ? '' : 's'}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** Model text rendered as plain paragraphs and simple lists (no HTML from the model). */
function Prose({ text }: { text: string }) {
  const blocks = text.trim().split(/\n{2,}/);
  return (
    <div className="prose">
      {blocks.map((b, i) => {
        const lines = b.split('\n');
        if (lines.every((l) => /^\s*([-*•]|\d+\.)\s+/.test(l))) {
          return (
            <ul key={i}>
              {lines.map((l, j) => (
                <li key={j}>{strip(l.replace(/^\s*([-*•]|\d+\.)\s+/, ''))}</li>
              ))}
            </ul>
          );
        }
        return <p key={i}>{lines.map((l, j) => (j ? [<br key={j} />, strip(l)] : strip(l)))}</p>;
      })}
    </div>
  );
}
const strip = (s: string) => s.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1');

function Trace({ turn }: { turn: Turn }) {
  const running = turn.tools.find((t) => t.status === 'running');
  const total = turn.tools.reduce((a, t) => a + (t.duration_ms ?? 0), 0);
  return (
    <details className="trace" open={turn.streaming || undefined}>
      <summary>
        <span className="trace-badge">MCP</span>
        {running ? (
          <>
            <span className="spinner spinner-sm" aria-hidden="true" /> {running.label}…
          </>
        ) : (
          <>
            {turn.tools.length} tool call{turn.tools.length === 1 ? '' : 's'}
            {total ? ` · ${total < 1000 ? `${total} ms` : `${(total / 1000).toFixed(1)} s`}` : ''}
            {turn.tools.some((t) => t.status === 'failed') ? ' · some steps were refused' : ''}
          </>
        )}
        <Icon name="chevron" size={14} />
      </summary>
      <ol className="steps">
        {turn.tools.map((s) => (
          <li key={s.call_id} className={`step step-${s.status}`}>
            <span className="step-icon" aria-hidden="true">
              {s.status === 'running' ? (
                <span className="spinner spinner-sm" />
              ) : (
                <Icon
                  name={s.status === 'failed' ? 'alert' : (TOOL_ICON[s.tool] ?? 'spark')}
                  size={14}
                />
              )}
            </span>
            <div className="step-main">
              <div className="step-line">
                <span className="step-label">{s.label}</span>
                <span className="sr-only">
                  {s.status === 'running'
                    ? 'in progress'
                    : s.status === 'done'
                      ? 'completed'
                      : 'failed'}
                </span>
                {s.duration_ms !== undefined ? (
                  <span className="step-ms">{s.duration_ms} ms</span>
                ) : null}
              </div>
              {s.summary ? <div className="step-sum">{s.summary}</div> : null}
              {s.status === 'failed' ? (
                <div className="step-sum step-err">
                  {s.code}: {s.message}
                </div>
              ) : null}
              <div className="step-tech">
                <code>{s.tool}</code>
                {s.args && Object.keys(s.args).length ? (
                  <code className="args">{JSON.stringify(s.args)}</code>
                ) : null}
              </div>
            </div>
          </li>
        ))}
      </ol>
    </details>
  );
}

function DishGrid({
  dishes,
  onCartChanged,
}: {
  dishes: DishCard[];
  onCartChanged: () => Promise<void>;
}) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? dishes : dishes.slice(0, 4);
  return (
    <div className="dishes">
      <div className="dish-grid">
        {shown.map((d) => (
          <DishTile key={d.dish_id} dish={d} onCartChanged={onCartChanged} />
        ))}
      </div>
      {dishes.length > 4 ? (
        <button
          type="button"
          className="link small"
          onClick={() => setShowAll(!showAll)}
          aria-expanded={showAll}
        >
          {showAll ? 'Show fewer' : `Show all ${dishes.length} matches`}
        </button>
      ) : null}
    </div>
  );
}

function DishTile({ dish, onCartChanged }: { dish: DishCard; onCartChanged: () => Promise<void> }) {
  const [state, setState] = useState<'idle' | 'busy' | 'added' | 'conflict'>('idle');
  const [error, setError] = useState<string | null>(null);
  const add = async (replace: boolean) => {
    setState('busy');
    setError(null);
    try {
      await api('POST', '/cart/items', {
        dish_id: dish.dish_id,
        quantity: 1,
        mode: 'add',
        replace_cart: replace,
      });
      setState('added');
      await onCartChanged();
      window.dispatchEvent(new Event('genie:cart-epoch'));
    } catch (err) {
      if (err instanceof ApiError && err.code === 'CART_RESTAURANT_CONFLICT') setState('conflict');
      else {
        setState('idle');
        setError(err instanceof ApiError ? err.message : 'Could not add this dish.');
      }
    }
  };
  return (
    <article className="dish" aria-label={`${dish.name}, ${inr(dish.price_inr)}`}>
      <div className="dish-body">
        <div className="dish-top">
          <DietMark vegType={dish.veg_type} />
          <h3 className="dish-name">{dish.name}</h3>
        </div>
        <p className="dish-rest">
          {dish.restaurant.name}
          {dish.restaurant.cuisine ? ` · ${dish.restaurant.cuisine}` : ''}
        </p>
        <div className="dish-facts">
          <strong className="price">{inr(dish.price_inr)}</strong>
          {dish.rating !== null ? (
            <span className="fact" title="Dish rating">
              <Icon name="star" size={13} /> {dish.rating.toFixed(1)}
            </span>
          ) : null}
          {dish.eta_minutes !== null ? (
            <span className="fact" title="Estimated delivery time">
              <Icon name="clock" size={13} /> ~{dish.eta_minutes} min
            </span>
          ) : null}
          <Spice level={dish.spice_level} />
        </div>
        <p className="dish-allergens">
          {dish.jain_friendly ? <span className="mini">Jain-friendly</span> : null}
          {dish.recorded_allergens.length ? (
            <span className="mini mini-warn">
              Contains (recorded): {dish.recorded_allergens.map(allergenLabel).join(', ')}
            </span>
          ) : (
            <span className="mini">No allergens recorded</span>
          )}
          {dish.restaurant.is_open === false ? (
            <span className="mini mini-warn">Closed now</span>
          ) : null}
        </p>
        {state === 'conflict' ? (
          <div className="inline-confirm" role="alert">
            <p>Your cart has dishes from another restaurant. Replace that cart with this dish?</p>
            <div className="row">
              <Button size="sm" variant="primary" onClick={() => void add(true)}>
                Replace cart
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setState('idle')}>
                Keep my cart
              </Button>
            </div>
          </div>
        ) : (
          <Button
            size="sm"
            variant={state === 'added' ? 'ghost' : 'secondary'}
            busy={state === 'busy'}
            disabled={dish.restaurant.is_open === false}
            onClick={() => void add(false)}
            aria-label={`Add ${dish.name} to cart`}
          >
            {state === 'added' ? (
              <>
                <Icon name="check" size={14} /> Added
              </>
            ) : (
              <>
                <Icon name="plus" size={14} /> Add
              </>
            )}
          </Button>
        )}
        {error ? <p className="field-error">{error}</p> : null}
      </div>
    </article>
  );
}

function ActionView({
  card,
  active,
  expired,
  busy,
  disabled,
  profile,
  onDecide,
}: {
  card: ActionCard;
  active: boolean;
  expired: boolean;
  busy: boolean;
  disabled: boolean;
  profile: Profile;
  onDecide: (id: string, d: 'approve' | 'decline') => void;
}) {
  const inactive = !active ? (
    <p className="card-inactive">
      <Icon name="clock" size={14} />{' '}
      {expired
        ? 'This request expired or was already handled. Press “Review order” for a fresh preview.'
        : 'No longer active: it was answered, or the cart changed since. A new preview is needed.'}
    </p>
  ) : null;
  const buttons = (approve: string, decline: string) =>
    active ? (
      <div className="card-actions">
        <Button
          variant="primary"
          busy={busy}
          disabled={disabled}
          onClick={() => onDecide(card.action_id, 'approve')}
        >
          {approve}
        </Button>
        <Button
          variant="ghost"
          disabled={disabled}
          onClick={() => onDecide(card.action_id, 'decline')}
        >
          {decline}
        </Button>
      </div>
    ) : (
      inactive
    );

  if (card.kind === 'preview') {
    const p = card.preview;
    return (
      <section
        className={`card card-preview ${active ? '' : 'is-inactive'}`}
        aria-labelledby={`pv-${card.action_id}`}
      >
        <header className="card-head">
          <Icon name="receipt" />
          <h3 id={`pv-${card.action_id}`}>Confirm your order</h3>
          <span className="badge">Simulated delivery</span>
        </header>
        <p className="card-rest">{p.restaurant.name}</p>
        <table className="lines">
          <caption className="sr-only">Order items</caption>
          <tbody>
            {p.lines.map((l) => (
              <tr key={l.dish_id}>
                <td className="q">{l.quantity}×</td>
                <td>{l.name}</td>
                <td className="num">{inr(l.line_total_inr)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={2}>Subtotal</td>
              <td className="num">{inr(p.subtotal_inr)}</td>
            </tr>
            <tr>
              <td colSpan={2}>Delivery fee</td>
              <td className="num">{inr(p.delivery_fee_inr)}</td>
            </tr>
            <tr>
              <td colSpan={2}>Taxes</td>
              <td className="num">{inr(p.taxes_inr)}</td>
            </tr>
            <tr className="total">
              <td colSpan={2}>Total</td>
              <td className="num">{inr(p.total_inr)}</td>
            </tr>
          </tfoot>
        </table>
        <dl className="facts">
          <div>
            <dt>Deliver to</dt>
            <dd>{profile.delivery.address_label}</dd>
          </div>
          <div>
            <dt>Estimated arrival</dt>
            <dd>~{p.eta_minutes} min (estimate)</dd>
          </div>
          {p.expires_at ? (
            <div>
              <dt>Preview valid until</dt>
              <dd>
                {new Date(p.expires_at).toLocaleTimeString('en-IN', {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </dd>
            </div>
          ) : null}
        </dl>
        {buttons(`Confirm & place order · ${inr(p.total_inr)}`, 'Not now')}
      </section>
    );
  }
  if (card.kind === 'approval') {
    const title =
      card.code === 'high_value_over_2000'
        ? 'Large order: above ₹2,000'
        : 'Over your default budget';
    return (
      <section
        className={`card card-approval ${active ? '' : 'is-inactive'}`}
        aria-labelledby={`ap-${card.action_id}`}
      >
        <header className="card-head">
          <Icon name="alert" />
          <h3 id={`ap-${card.action_id}`}>{title}</h3>
          <span className="badge badge-amber">Extra approval</span>
        </header>
        <p>
          {card.code === 'high_value_over_2000'
            ? 'Orders above ₹2,000 need their own approval, separate from any budget approval.'
            : `This order is above your default budget${profile.default_budget_inr ? ` of ${inr(profile.default_budget_inr)}` : ''}.`}
        </p>
        <p className="amount">
          Order total <strong>{inr(card.total_inr)}</strong>
        </p>
        <p className="hint">
          {card.remaining > 1
            ? `${card.remaining} separate approvals are needed. After them you will still see the final preview to confirm.`
            : 'After this approval you will see the final preview and confirm it separately.'}
        </p>
        {buttons('Approve this amount', 'Decline')}
      </section>
    );
  }
  if (card.kind === 'confirm') {
    return (
      <section className={`card card-approval ${active ? '' : 'is-inactive'}`}>
        <header className="card-head">
          <Icon name={card.confirm === 'cancel_order' ? 'x' : 'cart'} />
          <h3>{card.confirm === 'cancel_order' ? 'Cancel this order?' : 'Replace your cart?'}</h3>
        </header>
        <p>{card.message}</p>
        {buttons(
          card.confirm === 'cancel_order' ? 'Yes, cancel the order' : 'Replace cart',
          card.confirm === 'cancel_order' ? 'Keep the order' : 'Keep my cart',
        )}
      </section>
    );
  }
  return (
    <section className={`card card-approval ${active ? '' : 'is-inactive'}`}>
      <header className="card-head">
        <Icon name="clock" />
        <h3>Waiting for your decision</h3>
      </header>
      <p>
        {card.pendingKind === 'final_order'
          ? `An order${card.total_inr ? ` of ${inr(card.total_inr)}` : ''} is ready to place. Check the items in your cart.`
          : card.pendingKind === 'approvals'
            ? `An extra approval${card.total_inr ? ` for ${inr(card.total_inr)}` : ''} is waiting.`
            : 'A confirmation is waiting.'}
      </p>
      {buttons(card.pendingKind === 'final_order' ? 'Confirm & place order' : 'Approve', 'Decline')}
    </section>
  );
}

function OrderPlacedCard({
  order,
}: {
  order: { order_id: string; total_inr: number; eta_minutes: number | null; replayed: boolean };
}) {
  return (
    <section className="card card-placed" aria-label="Order placed">
      <header className="card-head">
        <Icon name="check" />
        <h3>Order placed</h3>
        <span className="badge">Simulated</span>
      </header>
      <p>
        <code>{order.order_id}</code> · {inr(order.total_inr)}
        {order.eta_minutes !== null ? ` · arriving in about ${order.eta_minutes} min` : ''}
      </p>
      <a className="btn btn-secondary btn-sm" href={href({ page: 'orders', id: order.order_id })}>
        <Icon name="pin" size={14} /> Track order
      </a>
    </section>
  );
}
