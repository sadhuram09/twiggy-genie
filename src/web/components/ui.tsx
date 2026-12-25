import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { useState } from 'react';

import { orderRef } from '../lib/format';

const PATHS: Record<string, ReactNode> = {
  search: (
    <path d="M11 4a7 7 0 1 0 4.4 12.4l4.1 4.1 1.4-1.4-4.1-4.1A7 7 0 0 0 11 4Zm0 2a5 5 0 1 1 0 10 5 5 0 0 1 0-10Z" />
  ),
  menu: <path d="M5 4h14v2H5V4Zm0 5h14v2H5V9Zm0 5h9v2H5v-2Zm0 5h14v2H5v-2Z" />,
  cart: (
    <path d="M3 4h2l2.4 10.2A2 2 0 0 0 9.3 16H18a2 2 0 0 0 1.9-1.4L22 8H7.2L6.6 5.5A2 2 0 0 0 4.7 4H3V4Zm6 14a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Zm8 0a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z" />
  ),
  receipt: <path d="M6 2h12v20l-3-2-3 2-3-2-3 2V2Zm2 5v2h8V7H8Zm0 4v2h8v-2H8Zm0 4v2h5v-2H8Z" />,
  check: <path d="m9.5 16.2-4.2-4.2-1.4 1.4 5.6 5.6L21 7.4 19.6 6 9.5 16.2Z" />,
  pin: (
    <path d="M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7Zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5Z" />
  ),
  x: (
    <path d="M6.4 5 5 6.4 10.6 12 5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4-5.6-5.6L19 6.4 17.6 5 12 10.6 6.4 5Z" />
  ),
  plus: <path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6V5Z" />,
  minus: <path d="M5 11h14v2H5v-2Z" />,
  trash: (
    <path d="M9 3h6l1 2h4v2H4V5h4l1-2Zm-3 6h12l-1 12H7L6 9Zm4 2v8h1.5v-8H10Zm2.5 0v8H14v-8h-1.5Z" />
  ),
  send: <path d="M3 20.5 21.5 12 3 3.5v6.7l12 1.8-12 1.8v6.7Z" />,
  stop: <path d="M7 7h10v10H7V7Z" />,
  mic: (
    <path d="M12 2a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Zm-7 9h2a5 5 0 0 0 10 0h2a7 7 0 0 1-6 6.9V21h3v2H8v-2h3v-3.1A7 7 0 0 1 5 11Z" />
  ),
  speaker: (
    <path d="M3 9h4l5-4v14l-5-4H3V9Zm13.5 3a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4ZM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6Z" />
  ),
  mute: (
    <path d="M3 9h4l5-4v14l-5-4H3V9Zm13.6 3 2.7-2.7-1.4-1.4-2.7 2.7-2.7-2.7-1.4 1.4 2.7 2.7-2.7 2.7 1.4 1.4 2.7-2.7 2.7 2.7 1.4-1.4-2.7-2.7Z" />
  ),
  chat: <path d="M4 4h16v12H7l-3 3V4Zm2 2v8.2l.2-.2H18V6H6Z" />,
  bag: <path d="M7 7a5 5 0 0 1 10 0h3l-1 14H5L4 7h3Zm2 0h6a3 3 0 0 0-6 0Z" />,
  gear: (
    <path d="m12 2 1.8 2.6 3.1-.5.5 3.1L20 9l-1.3 2.9L20 15l-2.6 1.8-.5 3.1-3.1-.5L12 22l-1.8-2.6-3.1.5-.5-3.1L4 15l1.3-3.1L4 9l2.6-1.8.5-3.1 3.1.5L12 2Zm0 6.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z" />
  ),
  plug: <path d="M8 2h2v5h4V2h2v5h2v4a6 6 0 0 1-5 5.9V22h-2v-5.1A6 6 0 0 1 6 11V7h2V2Z" />,
  spark: (
    <path d="M12 2l1.9 5.6L19.5 9.5l-5.6 1.9L12 17l-1.9-5.6L4.5 9.5l5.6-1.9L12 2Zm7 12 .9 2.6 2.6.9-2.6.9L19 21l-.9-2.6-2.6-.9 2.6-.9L19 14Z" />
  ),
  clock: <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm1 5v4.6l3.5 2.1-1 1.7L11 12.7V7h2Z" />,
  star: (
    <path d="m12 3 2.7 5.6 6.1.8-4.5 4.2 1.1 6.1L12 16.8l-5.4 2.9 1.1-6.1-4.5-4.2 6.1-.8L12 3Z" />
  ),
  shield: (
    <path d="M12 2 4 5v6c0 5 3.4 9.5 8 11 4.6-1.5 8-6 8-11V5l-8-3Zm-1.2 13.6-3.4-3.4 1.4-1.4 2 2 4.6-4.6 1.4 1.4-6 6Z" />
  ),
  alert: <path d="M12 2 1 21h22L12 2Zm-1 7h2v6h-2V9Zm0 8h2v2h-2v-2Z" />,
  copy: <path d="M8 3h11v13h-2V5H8V3ZM5 7h10v14H5V7Zm2 2v10h6V9H7Z" />,
  bars: <path d="M3 6h18v2H3V6Zm0 5h18v2H3v-2Zm0 5h18v2H3v-2Z" />,
  logout: (
    <path d="M5 3h8v2H7v14h6v2H5V3Zm11.6 4.6L21 12l-4.4 4.4-1.4-1.4 2-2H10v-2h7.2l-2-2 1.4-1.4Z" />
  ),
  chevron: <path d="m9 6 6 6-6 6-1.4-1.4 4.6-4.6-4.6-4.6L9 6Z" />,
  refresh: (
    <path d="M12 4a8 8 0 0 1 7.4 5H22l-3.5 4L15 9h2.2A6 6 0 1 0 18 14.8l1.8 1A8 8 0 1 1 12 4Z" />
  ),
};

export function Icon({ name, size = 18, label }: { name: string; size?: number; label?: string }) {
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      {PATHS[name] ?? PATHS['spark']}
    </svg>
  );
}

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'amber';
export function Button({
  variant = 'secondary',
  size,
  busy,
  children,
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  size?: 'sm' | 'lg';
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      {...rest}
      disabled={rest.disabled || busy}
      aria-busy={busy || undefined}
      className={['btn', `btn-${variant}`, size ? `btn-${size}` : '', className ?? ''].join(' ')}
    >
      {busy ? <span className="spinner" aria-hidden="true" /> : null}
      {children}
    </button>
  );
}

export function IconButton({
  icon,
  label,
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      {...rest}
      className={`icon-btn ${className ?? ''}`}
    >
      <Icon name={icon} />
    </button>
  );
}

/** Indian food-label style mark: green square-dot (veg), brown triangle (egg), red (non-veg). */
export function DietMark({ vegType }: { vegType: string }) {
  const kind = vegType === 'veg' ? 'veg' : vegType === 'egg' ? 'egg' : 'nonveg';
  const label = kind === 'veg' ? 'Vegetarian' : kind === 'egg' ? 'Contains egg' : 'Non-vegetarian';
  return (
    <span className={`diet-mark diet-${kind}`} role="img" aria-label={label} title={label}>
      <span />
    </span>
  );
}

export function Spice({ level }: { level: number | null }) {
  if (level === null) return null;
  const label = level <= 0 ? 'Not spicy' : `Spice level ${level} of 5`;
  return (
    <span className="spice" role="img" aria-label={label} title={label}>
      {Array.from({ length: 5 }, (_, i) => (
        <span key={i} className={i < level ? 'on' : ''} aria-hidden="true" />
      ))}
    </span>
  );
}

export function Notice({
  tone = 'info',
  children,
}: {
  tone?: 'info' | 'warn' | 'error' | 'ok';
  children: ReactNode;
}) {
  return (
    <div className={`notice notice-${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <Icon name={tone === 'ok' ? 'check' : tone === 'info' ? 'shield' : 'alert'} size={16} />
      <div>{children}</div>
    </div>
  );
}

export function Field({
  label,
  hint,
  children,
  id,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
  id: string;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint ? (
        <p className="hint" id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  return (
    <button
      type="button"
      className="copy-btn"
      onClick={(e) => {
        const btn = e.currentTarget;
        void navigator.clipboard?.writeText(text).then(() => {
          btn.dataset['copied'] = 'true';
          setTimeout(() => delete btn.dataset['copied'], 1500);
        });
      }}
      aria-label={`${label} to clipboard`}
    >
      <Icon name="copy" size={14} />
      <span className="copy-label">{label}</span>
      <span className="copied-label">Copied</span>
    </button>
  );
}

export function Logo() {
  return (
    <span className="logo" aria-hidden="true">
      <svg viewBox="0 0 32 32" width="28" height="28">
        <rect width="32" height="32" rx="9" fill="var(--green-800)" />
        <path d="M9 19c0-4.4 3.1-8 7-8s7 3.6 7 8H9Z" fill="var(--amber-400)" />
        <path d="M7 20h18v2a3 3 0 0 1-3 3H10a3 3 0 0 1-3-3v-2Z" fill="#fff" />
        <path d="m22 6 .8 2.2L25 9l-2.2.8L22 12l-.8-2.2L19 9l2.2-.8L22 6Z" fill="#fff" />
      </svg>
    </span>
  );
}

export function OrderRef({ id, full = false }: { id: string; full?: boolean }) {
  const [copied, setCopied] = useState(false);
  if (!full) {
    return (
      <code className="order-ref" title={`Order ID ${id}`}>
        {orderRef(id)}
      </code>
    );
  }
  return (
    <details className="order-id">
      <summary>
        Order <code className="order-ref">{orderRef(id)}</code>
        <span className="sr-only"> (show the full order ID)</span>
      </summary>
      <code className="order-id-full">{id}</code>{' '}
      <button
        type="button"
        className="link small"
        onClick={() => {
          void navigator.clipboard?.writeText(id).then(() => setCopied(true));
        }}
      >
        <Icon name="copy" size={13} /> {copied ? 'Copied' : 'Copy'}
      </button>
    </details>
  );
}
