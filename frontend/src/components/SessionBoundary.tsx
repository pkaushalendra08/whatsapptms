'use client';

import { Fragment, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import {
  getSessionSnapshot,
  getServerSessionSnapshot,
  getSessionIdentity,
  subscribeSession,
  synchronizeSession,
} from '../app/lib/auth';
import { refreshSession } from '../app/lib/web-session';
import { watchDevicePush } from '../app/lib/device-push';
import { sessionIdentity } from '../app/lib/session-store';
import { canManageTasks } from '../app/lib/roles.mjs';
import { canAccessWorkspacePath, getWorkspaceLandingPath } from '../app/lib/workspace';
import { BrandedLoader } from './BrandedLoader';
import { MemberCompanies, OwnerCompanies } from '../app/companies/company-workspace';

export function useCurrentUser() {
  return useSyncExternalStore(subscribeSession, getSessionSnapshot, getServerSessionSnapshot).user;
}
export function SessionBoundary({ children }: { children: ReactNode }) {
  const session = useSyncExternalStore(
    subscribeSession,
    getSessionSnapshot,
    getServerSessionSnapshot,
  );
  const pathname = usePathname();
  const router = useRouter();
  const publicRoute = pathname === '/auth/login' || pathname === '/';
  const identity = sessionIdentity(session);
  const [verification, setVerification] = useState<{ identity: string; valid: boolean }>();
  const [attempt, setAttempt] = useState(0);
  const verified = verification?.identity === identity && verification.valid;
  useEffect(() => {
    if (verified && session.token) return watchDevicePush(identity, session.token);
  }, [verified, identity, session.token]);
  const allowed = verified && canAccessWorkspacePath(pathname, session.user?.roles ?? []);
  useEffect(() => {
    window.addEventListener('storage', synchronizeSession);
    return () => window.removeEventListener('storage', synchronizeSession);
  }, []);
  useEffect(() => {
    if (!session.token) return;
    let active = true;
    const validate = (force = false) => {
      void refreshSession(force).then(
        (user) => {
          if (active && identity === getSessionIdentity() && user)
            setVerification({ identity, valid: true });
        },
        () => {
          if (active && identity === getSessionIdentity())
            setVerification({ identity, valid: false });
        },
      );
    };
    validate();
    const focus = () => {
      validate(true);
    };
    const timer = window.setInterval(focus, 30000);
    window.addEventListener('focus', focus);
    window.addEventListener('online', focus);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', focus);
      window.removeEventListener('online', focus);
    };
  }, [attempt, identity, pathname, session.token]);
  useEffect(() => {
    // Hydration can render the empty server snapshot before reading browser storage.
    if (identity !== getSessionIdentity()) return;
    if (!session.token) {
      if (!publicRoute) router.replace('/auth/login');
      return;
    }
    if (verified && (pathname === '/auth/login' || (!publicRoute && !allowed)))
      router.replace(getWorkspaceLandingPath(session.user?.roles));
  }, [allowed, identity, pathname, publicRoute, router, session.token, session.user, verified]);
  if (publicRoute) return children;
  if (!session.token) return null;
  if (verification?.identity === identity && !verification.valid)
    return (
      <main className="p-6">
        <p role="alert">Unable to verify your session.</p>
        <button type="button" className="overview-outline-action" onClick={() => setAttempt((value) => value + 1)}>
          Try again
        </button>
      </main>
    );
  if (!allowed) return <BrandedLoader message="Loading workspace…" />;
  if (session.user && (session.user.memberships?.length ?? 0) > 1) {
    return <MemberCompanies key={session.revision} user={session.user}>{children}</MemberCompanies>;
  }
  if (canManageTasks(session.user?.roles)) {
    return (
      <OwnerCompanies key={session.revision} session={identity}>
        {children}
      </OwnerCompanies>
    );
  }
  // Account/role changes discard stale protected page state; ordinary navigation keeps the owner mounted.
  return <Fragment key={session.revision}>{children}</Fragment>;
}
