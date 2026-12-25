import type { FormEvent } from 'react';
import { useState } from 'react';

import { ApiError, api } from '../lib/api';
import type { ProfileDraft } from './ProfileFields';
import { ProfileFields, budgetValue } from './ProfileFields';
import { Button, Icon, Logo, Notice } from './ui';

type Mode = 'start' | 'register' | 'login';

function randomSecret(n: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(bytes, (b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
}

export function Welcome({
  expired,
  onSignedIn,
}: {
  expired: boolean;
  onSignedIn: () => Promise<void>;
}) {
  const [mode, setMode] = useState<Mode>(expired ? 'login' : 'start');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [draft, setDraft] = useState<ProfileDraft>({
    city: 'Bengaluru',
    diet: 'veg',
    allergens: [],
    budget: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [guest, setGuest] = useState<{ email: string; password: string } | null>(null);

  const register = async (creds: { email: string; password: string }) => {
    await api('POST', '/auth/register', {
      email: creds.email,
      password: creds.password,
      city: draft.city,
      diet: draft.diet,
      allergens: draft.allergens,
      default_budget_inr: budgetValue(draft.budget),
    });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === 'login')
        await api('POST', '/auth/login', { email, password }, { quiet401: true });
      else await register({ email, password });
      await onSignedIn();
    } catch (err) {
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  };

  /** A brand-new isolated account for this visitor (never a shared demo login). */
  const quickStart = async () => {
    setBusy(true);
    setError(null);
    const creds = {
      email: `guest-${randomSecret(10)}@guest.twiggy.example`,
      password: randomSecret(16),
    };
    try {
      await register(creds);
      setGuest(creds);
    } catch (err) {
      setError(describe(err));
    } finally {
      setBusy(false);
    }
  };

  if (guest) {
    return (
      <main className="welcome">
        <section className="auth-card" aria-labelledby="guest-h">
          <Logo />
          <h1 id="guest-h">Your guest account is ready</h1>
          <p className="muted">
            It is yours alone: a fresh cart, orders and conversations. Save these details if you
            want to come back later; they are shown only now.
          </p>
          <dl className="creds">
            <dt>Email</dt>
            <dd>
              <code>{guest.email}</code>
            </dd>
            <dt>Password</dt>
            <dd>
              <code>{guest.password}</code>
            </dd>
          </dl>
          <Button variant="primary" size="lg" onClick={() => void onSignedIn()}>
            Start ordering with Genie
          </Button>
        </section>
      </main>
    );
  }

  return (
    <main className="welcome">
      <section className="hero" aria-labelledby="hero-h">
        <div className="brand-row">
          <Logo />
          <span className="brand-name">Twiggy Genie</span>
        </div>
        <h1 id="hero-h">
          Tell Genie what you feel like eating. <em>You</em> approve every order.
        </h1>
        <p className="lede">
          Genie searches a demo catalogue of restaurants in six Indian cities (from the Twiggy
          dataset), respects your diet, allergies and budget, fills your cart, and waits for your
          explicit confirmation before placing a simulated order.
        </p>
        <a className="btn btn-primary btn-sm only-mobile jump-start" href="#auth-card">
          Start with a guest account <span aria-hidden="true">↓</span>
        </a>
        <ul className="pillars">
          <li>
            <Icon name="shield" />
            <div>
              <strong>Rules enforced in code</strong>
              <span>Diet and recorded-allergen rules are checked by the server, not the AI.</span>
            </div>
          </li>
          <li>
            <Icon name="check" />
            <div>
              <strong>Nothing orders itself</strong>
              <span>A preview with the exact total needs your Confirm.</span>
            </div>
          </li>
          <li>
            <Icon name="plug" />
            <div>
              <strong>Open MCP tools</strong>
              <span>
                The same 8 tools Genie uses, for MCP clients that support Streamable HTTP with a
                bearer token.
              </span>
            </div>
          </li>
        </ul>
      </section>

      <section id="auth-card" className="auth-card" aria-labelledby="auth-h">
        {expired ? <Notice tone="warn">Your session expired. Please sign in again.</Notice> : null}
        {mode === 'start' ? (
          <>
            <h2 id="auth-h">Get started</h2>
            <p className="muted">Set your preferences once; you can change them any time.</p>
            <ProfileFields draft={draft} onChange={setDraft} idPrefix="qs" />
            {error ? <Notice tone="error">{error}</Notice> : null}
            <Button variant="primary" size="lg" busy={busy} onClick={() => void quickStart()}>
              Try it now with a guest account
            </Button>
            <p className="or">
              or{' '}
              <button type="button" className="link" onClick={() => setMode('register')}>
                create an account with email
              </button>{' '}
              ·{' '}
              <button type="button" className="link" onClick={() => setMode('login')}>
                sign in
              </button>
            </p>
          </>
        ) : (
          <form onSubmit={(e) => void submit(e)} noValidate={false}>
            <h2 id="auth-h">{mode === 'login' ? 'Sign in' : 'Create your account'}</h2>
            <div className="field">
              <label htmlFor="email">Email</label>
              <input
                id="email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="password">Password</label>
              <input
                id="password"
                type="password"
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                required
                minLength={mode === 'login' ? 1 : 10}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                aria-describedby={mode === 'register' ? 'pw-hint' : undefined}
              />
              {mode === 'register' ? (
                <p className="hint" id="pw-hint">
                  At least 10 characters.
                </p>
              ) : null}
            </div>
            {mode === 'register' ? (
              <ProfileFields draft={draft} onChange={setDraft} idPrefix="rg" />
            ) : null}
            {error ? <Notice tone="error">{error}</Notice> : null}
            <Button type="submit" variant="primary" size="lg" busy={busy}>
              {mode === 'login' ? 'Sign in' : 'Create account'}
            </Button>
            <p className="or">
              <button
                type="button"
                className="link"
                onClick={() => setMode(mode === 'login' ? 'register' : 'login')}
              >
                {mode === 'login'
                  ? 'New here? Create an account'
                  : 'Already have an account? Sign in'}
              </button>{' '}
              ·{' '}
              <button type="button" className="link" onClick={() => setMode('start')}>
                Quick start
              </button>
            </p>
          </form>
        )}
      </section>
      <footer className="welcome-foot">
        India AI Open 2026 entry. Deliveries are simulated; no real orders or payments are made.
      </footer>
    </main>
  );
}

function describe(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'INVALID_CREDENTIALS' || err.status === 401)
      return 'That email and password do not match.';
    if (err.code === 'REGISTRATION_FAILED')
      return 'That account could not be created. If you already have one, sign in instead.';
    if (err.code === 'RATE_LIMITED')
      return 'Too many attempts. Please wait a minute and try again.';
    if (err.code === 'VALIDATION_ERROR') {
      const issues = (err.details as { issues?: { path: string; message: string }[] } | undefined)
        ?.issues;
      if (issues?.length) return issues.map((i) => `${i.path || 'input'}: ${i.message}`).join('; ');
    }
    return err.message;
  }
  return 'Something went wrong. Please try again.';
}
