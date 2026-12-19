import type { AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime';
import type { NavItem, SectionKey } from '../dashboard/types';
import { canManageTasks, isAdminRole, isSupervisorRole } from './roles.mjs';

export function canAccessWorkspaceSection(section: SectionKey, roles?: readonly string[]) {
  return canAccessWorkspacePath(getSectionPath(section), roles ?? []);
}

export function canAccessWorkspacePath(pathname: string, roles: readonly string[]) {
  if (isAdminRole(roles)) return true;
  if (pathname === '/tasks/repeat' || pathname.startsWith('/tasks/repeat/')) {
    return isSupervisorRole(roles) && /^\/tasks\/repeat(?:\/[^/]+)?$/.test(pathname);
  }
  if (isSupervisorRole(roles)) {
    return (
      ['/dashboard', '/tasks', '/tasks/new', '/employees', '/my-account', '/assistance'].includes(pathname) ||
      /^\/tasks\/[^/]+\/edit$/.test(pathname) ||
      /^\/employees\/(?!new$)[^/]+$/.test(pathname)
    );
  }
  if (roles.length !== 1 || roles[0] !== 'EMPLOYEE') return false;
  return (
    ['/tasks', '/assistance', '/activity', '/my-account'].includes(pathname) ||
    /^\/tasks\/[^/]+\/edit$/.test(pathname)
  );
}

export function getWorkspaceLandingPath(roles?: readonly string[]) {
  return getSectionPath(canManageTasks(roles) ? 'overview' : 'tasks');
}

export function getWorkspaceNavItems(): NavItem[] {
  return [
    { key: 'overview', label: 'Dashboard' },
    { key: 'tasks', label: 'Tasks' },
    { key: 'repeat-tasks', label: 'Repeat Task' },
    { key: 'assistance', label: 'Assistance' },
    { key: 'employees', label: 'Team' },
    { key: 'companies', label: 'Companies' },
    { key: 'daily-reports', label: 'Daily Reports' },
    { key: 'activity', label: 'WhatsApp Logs' },
  ];
}

export function getSectionPath(section: SectionKey) {
  switch (section) {
    case 'overview':
      return '/dashboard';
    case 'tasks':
      return '/tasks';
    case 'repeat-tasks':
      return '/tasks/repeat';
    case 'assistance':
      return '/assistance';
    case 'companies':
      return '/companies';
    case 'daily-reports':
      return '/daily-reports';
    case 'activity':
      return '/activity';
    case 'employees':
      return '/employees';
    case 'owners':
      return '/owners';
    case 'account':
      return '/my-account';
    default:
      return '/dashboard';
  }
}

export function routeSection(router: AppRouterInstance, section: SectionKey) {
  const path = getSectionPath(section);
  if (typeof window !== 'undefined') {
    // A query/hash-bearing URL can intentionally navigate back to the base section.
    if (window.location.pathname === path && !window.location.search && !window.location.hash)
      return;
    window.dispatchEvent(new CustomEvent('ems-route-loading-start', { detail: path }));
  }
  router.push(path);
}
