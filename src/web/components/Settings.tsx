import type { FormEvent } from 'react';
import { useState } from 'react';

import type { Cart, Profile } from '../lib/api';
import { ApiError, CITIES, api } from '../lib/api';
import type { ProfileDraft } from './ProfileFields';
import { ProfileFields, budgetValue } from './ProfileFields';
import { Button, Notice } from './ui';

export function Settings({
  profile,
  onProfile,
  onSignedOut,
}: {
  profile: Profile;
  onProfile: (p: Profile) => void;
  onSignedOut: () => void;
}) {
  const [draft, setDraft] = useState<ProfileDraft>({
    city: profile.city,
    diet: profile.diet,
    allergens: profile.allergens,
    budget: profile.default_budget_inr ? String(profile.default_budget_inr) : '',
  });
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error' | 'warn'; text: string } | null>(null);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      const r = await api<{ profile: Profile; cart: Cart }>('PATCH', '/profile', {
        city: draft.city,
        diet: draft.diet,
        allergens: draft.allergens,
        default_budget_inr: budgetValue(draft.budget),
      });
      onProfile(r.profile);
      const bad = r.cart.lines.filter((l) => !l.compatible).length;
      setMsg(
        bad
          ? {
              tone: 'warn',
              text: `Saved. ${bad} item${bad === 1 ? '' : 's'} in your cart no longer fit${bad === 1 ? 's' : ''} and must be removed before checkout.`,
            }
          : { tone: 'ok', text: 'Preferences saved. Genie applies them from your next message.' },
      );
    } catch (err) {
      setMsg({ tone: 'error', text: err instanceof ApiError ? err.message : 'Could not save.' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="page" aria-labelledby="settings-h">
      <h1 id="settings-h">Profile & settings</h1>
      <form className="panel" onSubmit={(e) => void save(e)}>
        <h2>Food preferences</h2>
        <p className="muted">
          The server applies these to every search, cart change and checkout. Genie cannot override
          them.
        </p>
        <ProfileFields draft={draft} onChange={setDraft} idPrefix="st" />
        {profile.unverifiable_allergens.length ? (
          <Notice tone="warn">
            The catalogue does not record {profile.unverifiable_allergens.join(', ')}, so dishes
            cannot be checked for {profile.unverifiable_allergens.length === 1 ? 'it' : 'them'} and
            are blocked.
          </Notice>
        ) : null}
        {msg ? <Notice tone={msg.tone}>{msg.text}</Notice> : null}
        <Button type="submit" variant="primary" busy={saving}>
          Save preferences
        </Button>
      </form>

      <Addresses profile={profile} onProfile={onProfile} />
      <HistoryToggle profile={profile} onProfile={onProfile} />
      <Sessions onSignedOut={onSignedOut} />
    </section>
  );
}

function Addresses({ profile, onProfile }: { profile: Profile; onProfile: (p: Profile) => void }) {
  const [label, setLabel] = useState('Home');
  const [line1, setLine1] = useState('');
  const [city, setCity] = useState(profile.city);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ profile: Profile }>('POST', '/profile/addresses', {
        label,
        line1,
        city,
        make_default: true,
      });
      onProfile(r.profile);
      setLine1('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save the address.');
    } finally {
      setBusy(false);
    }
  };
  const remove = async (id: string) => {
    try {
      const r = await api<{ profile: Profile }>('DELETE', `/profile/addresses/${id}`);
      onProfile(r.profile);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not delete the address.');
    }
  };

  return (
    <div className="panel">
      <h2>Delivery address</h2>
      <p className="muted">
        Currently delivering to <strong>{profile.delivery.address_label}</strong>
        {profile.delivery.simulated ? ' (simulated location used for delivery-time estimates)' : ''}
        .
      </p>
      {profile.addresses.length ? (
        <ul className="addr-list">
          {profile.addresses.map((a) => (
            <li key={a.id}>
              <div>
                <strong>{a.label}</strong>{' '}
                {a.is_default ? <span className="mini">Default</span> : null}
                <span className="muted small">
                  {a.line1}, {a.city}
                </span>
              </div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void remove(a.id)}
                aria-label={`Delete address ${a.label}`}
              >
                Delete
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <form className="addr-form" onSubmit={(e) => void add(e)}>
        <div className="field-row">
          <div className="field">
            <label htmlFor="addr-label">Label</label>
            <input
              id="addr-label"
              required
              maxLength={40}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="addr-city">City</label>
            <select id="addr-city" value={city} onChange={(e) => setCity(e.target.value)}>
              {CITIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="field">
          <label htmlFor="addr-line">Address</label>
          <input
            id="addr-line"
            required
            maxLength={200}
            placeholder="Street, area"
            value={line1}
            onChange={(e) => setLine1(e.target.value)}
          />
          <p className="hint">Used as the delivery label. Delivery itself is simulated.</p>
        </div>
        {error ? <Notice tone="error">{error}</Notice> : null}
        <Button type="submit" busy={busy}>
          Add address
        </Button>
      </form>
    </div>
  );
}

function Sessions({ onSignedOut }: { onSignedOut: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="panel">
      <h2>Sessions</h2>
      <p className="muted">
        Sign out here, or end every session and revoke all MCP tokens for this account.
      </p>
      <div className="row">
        <Button onClick={() => void api('POST', '/auth/logout', {}).finally(onSignedOut)}>
          Sign out
        </Button>
        <Button
          variant="danger"
          busy={busy}
          onClick={() => {
            setBusy(true);
            void api('POST', '/auth/logout-all', {}).finally(onSignedOut);
          }}
        >
          Sign out everywhere
        </Button>
      </div>
    </div>
  );
}

/** M7A: lets the user turn history-based suggestions off (and on again). */
function HistoryToggle({
  profile,
  onProfile,
}: {
  profile: Profile;
  onProfile: (p: Profile) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = async (on: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ profile: Profile }>('PATCH', '/profile', { use_order_history: on });
      onProfile(r.profile);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save this setting.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="panel">
      <h2>Suggestions from your orders</h2>
      <label className="switch-row">
        <input
          type="checkbox"
          checked={profile.use_order_history}
          disabled={busy}
          onChange={(e) => void toggle(e.target.checked)}
        />
        <span>
          Use my delivered orders to suggest dishes (Browse page and when I ask Genie for a
          recommendation or a repeat)
        </span>
      </label>
      <p className="hint">
        Only your own orders are used. Suggestions are rechecked against your current diet,
        allergies, budget and open restaurants, and nothing is ever ordered automatically.
      </p>
      {error ? <p className="field-error">{error}</p> : null}
    </div>
  );
}
