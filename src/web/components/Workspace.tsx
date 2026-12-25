import { useCallback, useEffect, useState } from 'react';

import type { Cart, ConversationSummary, Profile, User } from '../lib/api';
import { api } from '../lib/api';
import { DIET_LABEL, inr, relTime } from '../lib/format';
import type { Route } from '../lib/router';
import { href, navigate, useRoute } from '../lib/router';
import { CartPanel } from './Cart';
import { Chat, REVIEW_EVENT, REVIEW_ON_OPEN } from './Chat';
import { Browse } from './Browse';
import { Developers } from './Developers';
import { Orders } from './Orders';
import { Settings } from './Settings';
import { Icon, IconButton, Logo } from './ui';

export function Workspace({
  user,
  profile,
  onProfile,
  onSignedOut,
}: {
  user: User;
  profile: Profile;
  onProfile: (p: Profile) => void;
  onSignedOut: () => void;
}) {
  const route = useRoute();
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [cart, setCart] = useState<Cart | null>(null);
  const [cartError, setCartError] = useState<string | null>(null);
  // Drawers are open only for the route they were opened on, so navigating closes them.
  const routeKey = href(route);
  const [navOpenAt, setNavOpenAt] = useState<string | null>(null);
  const [cartOpenAt, setCartOpenAt] = useState<string | null>(null);
  const navOpen = navOpenAt === routeKey;
  const cartOpen = cartOpenAt === routeKey;
  const setNavOpen = (open: boolean) => setNavOpenAt(open ? routeKey : null);
  const setCartOpen = (open: boolean) => setCartOpenAt(open ? routeKey : null);
  /** Bumped when the cart changes outside a Genie turn, so open previews are shown as stale. */
  const [cartEpoch, setCartEpoch] = useState(0);
  /** The open conversation's hard limit (from the user's words), reported by Chat. */
  const [chatLimit, setChatLimit] = useState<number | null>(null);

  const applyCart = useCallback((c: Cart | null) => {
    if (c) setCart(c);
    setCartError(c ? null : 'Could not load your cart.');
  }, []);
  const refreshCart = useCallback(async () => applyCart(await loadCart()), [applyCart]);
  const refreshConversations = useCallback(async () => {
    const list = await loadConversations();
    if (list) setConversations(list);
    return list ?? [];
  }, []);

  useEffect(() => {
    void loadCart().then(applyCart);
    void loadConversations().then((list) => list && setConversations(list));
  }, [applyCart]);

  // A dish added from a recommendation card changes the cart outside Genie's turn.
  useEffect(() => {
    const on = () => setCartEpoch((n) => n + 1);
    window.addEventListener('genie:cart-epoch', on);
    return () => window.removeEventListener('genie:cart-epoch', on);
  }, []);

  // Review order from manual browsing opens the same trusted preview in a Genie conversation
  // (no model call): there is one checkout path, with the same confirmation and approvals.
  useEffect(() => {
    if (route.page !== 'browse') return;
    const on = () => {
      sessionStorage.setItem(REVIEW_ON_OPEN, '1');
      navigate({ page: 'chat', id: null });
    };
    window.addEventListener(REVIEW_EVENT, on);
    return () => window.removeEventListener(REVIEW_EVENT, on);
  }, [route.page]);

  const newConversation = async () => {
    const r = await api<{ conversation: ConversationSummary }>('POST', '/genie/conversations', {});
    setConversations((list) => [r.conversation, ...list]);
    navigate({ page: 'chat', id: r.conversation.id });
  };

  const signOut = async () => {
    await api('POST', '/auth/logout', {}).catch(() => undefined);
    onSignedOut();
  };

  const isChat = route.page === 'chat';
  /** Pages that show the cart panel (Genie and manual browsing share one cart). */
  const withCart = isChat || route.page === 'browse';
  const address = profile.delivery.address_label;

  return (
    <div className={`app ${navOpen ? 'nav-open' : ''} ${cartOpen ? 'cart-open' : ''}`}>
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <IconButton
          className="only-narrow nav-toggle"
          icon="bars"
          label="Open navigation"
          onClick={() => setNavOpen(true)}
        />
        <a className="brand" href={href({ page: 'chat', id: null })}>
          <Logo />
          <span className="brand-name">Twiggy Genie</span>
        </a>
        <div className="topbar-context">
          <a className="pill" href="#/settings" title="Delivery location (change in settings)">
            <Icon name="pin" size={15} />
            <span className="pill-main">{profile.city}</span>
            <span className="pill-sub">{address}</span>
          </a>
          <a className="pill pill-quiet hide-mobile" href="#/settings">
            {DIET_LABEL[profile.diet]}
            {profile.allergens.length
              ? ` · no ${profile.allergens.length === 1 ? profile.allergens[0] : `${profile.allergens.length} allergens`}`
              : ''}
            {profile.default_budget_inr ? ` · budget ${inr(profile.default_budget_inr)}` : ''}
          </a>
        </div>
        <div className="topbar-end">
          {withCart ? (
            <button
              type="button"
              className="cart-chip only-narrow"
              onClick={() => setCartOpen(true)}
              aria-label={`Open cart, ${cart?.item_count ?? 0} items, ${inr(cart?.subtotal_inr ?? 0)}`}
            >
              <Icon name="cart" />
              <span>{cart?.item_count ?? 0}</span>
            </button>
          ) : null}
          <span className="user-email hide-mobile" title={user.email ?? ''}>
            {user.email?.startsWith('guest-') ? 'Guest' : user.email}
          </span>
          <IconButton icon="logout" label="Sign out" onClick={() => void signOut()} />
        </div>
      </header>

      <div
        className="scrim"
        aria-hidden="true"
        onClick={() => (setNavOpen(false), setCartOpen(false))}
      />

      <nav className="sidebar" aria-label="Conversations and pages">
        <div className="sidebar-head only-narrow nav-drawer-head">
          <span>Menu</span>
          <IconButton icon="x" label="Close navigation" onClick={() => setNavOpen(false)} />
        </div>
        <button
          type="button"
          className="btn btn-primary new-chat"
          onClick={() => void newConversation()}
        >
          <Icon name="plus" /> New conversation
        </button>
        <ul className="nav-links">
          <NavLink route={route} to={{ page: 'chat', id: null }} icon="chat" label="Genie" />
          <NavLink route={route} to={{ page: 'browse' }} icon="search" label="Browse menu" />
          <NavLink route={route} to={{ page: 'orders', id: null }} icon="bag" label="Orders" />
          <NavLink route={route} to={{ page: 'settings' }} icon="gear" label="Profile & settings" />
          <NavLink
            route={route}
            to={{ page: 'developers' }}
            icon="plug"
            label="MCP for developers"
          />
        </ul>
        <h2 className="sidebar-label">Recent conversations</h2>
        <ul className="conv-list">
          {conversations.length === 0 ? (
            <li className="muted small">No conversations yet.</li>
          ) : null}
          {conversations.map((c) => (
            <li key={c.id}>
              <a
                href={href({ page: 'chat', id: c.id })}
                aria-current={route.page === 'chat' && route.id === c.id ? 'page' : undefined}
              >
                <span className="conv-title">{c.title ?? 'New conversation'}</span>
                <span className="conv-time">{relTime(c.updated_at)}</span>
              </a>
            </li>
          ))}
        </ul>
      </nav>

      <main id="main" className={`main main-${route.page}`} tabIndex={-1}>
        {route.page === 'chat' ? (
          <Chat
            key={route.id ?? 'none'}
            conversationId={route.id}
            conversations={conversations}
            profile={profile}
            cartEpoch={cartEpoch}
            onConversations={refreshConversations}
            onCartChanged={refreshCart}
            onLimit={setChatLimit}
          />
        ) : route.page === 'browse' ? (
          <Browse profile={profile} cart={cart} onCartChanged={refreshCart} />
        ) : route.page === 'orders' ? (
          <Orders orderId={route.id} />
        ) : route.page === 'settings' ? (
          <Settings
            profile={profile}
            onProfile={(p) => {
              onProfile(p);
              void refreshCart();
            }}
            onSignedOut={onSignedOut}
          />
        ) : (
          <Developers />
        )}
      </main>

      {withCart ? (
        <aside className="cart-panel" aria-label="Your cart">
          <div className="sidebar-head drawer-close only-narrow">
            <IconButton icon="x" label="Close cart" onClick={() => setCartOpen(false)} />
          </div>
          <CartPanel
            cart={cart}
            error={cartError}
            profile={profile}
            conversationId={route.page === 'chat' ? route.id : null}
            onCart={(c) => {
              setCart(c);
              setCartEpoch((n) => n + 1);
            }}
            onRefresh={refreshCart}
            chatLimit={chatLimit}
          />
        </aside>
      ) : null}

      {withCart && cart && cart.item_count > 0 ? (
        <button type="button" className="cart-bar only-mobile" onClick={() => setCartOpen(true)}>
          <span>
            <Icon name="cart" /> {cart.item_count} item{cart.item_count === 1 ? '' : 's'} ·{' '}
            {cart.restaurant?.name}
          </span>
          <strong>{inr(cart.subtotal_inr)}</strong>
        </button>
      ) : null}
    </div>
  );
}

function NavLink({
  route,
  to,
  icon,
  label,
}: {
  route: Route;
  to: Route;
  icon: string;
  label: string;
}) {
  const active = route.page === to.page;
  return (
    <li>
      <a href={href(to)} aria-current={active ? 'page' : undefined}>
        <Icon name={icon} /> {label}
      </a>
    </li>
  );
}

function loadCart(): Promise<Cart | null> {
  return api<{ cart: Cart }>('GET', '/cart').then(
    (r) => r.cart,
    () => null,
  );
}

function loadConversations(): Promise<ConversationSummary[] | null> {
  return api<{ conversations: ConversationSummary[] }>('GET', '/genie/conversations?limit=30').then(
    (r) => r.conversations,
    () => null,
  );
}
