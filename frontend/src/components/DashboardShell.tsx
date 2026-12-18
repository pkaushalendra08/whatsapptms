'use client';

import {
  Fragment,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { BellIcon, CheckIcon } from '@heroicons/react/24/outline';
import type { NavItem, SectionKey } from '../app/dashboard/types';
import { assistanceApi, assistanceHref, assistanceNotificationsChanged, type AssistanceNotifications } from '../app/assistance/assistance-api';
import { formatRoleName, isAdminRole } from '../app/lib/roles.mjs';
import { canAccessWorkspaceSection, getSectionPath } from '../app/lib/workspace';
import { sectionForPath } from '../app/lib/navigation-state';
import { useCurrentUser } from './SessionBoundary';
import { WorkspaceIcon, type WorkspaceIconName } from './WorkspaceIcon';
import { logout } from '../app/lib/api';
import { notificationMenuOpened } from '../app/lib/device-push';
import { showWarningToast } from '../app/lib/customToast';
import { useCompanies } from '../app/companies/company-workspace';
import { CompanyPicker } from './CompanyPicker';
import { BrandedLoader } from './BrandedLoader';
import { useTaskNotifications } from './useTaskNotifications';
import { assignmentNoticeHref, rescheduleNoticeHref } from './task-notification-inbox';

const navigationId = 'workspace-navigation';
const desktopLayout = '(min-width: 64rem)';

const sectionIcons: Record<SectionKey, WorkspaceIconName> = {
  overview: 'layout-dashboard',
  companies: 'building-2',
  tasks: 'list-todo',
  'repeat-tasks': 'folder-clock',
  assistance: 'messages-square',
  'daily-reports': 'calendar-days',
  activity: 'messages-square',
  employees: 'users-round',
  owners: 'users-round',
  account: 'user-round',
};

// Every route mounts its own shell, so keep the desktop rail state for this tab.
let railCollapsed = false;
const railListeners = new Set<() => void>();

function subscribeToRail(listener: () => void) {
  railListeners.add(listener);
  return () => {
    railListeners.delete(listener);
  };
}

function readRail() {
  return railCollapsed;
}

function toggleRail() {
  railCollapsed = !railCollapsed;
  railListeners.forEach((listener) => listener());
}

type DashboardSidebarProps = {
  activeSection: SectionKey;
  navItems: NavItem[];
  open: boolean;
  onClose: () => void;
  onSelect: (section: SectionKey) => void;
};

type DashboardTopbarProps = {
  title: string;
  initials: string;
  userEmail?: string;
  userName?: string;
  navigationOpen: boolean;
  onMenuOpen: () => void;
};

export function DashboardSidebar({
  activeSection,
  navItems,
  open,
  onClose,
  onSelect,
}: DashboardSidebarProps) {
  const pathname = usePathname();
  const account = useCurrentUser();
  const selectedSection = sectionForPath(pathname) ?? activeSection;
  const isEmployee = account?.roles[0] === 'EMPLOYEE';
  const collapsed = useSyncExternalStore(subscribeToRail, readRail, () => false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const navigationRef = useRef<HTMLElement>(null);
  const toggleLabel = collapsed ? 'Expand sidebar' : 'Collapse sidebar';

  useEffect(() => {
    if (!open || window.matchMedia(desktopLayout).matches) return;
    const previousFocus = document.activeElement;
    closeButtonRef.current?.focus({ preventScroll: true });
    return () => {
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected)
        previousFocus.focus({ preventScroll: true });
    };
  }, [open]);

  function handleDrawerKeys(event: KeyboardEvent<HTMLElement>) {
    if (!open || window.matchMedia(desktopLayout).matches) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }

    if (event.key !== 'Tab') return;
    const first = closeButtonRef.current;
    const last =
      navigationRef.current?.querySelector<HTMLButtonElement>('button:last-child') ?? first;
    const target = document.activeElement;
    if (event.shiftKey && target === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && target === last) {
      event.preventDefault();
      first?.focus();
    }
  }

  return (
    <>
      {open ? (
        <button
          aria-label="Dismiss navigation"
          className="workspace-drawer-backdrop fixed inset-0 z-30 lg:hidden"
          onClick={onClose}
          tabIndex={-1}
          type="button"
        />
      ) : null}

      <aside
        id={navigationId}
        data-open={open}
        data-collapsed={collapsed}
        onKeyDown={handleDrawerKeys}
        className="dashboard-sidebar fixed inset-y-0 left-0 z-40 flex flex-col border-r border-[var(--workspace-chrome-line)] lg:sticky lg:top-0 lg:h-dvh lg:shrink-0"
      >
        <div className="workspace-brand flex items-center gap-3 border-b border-[var(--workspace-chrome-line)]">
          <span className="workspace-brand-mark grid size-9 shrink-0 place-items-center rounded-lg text-white">
            <WorkspaceIcon name="list-checks" className="size-[19px]" />
          </span>
          <span className="workspace-brand-label min-w-0">
            <span className="block text-lg leading-6 font-bold tracking-tight">TMS</span>
            <span className="block truncate text-sm leading-5 text-[var(--workspace-chrome-muted)]">
              Task Management
            </span>
          </span>
          <button
            ref={closeButtonRef}
            aria-label="Close navigation"
            className="workspace-icon-button ml-auto lg:hidden"
            onClick={onClose}
            type="button"
          >
            <WorkspaceIcon name="x" className="size-[18px]" />
          </button>
        </div>

        <nav
          aria-label="Workspace"
          ref={navigationRef}
          className="workspace-navigation min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
          <p aria-hidden="true" className="workspace-nav-heading">
            Workspace
          </p>
          {navItems
            .filter((item) => canAccessWorkspaceSection(item.key, account?.roles))
            .map((item) => {
              const active = selectedSection === item.key;
              const label = isEmployee && item.key === 'tasks' ? 'My Tasks' : item.label;

              return (
                <button
                  key={item.key}
                  aria-label={label}
                  aria-current={active ? 'page' : undefined}
                  className="workspace-nav-item"
                  onClick={() => onSelect(item.key)}
                  title={collapsed ? label : undefined}
                  type="button"
                >
                  <WorkspaceIcon name={sectionIcons[item.key]} className="size-[18px] shrink-0" />
                  <span className="workspace-nav-label min-w-0 truncate">{label}</span>
                </button>
              );
            })}
        </nav>

        <div className="hidden border-t border-[var(--workspace-chrome-line)] p-3 lg:block">
          <button
            aria-label={toggleLabel}
            aria-controls={navigationId}
            aria-expanded={!collapsed}
            className="workspace-nav-item"
            onClick={toggleRail}
            title={toggleLabel}
            type="button"
          >
            <WorkspaceIcon
              name={collapsed ? 'panel-left-open' : 'panel-left-close'}
              className="size-[18px] shrink-0"
            />
            <span className="workspace-nav-label truncate">Collapse sidebar</span>
          </button>
        </div>
      </aside>
    </>
  );
}

export function DashboardTopbar({
  title,
  initials,
  userEmail,
  userName,
  navigationOpen,
  onMenuOpen,
}: DashboardTopbarProps) {
  const account = useCurrentUser();
  const { loading: switchingCompany, error: companyError } = useCompanies();
  const sharedCompanyAccess = (account?.memberships?.length ?? 0) > 1;
  const profileId = useId();
  const notificationId = useId();
  const [profileOpen, setProfileOpen] = useState(false);
  const [notificationOpen, setNotificationOpen] = useState(false);
  const [notifications, setNotifications] = useState<AssistanceNotifications>();
  const [notificationError, setNotificationError] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const profileRef = useRef<HTMLDivElement>(null);
  const profileButtonRef = useRef<HTMLButtonElement>(null);
  const notificationButtonRef = useRef<HTMLButtonElement>(null);
  const displayName = userName?.trim() || account?.name.trim() || 'Account';
  const displayEmail = userEmail?.trim() || account?.email;
  const roles = account?.roles ?? [];
  const canReadNotifications = canAccessWorkspaceSection('assistance', roles);
  const unreadNotifications = canReadNotifications ? notifications : undefined;
  const primaryRole = isAdminRole(roles) ? 'ADMIN' : roles[0];
  const taskRecipient = primaryRole === 'SUPERVISOR' || primaryRole === 'EMPLOYEE';
  const deletions = useTaskNotifications('deletion', taskRecipient, notificationOpen);
  const reports = useTaskNotifications('reporting', primaryRole === 'EMPLOYEE', notificationOpen);
  const reschedules = useTaskNotifications('reschedule', taskRecipient, notificationOpen);
  const assignments = useTaskNotifications('assignment', taskRecipient, notificationOpen);
  const taskUnreadCount = (deletions.data?.unread ?? 0) + (reports.data?.unread ?? 0) + (reschedules.data?.unread ?? 0) + (assignments.data?.unread ?? 0);
  const unreadCount = (unreadNotifications?.unread ?? 0) + taskUnreadCount;
  const roleLabel = primaryRole ? formatRoleName(primaryRole) : undefined;
  const avatarInitials =
    displayName === 'Account'
      ? initials
      : displayName
          .split(/\s+/)
          .slice(0, 2)
          .map((word) => word.charAt(0).toUpperCase())
          .join('');

  useEffect(() => {
    if (!profileOpen && !notificationOpen) return;
    // Some pointer interactions blur the trigger before the menu action receives its click.
    function closeOnOutsideInteraction(event: Event) {
      if (event.target instanceof Node && !profileRef.current?.contains(event.target)) {
        setProfileOpen(false);
        setNotificationOpen(false);
      }
    }
    document.addEventListener('pointerdown', closeOnOutsideInteraction);
    document.addEventListener('focusin', closeOnOutsideInteraction);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideInteraction);
      document.removeEventListener('focusin', closeOnOutsideInteraction);
    };
  }, [notificationOpen, profileOpen]);

  useEffect(() => {
    if (!canReadNotifications) return;
    const controller = new AbortController();
    let latest = 0;
    const refresh = async () => {
      if (document.visibilityState === 'hidden') return;
      const sequence = ++latest;
      try {
        const result = await assistanceApi<AssistanceNotifications>('/notifications', undefined, { signal: controller.signal });
        if (controller.signal.aborted || sequence !== latest) return;
        if (!Number.isSafeInteger(result?.unread) || result.unread < 0 || !Array.isArray(result.previews)) {
          setNotificationError(true);
          return;
        }
        setNotifications(result);
        setNotificationError(false);
      } catch {
        if (!controller.signal.aborted && sequence === latest) setNotificationError(true);
      }
    };
    void refresh();
    const interval = window.setInterval(refresh, 15000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener(assistanceNotificationsChanged, refresh);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener(assistanceNotificationsChanged, refresh);
    };
  }, [canReadNotifications, notificationOpen]);

  function handleProfileKeys(event: KeyboardEvent<HTMLDivElement>) {
    if ((!profileOpen && !notificationOpen) || event.key !== 'Escape') return;
    event.stopPropagation();
    setProfileOpen(false);
    setNotificationOpen(false);
    (notificationOpen ? notificationButtonRef : profileButtonRef).current?.focus();
  }

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    setProfileOpen(false);
    try {
      await logout();
    } catch {
      showWarningToast('Logout failed', 'Unable to end your session. Try again.');
      profileButtonRef.current?.focus();
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <header className="workspace-topbar sticky top-0 z-20 shrink-0 border-b border-[var(--workspace-chrome-line)]">
      <div className="workspace-gutter mx-auto flex min-h-[var(--workspace-header-height)] w-full max-w-[96rem] items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            aria-controls={navigationId}
            aria-expanded={navigationOpen}
            aria-label="Open navigation"
            className="workspace-icon-button -ml-2 shrink-0 lg:hidden"
            onClick={onMenuOpen}
            type="button"
          >
            <WorkspaceIcon name="menu" className="size-[18px]" />
          </button>
          <h1 className="min-w-0 py-2 text-lg leading-tight font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-xl">
            {title}
          </h1>
        </div>

        {sharedCompanyAccess ? (
          <div className="min-w-0 max-w-40 sm:max-w-56">
            <CompanyPicker disabled={switchingCompany} />
            {companyError ? <p role="alert" className="text-xs text-[var(--danger)]">{companyError}</p> : null}
          </div>
        ) : null}
        <div
          className="relative flex shrink-0 items-center gap-1"
          ref={profileRef}
          onKeyDown={handleProfileKeys}
        >
          {account ? (
            <>
              <button ref={notificationButtonRef} type="button" className="workspace-icon-button relative shrink-0"
                aria-label={unreadCount ? `${taskUnreadCount ? 'Notifications' : 'Assistance notifications'}, ${unreadCount} unread` : 'Assistance notifications'}
                aria-controls={notificationId} aria-expanded={notificationOpen}
                onClick={(event) => {
                  if (!notificationOpen && event.isTrusted) window.dispatchEvent(new Event(notificationMenuOpened));
                  setProfileOpen(false);
                  setNotificationOpen((open) => !open);
                }}>
                <BellIcon aria-hidden="true" className="size-5" />
                {unreadCount > 0 ? (
                  <span aria-hidden="true" className="pointer-events-none absolute top-1 right-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-[var(--danger)] px-1 text-[0.625rem] leading-none font-bold text-white tabular-nums">
                    {unreadCount}
                  </span>
                ) : null}
              </button>
              <div id={notificationId} hidden={!notificationOpen}
                className="workspace-popover absolute top-full right-0 z-10 mt-2 max-h-[calc(100dvh-var(--workspace-header-height)-1rem)] w-[min(20rem,calc(100vw-2rem))] overflow-y-auto p-1.5">
                {([
                  ['deletion', 'Unread task deletion notifications', deletions],
                  ['reporting', 'Unread reporting notifications', reports],
                  ['reschedule', 'Unread reschedule notifications', reschedules],
                  ['assignment', 'Unread task assignment notifications', assignments],
                ] as const).map(([kind, label, notices]) => (
                  <Fragment key={kind}>
                    {notices.error ? <p role="status" className="px-2.5 py-2 text-sm text-[var(--muted)]">{notices.error}</p> : null}
                    {notices.data?.previews.length ? (
                      <ul aria-label={label}>
                        {notices.data.previews.map((notice) => (
                          <li key={notice.id} className="flex items-start gap-2 px-2.5 py-1.5 text-sm">
                            {'requestId' in notice ? <div className="min-w-0 flex-1 py-1 [overflow-wrap:anywhere]">
                              <Link href={rescheduleNoticeHref(notice)} onNavigate={() => setNotificationOpen(false)}
                                aria-label={`Open Freeze Tasks request for ${notice.taskTitle}`}
                                className="font-semibold text-[var(--workspace-primary)] underline underline-offset-2">
                                {notice.taskTitle}
                              </Link>
                              <span className="block text-xs font-semibold text-[var(--muted)]">
                                {notice.kind === 'ADMIN_RETURN' ? 'Returned by Admin' : 'Message from Supervisor'}
                              </span>
                              {sharedCompanyAccess ? <span className="block text-xs text-[var(--muted)]">
                                {account.memberships?.find(({ companyId }) => companyId === notice.companyId)?.companyName}
                              </span> : null}
                              <span className="block whitespace-pre-wrap text-sm text-[var(--text)]">{notice.message}</span>
                            </div> : <p className="min-w-0 flex-1 py-1 [overflow-wrap:anywhere]">
                              {'taskId' in notice ? (
                                <Link href={assignmentNoticeHref(notice)} onNavigate={() => setNotificationOpen(false)}
                                  className="block font-bold text-[var(--text)]">
                                  {notice.taskTitle}
                                </Link>
                              ) : <strong className="block text-[var(--text)]">{notice.taskTitle}</strong>}
                              <span className="text-xs text-[var(--muted)]">{notice.message}</span>
                            </p>}
                            <button type="button" className="workspace-icon-button min-h-11 min-w-11 shrink-0" title="Mark as read"
                              aria-label={`Mark ${kind} notification for ${notice.taskTitle} as read`} disabled={Boolean(notices.marking)}
                              onClick={async () => {
                                if (await notices.markRead(notice)) notificationButtonRef.current?.focus({ preventScroll: true });
                              }}>
                              <CheckIcon aria-hidden="true" className="size-4 text-[var(--workspace-primary)]" />
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </Fragment>
                ))}
                {taskRecipient && !reschedules.data && !reschedules.error ? (
                  <p role="status" className="px-2.5 py-2 text-sm text-[var(--muted)]">Loading reschedule notifications…</p>
                ) : null}
                {notificationError ? <p role="status" className="px-2.5 py-2 text-sm text-[var(--muted)]">Could not refresh assistance notifications.</p> : null}
                {unreadNotifications?.previews.length ? (
                  <ul aria-label="Unread assistance notifications">
                    {unreadNotifications.previews.map((notice) => <li key={notice.id}>
                      <Link href={assistanceHref({ id: notice.conversationId, companyId: notice.companyId })}
                        onClick={() => setNotificationOpen(false)} className="workspace-account-action">
                        <span className="block min-w-0 py-1">
                          <span className="block truncate font-semibold">{notice.sender} · {notice.taskTitle}</span>
                          <span className="block truncate text-xs text-[var(--muted)]">{notice.preview}</span>
                        </span>
                      </Link>
                    </li>)}
                  </ul>
                ) : !notificationError && !taskUnreadCount ? <p role="status" className="px-2.5 py-2 text-sm text-[var(--muted)]">
                  {unreadNotifications || !canReadNotifications ? 'No unread assistance notifications.' : 'Loading assistance notifications…'}
                </p> : null}
              </div>
            </>
          ) : null}
          <button
            ref={profileButtonRef}
            aria-label="Account menu"
            aria-controls={profileId}
            aria-expanded={profileOpen}
            className="workspace-account-trigger flex min-h-11 min-w-11 items-center justify-center gap-2.5 rounded-lg px-1.5 text-left sm:px-2"
            onClick={() => { setNotificationOpen(false); setProfileOpen((current) => !current); }}
            type="button"
          >
            <span aria-hidden="true" className="workspace-avatar size-8 text-sm">
              {avatarInitials}
            </span>
            <span className="hidden max-w-36 min-w-0 sm:block">
              <span className="block truncate text-base leading-5 font-semibold">{displayName}</span>
              {roleLabel ? (
                <span className="block truncate text-sm leading-5 text-[var(--workspace-chrome-muted)]">
                  {roleLabel}
                </span>
              ) : null}
            </span>
            <WorkspaceIcon
              name="chevron-down"
              className="hidden size-3.5 text-[var(--workspace-chrome-muted)] sm:block"
            />
          </button>

          <div
            id={profileId}
            hidden={!profileOpen}
            className="workspace-popover workspace-account-popover absolute top-full right-0 mt-2 w-[min(17rem,calc(100vw-2rem))] p-1.5"
          >
            <div className="flex items-start gap-3 border-b border-[var(--line)] px-2.5 py-3">
              <span aria-hidden="true" className="workspace-avatar size-9 text-base">
                {avatarInitials}
              </span>
              <div className="min-w-0">
                <p className="truncate text-base leading-6 font-semibold">{displayName}</p>
                {displayEmail ? (
                  <p className="text-sm break-words text-[var(--muted)]">{displayEmail}</p>
                ) : null}
                {roleLabel ? (
                  <p className="mt-1 text-sm font-semibold text-[var(--workspace-primary)]">
                    {roleLabel}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="mt-1">
              <Link
                className="workspace-account-action"
                href={getSectionPath('account')}
                onNavigate={() => setProfileOpen(false)}
              >
                <WorkspaceIcon name="user-round" className="size-4 text-[var(--muted)]" />
                My Account
              </Link>
              <button className="workspace-account-action" onClick={signOut} type="button" disabled={signingOut}>
                <WorkspaceIcon name="log-out" className="size-4 text-[var(--muted)]" />
                Log Out of Account
              </button>
            </div>
          </div>
        </div>
      </div>
      {signingOut ? createPortal(<BrandedLoader message="Logging out…" overlay />, document.body) : null}
    </header>
  );
}
