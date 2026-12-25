import { useEffect, useRef, useState } from 'react';

import type { OrderDetail, OrderStatus, OrderSummary, Track } from '../lib/api';
import { ApiError, api } from '../lib/api';
import { STATUS_LABEL, clock, inr, relTime } from '../lib/format';
import { href } from '../lib/router';
import { Button, DietMark, Icon, Notice, OrderRef } from './ui';

const FLOW: OrderStatus[] = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

export function Orders({ orderId }: { orderId: string | null }) {
  return orderId ? <OrderDetailView id={orderId} /> : <OrderList />;
}

function OrderList() {
  const [orders, setOrders] = useState<OrderSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ orders: OrderSummary[] }>('GET', '/orders?limit=30')
      .then((r) => setOrders(r.orders))
      .catch(() => setError('Could not load your orders.'));
  }, []);
  return (
    <section className="page" aria-labelledby="orders-h">
      <h1 id="orders-h">Your orders</h1>
      <p className="muted">All orders and deliveries in this demo are simulated.</p>
      {error ? <Notice tone="error">{error}</Notice> : null}
      {orders === null && !error ? <p className="muted">Loading…</p> : null}
      {orders?.length === 0 ? (
        <div className="cart-empty">
          <Icon name="bag" size={28} />
          <p>No orders yet.</p>
          <a className="btn btn-primary" href="#/chat">
            Ask Genie for something to eat
          </a>
        </div>
      ) : null}
      <ul className="order-list">
        {orders?.map((o) => (
          <li key={o.order_id}>
            <a href={href({ page: 'orders', id: o.order_id })} className="order-row">
              <div>
                <strong>{o.restaurant.name}</strong>
                <span className="muted small">
                  {o.item_count} item{o.item_count === 1 ? '' : 's'} · {relTime(o.placed_at)} ·{' '}
                  <OrderRef id={o.order_id} />
                </span>
              </div>
              <div className="order-row-end">
                <span className={`status status-${o.status.toLowerCase()}`}>
                  {STATUS_LABEL[o.status]}
                </span>
                <strong>{inr(o.total_inr)}</strong>
              </div>
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}

function OrderDetailView({ id }: { id: string }) {
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [track, setTrack] = useState<Track | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'live' | 'polling' | 'final'>('live');
  const [cancelAsk, setCancelAsk] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelMsg, setCancelMsg] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    api<{ order: OrderDetail }>('GET', `/orders/${id}`)
      .then((r) => {
        if (!alive) return;
        setOrder(r.order);
        setTrack(r.order);
      })
      .catch((e: unknown) =>
        setError(
          e instanceof ApiError && e.status === 404
            ? 'Order not found.'
            : 'Could not load this order.',
        ),
      );
    return () => {
      alive = false;
    };
  }, [id]);

  // Live status: server-sent events from the persisted lifecycle; polling if SSE fails.
  useEffect(() => {
    let es: EventSource | null = null;
    let stopped = false;
    const terminal = (t: Track) => t.status === 'DELIVERED' || t.status === 'CANCELLED';
    const poll = () => {
      if (stopped) return;
      setMode('polling');
      const tick = async () => {
        try {
          const t = await api<Track>('GET', `/orders/${id}/track`);
          setTrack(t);
          if (terminal(t)) {
            setMode('final');
            return;
          }
        } catch {
          /* keep trying */
        }
        if (!stopped) pollRef.current = window.setTimeout(() => void tick(), 5000);
      };
      void tick();
    };
    if ('EventSource' in window) {
      es = new EventSource(`/api/orders/${id}/events`);
      es.addEventListener('track', (ev) => {
        const t = JSON.parse((ev as MessageEvent<string>).data) as Track;
        setTrack(t);
        if (terminal(t)) {
          setMode('final');
          es?.close();
        }
      });
      let failures = 0;
      es.onerror = () => {
        // EventSource reconnects by itself (with Last-Event-ID); fall back after repeated errors.
        if (es?.readyState === EventSource.CLOSED || ++failures >= 3) {
          es?.close();
          setTrack((t) => {
            if (!t || !terminal(t)) poll();
            return t;
          });
        }
      };
      es.onopen = () => {
        failures = 0;
      };
    } else poll();
    return () => {
      stopped = true;
      es?.close();
      if (pollRef.current) clearTimeout(pollRef.current);
    };
  }, [id]);

  const cancel = async () => {
    setCancelBusy(true);
    setCancelMsg(null);
    try {
      await api('POST', `/orders/${id}/cancel`, { reason: 'Cancelled in the app' });
      const t = await api<Track>('GET', `/orders/${id}/track`);
      setTrack(t);
      setCancelAsk(false);
    } catch (err) {
      setCancelMsg(err instanceof ApiError ? err.message : 'Could not cancel this order.');
    } finally {
      setCancelBusy(false);
    }
  };

  if (error) {
    return (
      <section className="page">
        <a className="back" href="#/orders">
          ← All orders
        </a>
        <Notice tone="error">{error}</Notice>
      </section>
    );
  }
  if (!order || !track) {
    return (
      <section className="page">
        <p className="muted" role="status">
          <span className="spinner" aria-hidden="true" /> Loading order…
        </p>
      </section>
    );
  }

  const reached = new Map(track.status_history.map((h) => [h.status, h.at]));
  const cancelled = track.status === 'CANCELLED';
  const idx = FLOW.indexOf(track.status);

  return (
    <section className="page order-page" aria-labelledby="order-h">
      <a className="back" href="#/orders">
        ← All orders
      </a>
      <header className="order-head">
        <div>
          <h1 id="order-h">{order.restaurant.name}</h1>
          <p className="muted">
            placed {clock(order.placed_at)} · {inr(order.total_inr)}
          </p>
          <OrderRef id={order.order_id} full />
        </div>
        <div className="order-head-end">
          <span className={`status status-${track.status.toLowerCase()}`}>
            {STATUS_LABEL[track.status]}
          </span>
          <span className="badge">Simulated delivery</span>
        </div>
      </header>

      <div className="order-grid">
        <div className="panel">
          <h2>Live status</h2>
          <p className="sr-only" role="status" aria-live="polite">
            Order status: {STATUS_LABEL[track.status]}
          </p>
          {cancelled ? (
            <Notice tone="warn">
              This order was cancelled
              {order.cancelled_at || reached.get('CANCELLED')
                ? ` at ${clock(reached.get('CANCELLED') ?? order.cancelled_at!)}`
                : ''}
              .
            </Notice>
          ) : (
            <>
              <ol className="timeline">
                {FLOW.map((s, i) => (
                  <li
                    key={s}
                    className={i < idx ? 'done' : i === idx ? 'current' : ''}
                    aria-current={i === idx ? 'step' : undefined}
                  >
                    <span className="dot" aria-hidden="true">
                      {i < idx || (i === idx && s === 'DELIVERED') ? (
                        <Icon name="check" size={12} />
                      ) : null}
                    </span>
                    <span className="tl-label">{STATUS_LABEL[s]}</span>
                    <span className="tl-time">{reached.get(s) ? clock(reached.get(s)!) : ''}</span>
                  </li>
                ))}
              </ol>
              {track.status !== 'DELIVERED' && track.eta_minutes_remaining !== null ? (
                <div className="eta">
                  <Icon name="clock" />
                  <dl className="eta-facts">
                    <div>
                      <dt>Estimated delivery time</dt>
                      <dd>~{order.eta_minutes} min (restaurant estimate)</dd>
                    </div>
                    <div>
                      <dt>{track.time_scale < 1 ? 'Demo clock' : 'Time left'}</dt>
                      <dd>
                        about <strong>{track.eta_minutes_remaining} min</strong> left
                        {track.estimated_delivery_at
                          ? ` (around ${clock(track.estimated_delivery_at)})`
                          : ''}
                        {track.time_scale < 1
                          ? `, because the simulation runs ${Math.round(1 / track.time_scale)}× faster`
                          : ''}
                      </dd>
                    </div>
                  </dl>
                </div>
              ) : null}
            </>
          )}
          <p className="hint">
            {mode === 'live'
              ? 'Updating live from the server.'
              : mode === 'polling'
                ? 'Live updates unavailable; refreshing every few seconds.'
                : 'Final status.'}
            {track.time_scale < 1
              ? ` Simulated delivery: status changes ${Math.round(1 / track.time_scale)}× faster than real time.`
              : ''}
          </p>

          {track.cancellable && !cancelled ? (
            cancelAsk ? (
              <div className="inline-confirm" role="alert">
                <p>Cancel this order? This cannot be undone.</p>
                <div className="row">
                  <Button
                    variant="danger"
                    size="sm"
                    busy={cancelBusy}
                    onClick={() => void cancel()}
                  >
                    Yes, cancel order
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setCancelAsk(false)}>
                    Keep order
                  </Button>
                </div>
              </div>
            ) : (
              <Button variant="ghost" onClick={() => setCancelAsk(true)}>
                Cancel order
              </Button>
            )
          ) : !cancelled && track.status !== 'DELIVERED' ? (
            <p className="hint">This order can no longer be cancelled.</p>
          ) : null}
          {cancelMsg ? <Notice tone="error">{cancelMsg}</Notice> : null}
        </div>

        <div className="panel">
          <h2>Items</h2>
          <table className="lines">
            <caption className="sr-only">Ordered items</caption>
            <tbody>
              {order.lines.map((l) => (
                <tr key={l.dish_id}>
                  <td className="q">{l.quantity}×</td>
                  <td>
                    <DietMark vegType={l.veg_type} /> {l.name}
                  </td>
                  <td className="num">{inr(l.line_total_inr)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={2}>Subtotal</td>
                <td className="num">{inr(order.subtotal_inr)}</td>
              </tr>
              <tr>
                <td colSpan={2}>Delivery fee</td>
                <td className="num">{inr(order.delivery_fee_inr)}</td>
              </tr>
              <tr>
                <td colSpan={2}>Taxes</td>
                <td className="num">{inr(order.taxes_inr)}</td>
              </tr>
              <tr className="total">
                <td colSpan={2}>Total</td>
                <td className="num">{inr(order.total_inr)}</td>
              </tr>
            </tfoot>
          </table>
          <dl className="facts">
            <div>
              <dt>Deliver to</dt>
              <dd>{order.delivery_address_label}</dd>
            </div>
            {order.approvals.length ? (
              <div>
                <dt>Your approvals</dt>
                <dd>
                  {order.approvals
                    .map((a) =>
                      a === 'high_value_over_2000'
                        ? 'Above ₹2,000'
                        : a === 'over_default_budget'
                          ? 'Over default budget'
                          : a,
                    )
                    .join(', ')}
                </dd>
              </div>
            ) : null}
          </dl>
        </div>
      </div>
    </section>
  );
}
