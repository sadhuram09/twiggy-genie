import { useCallback, useEffect, useState } from 'react';

import { Workspace } from './components/Workspace';
import { Welcome } from './components/Welcome';
import type { Profile, User } from './lib/api';
import { api, setUnauthenticatedHandler } from './lib/api';

export type Session =
  | { status: 'loading' }
  | { status: 'anon'; expired?: boolean }
  | { status: 'authed'; user: User; profile: Profile };

export interface Me {
  user: User;
  profile: Profile;
  credential: { kind: string; expires_at: string };
}

export function App() {
  const [session, setSession] = useState<Session>({ status: 'loading' });

  const apply = useCallback((me: Me | null) => {
    setSession(me ? { status: 'authed', user: me.user, profile: me.profile } : { status: 'anon' });
  }, []);
  const restore = useCallback(async () => apply(await loadMe()), [apply]);

  useEffect(() => {
    void loadMe().then(apply);
  }, [apply]);

  useEffect(() => {
    setUnauthenticatedHandler(() => setSession({ status: 'anon', expired: true }));
    return () => setUnauthenticatedHandler(null);
  }, []);

  if (session.status === 'loading') {
    return (
      <div className="boot" role="status" aria-live="polite">
        <span className="spinner spinner-lg" aria-hidden="true" />
        <span className="sr-only">Loading Twiggy Genie</span>
      </div>
    );
  }
  if (session.status === 'anon') {
    return <Welcome expired={session.expired === true} onSignedIn={restore} />;
  }
  return (
    <Workspace
      user={session.user}
      profile={session.profile}
      onProfile={(profile) => setSession({ ...session, profile })}
      onSignedOut={() => setSession({ status: 'anon' })}
    />
  );
}

function loadMe(): Promise<Me | null> {
  return api<Me>('GET', '/me', undefined, { quiet401: true }).catch(() => null);
}
