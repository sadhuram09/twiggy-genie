import { useEffect, useState } from 'react';

export type Route =
  | { page: 'chat'; id: string | null }
  | { page: 'orders'; id: string | null }
  | { page: 'browse' }
  | { page: 'settings' }
  | { page: 'developers' };

export function parseHash(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const [page, id = null] = parts;
  if (page === 'orders') return { page: 'orders', id };
  if (page === 'browse') return { page: 'browse' };
  if (page === 'settings') return { page: 'settings' };
  if (page === 'developers') return { page: 'developers' };
  return { page: 'chat', id: page === 'chat' ? id : null };
}

export function href(r: Route): string {
  switch (r.page) {
    case 'chat':
      return r.id ? `#/chat/${r.id}` : '#/chat';
    case 'orders':
      return r.id ? `#/orders/${r.id}` : '#/orders';
    case 'browse':
    case 'settings':
    case 'developers':
      return `#/${r.page}`;
  }
}

export function navigate(r: Route, replace = false): void {
  const h = href(r);
  if (replace) history.replaceState(null, '', h);
  else location.hash = h;
  if (replace) window.dispatchEvent(new HashChangeEvent('hashchange'));
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseHash(location.hash));
  useEffect(() => {
    const on = () => setRoute(parseHash(location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}
