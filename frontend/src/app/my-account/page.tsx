'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { DashboardSidebar, DashboardTopbar } from '../../components/DashboardShell';
import { useCurrentUser } from '../../components/SessionBoundary';
import { WorkspaceIcon } from '../../components/WorkspaceIcon';
import type { SectionKey } from '../dashboard/types';
import { api } from '../lib/api';
import { formatRoleName } from '../lib/roles.mjs';
import { parseSessionUser } from '../lib/session-store';
import { useLatestRequest } from '../lib/useLatestRequest';
import { getWorkspaceNavItems, routeSection } from '../lib/workspace';
import { ChangePassword } from './ChangePassword';
import { GoogleDriveConnect } from './GoogleDriveConnect';

type ProfileStatus = 'loading' | 'unavailable' | 'error';

export default function MyAccountPage() {
  const router = useRouter();
  const user = useCurrentUser();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [profileStatus, setProfileStatus] = useState<ProfileStatus>('loading');
  const requests = useLatestRequest();
  const name = user?.name.trim();
  const email = user?.email.trim();
  const initials = name?.charAt(0).toUpperCase();

  // The session profile is authoritative. A recovery read is only needed for a token-only session.
  const loadProfile = useCallback(() => {
    const request = requests.begin();
    void api<unknown>('/auth/session', {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(10000)]),
    }).then(
      (data) => {
        // The existing transport publishes valid profiles to the session store.
        if (!request.isCurrent() || parseSessionUser(data)) return;
        setProfileStatus(data == null ? 'unavailable' : 'error');
      },
      () => {
        if (request.isCurrent()) setProfileStatus('error');
      },
    );
    return request.cancel;
  }, [requests]);

  useEffect(() => {
    if (!user) return loadProfile();
  }, [loadProfile, user]);

  function handleSection(section: SectionKey) {
    setSidebarOpen(false);
    routeSection(router, section);
  }

  return (
    <main className="workspace-shell min-h-dvh lg:flex">
      <DashboardSidebar activeSection="overview" navItems={getWorkspaceNavItems()} onClose={() => setSidebarOpen(false)} onSelect={handleSection} open={sidebarOpen} />
      <div className="flex min-w-0 flex-1 flex-col">
        <DashboardTopbar title="My Account" initials={initials || 'A'} userEmail={email} userName={name} onMenuOpen={() => setSidebarOpen(true)} navigationOpen={sidebarOpen} />
        <div className={`workspace-content grid items-start gap-4${user ? ' md:grid-cols-2' : ''}`}>
          <section className="workspace-panel max-w-3xl" aria-labelledby="account-profile-title">
            <div className="flex items-center gap-3 border-b border-[var(--line)] px-4 py-4 sm:px-6 sm:py-5">
              <span aria-hidden="true" className="workspace-avatar size-11 text-base">
                {initials || <WorkspaceIcon name="user-round" className="size-5" />}
              </span>
              <h2 id="account-profile-title" className="text-base font-semibold">Profile</h2>
            </div>

            {user ? (
              <dl className="divide-y divide-[var(--line)] px-4 sm:px-6">
                <div className="grid gap-1 py-4 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-4">
                  <dt className="text-sm text-[var(--muted)]">Name</dt>
                  <dd className="text-sm font-semibold [overflow-wrap:anywhere]">{name || 'Name unavailable'}</dd>
                </div>
                <div className="grid gap-1 py-4 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-4">
                  <dt className="text-sm text-[var(--muted)]">Email address</dt>
                  <dd className="text-sm font-semibold [overflow-wrap:anywhere]">{email || 'Email unavailable'}</dd>
                </div>
                {user.roles[0] === 'EMPLOYEE' && (
                  <div className="grid gap-1 py-4 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-4">
                    <dt className="text-sm text-[var(--muted)]">Company</dt>
                    <dd className="text-sm font-semibold [overflow-wrap:anywhere]">
                      {user.companyName || 'Company unavailable'}
                    </dd>
                  </div>
                )}
                <div className="grid items-center gap-1 py-4 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-4">
                  <dt className="text-sm text-[var(--muted)]">{user.roles.length > 1 ? 'Roles' : 'Role'}</dt>
                  <dd className="flex flex-wrap gap-2 text-sm">
                    {user.roles.length ? user.roles.map((role) => (
                      <span key={role} className="rounded-md border border-[var(--line)] bg-[var(--workspace-accent-soft)] px-2 py-0.5 text-xs font-semibold text-[var(--workspace-primary)]">
                        {formatRoleName(role)}
                      </span>
                    )) : <span className="text-[var(--muted)]">Unassigned</span>}
                  </dd>
                </div>
              </dl>
            ) : profileStatus === 'loading' ? (
              <p role="status" className="flex min-h-32 items-center gap-3 px-4 text-sm text-[var(--muted)] sm:px-6">
                <WorkspaceIcon name="loader-circle" className="size-5 text-[var(--workspace-primary)] motion-safe:animate-spin" />
                Loading profile…
              </p>
            ) : (
              <div className="flex min-h-32 flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-6">
                <p role={profileStatus === 'error' ? 'alert' : 'status'} className={profileStatus === 'error' ? 'text-sm text-[var(--danger)]' : 'text-sm text-[var(--muted)]'}>
                  {profileStatus === 'error' ? 'Unable to load your profile.' : 'No profile information is available for this session.'}
                </p>
                <button type="button" className="overview-outline-action min-h-11" onClick={() => { setProfileStatus('loading'); loadProfile(); }}>
                  Try again
                </button>
              </div>
            )}
            <GoogleDriveConnect />
          </section>
          {user && <ChangePassword />}
        </div>
      </div>
    </main>
  );
}

