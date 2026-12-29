import { useState } from 'react';

import type { Cart, Profile } from '../lib/api';
import { ApiError, api, mutate as keyed } from '../lib/api';
import { allergenLabel, inr } from '../lib/format';
import { REVIEW_EVENT } from './Chat';
import { Button, DietMark, Icon, IconButton, Notice } from './ui';

/**
 * Live cart. Every number shown comes from the server's cart DTO; after each change the
 * panel re-renders the cart the server returns. The checkout total is computed only by the
 * server's preview ("Review order").
 */
export function CartPanel({
  cart,
  error,
  profile,
  conversationId,
  onCart,
  onRefresh,
  chatLimit,
}: {
  cart: Cart | null;
  error: string | null;
  profile: Profile;
  conversationId: string | null;
  onCart: (c: Cart) => void;
  onRefresh: () => Promise<void>;
  /** A hard limit this conversation took from the user's own words ("under ₹400"). */
  chatLimit: number | null;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [editingLimit, setEditingLimit] = useState(false);
  const [limitDraft, setLimitDraft] = useState('');

  const mutate = async (key: string, fn: () => Promise<{ cart: Cart }>) => {
    setBusy(key);
    setProblem(null);
    try {
      const r = await fn();
      onCart(r.cart);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : 'That change could not be saved.');
      await onRefresh(); // show the authoritative state after a failure
    } finally {
      setBusy(null);
    }
  };

  if (!cart) {
    return (
      <div className="cart-body">
        {error ? <Notice tone="error">{error}</Notice> : <p className="muted">Loading cart…</p>}
      </div>
    );
  }

  const empty = cart.lines.length === 0;
  const limit = cart.explicit_max_total_inr;
  const budget = cart.default_budget_inr;
  const unsafe = cart.lines.filter((l) => !l.compatible);

  return (
    <div className="cart-body">
      <div className="cart-head">
        <h2>Your cart</h2>
        {cart.restaurant ? (
          <p className="cart-rest">
            {cart.restaurant.name}
            {!cart.restaurant.is_open ? <span className="mini mini-warn">Closed now</span> : null}
          </p>
        ) : null}
      </div>

      {empty ? (
        <div className="cart-empty">
          <Icon name="cart" size={28} />
          <p>Your cart is empty.</p>
          <p className="hint">Ask Genie for something, or add a dish from its suggestions.</p>
        </div>
      ) : (
        <ul className="cart-lines">
          {cart.lines.map((l) => (
            <li key={l.dish_id} className={l.compatible ? '' : 'line-bad'}>
              <div className="line-top">
                <DietMark vegType={l.veg_type} />
                <span className="line-name">{l.name}</span>
                <span className="line-total">{inr(l.line_total_inr)}</span>
              </div>
              <div className="line-bottom">
                <span className="muted small">{inr(l.unit_price_inr)} each</span>
                <div className="stepper" role="group" aria-label={`Quantity of ${l.name}`}>
                  <IconButton
                    icon="minus"
                    label={`Decrease ${l.name}`}
                    disabled={busy !== null || l.quantity <= 1}
                    onClick={() =>
                      void mutate(l.dish_id, () =>
                        keyed('PATCH', `/cart/items/${l.dish_id}`, { quantity: l.quantity - 1 }),
                      )
                    }
                  />
                  <span className="qty" aria-live="polite">
                    {busy === l.dish_id ? (
                      <span className="spinner spinner-sm" aria-label="Updating" />
                    ) : (
                      l.quantity
                    )}
                  </span>
                  <IconButton
                    icon="plus"
                    label={`Increase ${l.name}`}
                    disabled={busy !== null || l.quantity >= 20}
                    onClick={() =>
                      void mutate(l.dish_id, () =>
                        keyed('PATCH', `/cart/items/${l.dish_id}`, { quantity: l.quantity + 1 }),
                      )
                    }
                  />
                  <IconButton
                    icon="trash"
                    label={`Remove ${l.name}`}
                    disabled={busy !== null}
                    onClick={() =>
                      void mutate(l.dish_id, () => keyed('DELETE', `/cart/items/${l.dish_id}`))
                    }
                  />
                </div>
              </div>
              {l.recorded_allergens.length ? (
                <p className="mini-line">
                  Recorded: {l.recorded_allergens.map(allergenLabel).join(', ')}
                </p>
              ) : null}
              {l.issues.map((i) => (
                <p key={i.code} className="field-error">
                  {i.detail}
                </p>
              ))}
            </li>
          ))}
        </ul>
      )}

      {!empty ? (
        <dl className="cart-sum">
          <div>
            <dt>Subtotal</dt>
            <dd>{inr(cart.subtotal_inr)}</dd>
          </div>
          {cart.eta_minutes !== null ? (
            <div>
              <dt>Estimated delivery</dt>
              <dd>~{cart.eta_minutes} min</dd>
            </div>
          ) : null}
          <p className="hint">Delivery fee and taxes are added in the preview.</p>
        </dl>
      ) : null}

      <div className="limits">
        <div className="limit-row">
          <span>Default budget</span>
          <strong>{budget !== null ? inr(budget) : 'not set'}</strong>
        </div>
        {budget !== null && !empty ? (
          <div className="meter-row">
            <meter
              min={0}
              max={budget}
              value={Math.min(cart.subtotal_inr, budget)}
              high={budget * 0.9}
              optimum={0}
              aria-label="Subtotal against default budget"
            />
            <span className="small muted">
              {cart.subtotal_inr <= budget
                ? `${inr(budget - cart.subtotal_inr)} left`
                : `${inr(cart.subtotal_inr - budget)} over (needs approval)`}
            </span>
          </div>
        ) : null}
        <div className="limit-row">
          <span>Order limit</span>
          {editingLimit ? null : (
            <button
              type="button"
              className="link small"
              onClick={() => (setLimitDraft(limit ? String(limit) : ''), setEditingLimit(true))}
            >
              {limit !== null ? `${inr(limit)} · change` : 'Set limit'}
            </button>
          )}
        </div>
        {editingLimit ? (
          <form
            className="limit-form"
            onSubmit={(e) => {
              e.preventDefault();
              const n = Number(limitDraft);
              void mutate('limit', () =>
                api('PUT', '/cart/spending-limit', {
                  max_total_inr: limitDraft.trim() === '' ? null : n,
                }),
              ).then(() => setEditingLimit(false));
            }}
          >
            <label htmlFor="limit-input" className="sr-only">
              Spending limit in rupees
            </label>
            <div className="input-prefix">
              <span aria-hidden="true">₹</span>
              <input
                id="limit-input"
                inputMode="numeric"
                value={limitDraft}
                placeholder="none"
                onChange={(e) => setLimitDraft(e.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
              />
            </div>
            <Button size="sm" type="submit" variant="primary" busy={busy === 'limit'}>
              Save
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setEditingLimit(false)}>
              Cancel
            </Button>
          </form>
        ) : null}
        {limit !== null ? (
          <p className="hint">A hard limit: Genie cannot raise it. Only you can change it here.</p>
        ) : null}
        {chatLimit !== null && chatLimit !== limit ? (
          <>
            <div className="limit-row">
              <span>Limit you gave in this chat</span>
              <strong>{inr(chatLimit)}</strong>
            </div>
            <p className="hint">
              Genie will not place an order above it. To change it, tell Genie a new amount.
            </p>
          </>
        ) : null}
      </div>

      {problem ? <Notice tone="error">{problem}</Notice> : null}
      {unsafe.length ? (
        <Notice tone="error">
          {unsafe.length === 1 ? 'One item no longer fits' : `${unsafe.length} items no longer fit`}{' '}
          your profile and must be removed before checkout.
        </Notice>
      ) : null}
      {cart.warnings.map((w) => (
        <Notice key={w.code} tone="warn">
          {w.detail}
        </Notice>
      ))}
      {profile.allergens.length ? (
        <p className="hint">Allergen checks use catalogue records, which can be incomplete.</p>
      ) : null}

      <Button
        variant="primary"
        size="lg"
        className="review-btn"
        disabled={empty || !cart.checkout_ready}
        onClick={() => window.dispatchEvent(new Event(REVIEW_EVENT))}
        title={conversationId ? undefined : 'Opens the preview in a new Genie conversation'}
      >
        Review order
      </Button>
      <p className="hint center">
        You will see the exact total and confirm before anything is placed.
      </p>
    </div>
  );
}
