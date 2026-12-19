'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import {
  BuildingOffice2Icon,
  EyeIcon,
  MagnifyingGlassIcon,
  PencilSquareIcon,
  RectangleStackIcon,
  UserGroupIcon,
} from '@heroicons/react/24/outline';
import {
  DashboardSidebar,
  DashboardTopbar,
} from '../../components/DashboardShell';
import { PaginationBar } from '../../components/PaginationBar';
import { useCurrentUser } from '../../components/SessionBoundary';
import { TeamHeader } from '../../components/TeamHeader';
import { WorkspaceLoading } from '../../components/WorkspaceLoading';
import {
  CompanyDataUnavailable,
  useCompanies,
} from '../companies/company-workspace';
import type { Employee, SectionKey } from '../dashboard/types';
import { api, getToken, isAuthenticationFailure } from '../lib/api';
import { clearAuth } from '../lib/auth';
import { isAdminRole, type Role } from '../lib/roles.mjs';
import { useLatestRequest } from '../lib/useLatestRequest';
import { getWorkspaceNavItems, routeSection } from '../lib/workspace';
import {
  filterTeamDirectory,
  getTeamRoleFilter,
  makeTeamDirectory,
  teamRoles,
  type AdminAccount,
  type TeamMember,
} from './team-directory';
import styles from './team-directory.module.css';
import { RoleBadge, WhatsAppVerificationBadge } from './TeamBadges';

const roleFilterClass =
  'inline-flex min-h-11 items-center rounded-lg border px-3 text-sm font-semibold transition-colors';
const unselectedRoleFilterClass =
  'border-[var(--line)] text-[var(--workspace-primary)] hover:bg-[var(--workspace-hover)]';

function StatusBadge({ active }: { active: boolean }) {
  const color = active
    ? 'bg-[var(--workspace-accent-soft)] text-[var(--workspace-primary)]'
    : 'bg-[var(--workspace-field-bg)] text-[var(--muted)]';
  return (
    <span
      className={
        'inline-flex rounded-full border border-[var(--line)] px-2.5 py-0.5 text-xs font-semibold ' +
        color
      }
    >
      {active ? 'Active' : 'Inactive'}
    </span>
  );
}

function MemberRow({
  member,
  canEdit,
  allCompanies,
}: {
  member: TeamMember;
  canEdit: boolean;
  allCompanies: boolean;
}) {
  const path =
    (member.role === 'ADMIN' ? '/owners/' : '/employees/') +
    encodeURIComponent(member.id);
  const query = member.companyId
    ? '?company=' +
      encodeURIComponent(member.companyId) +
      (allCompanies ? '&team=all' : '')
    : '';
  const initials = member.name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part.charAt(0))
    .join('')
    .toUpperCase();
  const role = teamRoles.find(({ value }) => value === member.role);

  return (
    <li className={styles.member} data-contact={canEdit}>
      <div className={styles.identity}>
        <span
          aria-hidden="true"
          className={`${styles.avatar} ${role?.badge ?? ''}`}
        >
          {initials}
        </span>
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <h2 className="font-semibold">{member.name}</h2>
          {canEdit && member.email ? (
            <p className="mt-0.5 text-sm text-[var(--muted)]">{member.email}</p>
          ) : null}
        </div>
      </div>
      <div className={styles.metadata}>
        <div className={styles.role}>
          <RoleBadge role={member.role} />
        </div>
        <div className={styles.status}>
          <StatusBadge active={member.active} />
        </div>
        <p
          className={styles.departments}
          data-empty={!member.departments.length}
        >
          <RectangleStackIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 xl:hidden"
          />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="sr-only">Departments </span>
            {member.departments.length
              ? member.departments.map(({ label }) => label).join(', ')
              : '—'}
          </span>
        </p>
        <p
          className={styles.subcategory}
          data-empty={!member.shopNames.length}
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="xl:sr-only">Shops </span>
            {member.shopNames.length
              ? member.shopNames.join(', ')
              : '—'}
          </span>
        </p>
        <div className={styles.company}>
          <BuildingOffice2Icon
            aria-hidden="true"
            className="size-3.5 shrink-0 xl:hidden"
          />
          <span className="sr-only">Company </span>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {member.companyNames.join(' · ')}
          </span>
        </div>
      </div>
      {canEdit ? (
        <p className={styles.contact} data-empty={!member.phone}>
          <svg
            aria-hidden="true"
            className="size-4 shrink-0 xl:hidden"
            viewBox="0 0 24 24"
            fill="currentColor"
          >
            <path d="M12.04 2a9.9 9.9 0 0 0-8.57 14.85L2 22l5.28-1.39a9.9 9.9 0 1 0 4.76-18.61Zm0 18.12a8.2 8.2 0 0 1-4.19-1.15l-.3-.18-3.13.83.84-3.04-.2-.32a8.23 8.23 0 1 1 6.98 3.86Zm4.52-6.17c-.25-.12-1.46-.72-1.69-.8-.22-.08-.39-.12-.55.12-.17.25-.64.81-.78.97-.15.17-.29.19-.54.07-.25-.13-1.04-.38-1.98-1.22-.73-.65-1.23-1.46-1.38-1.71-.14-.25-.01-.38.11-.5.11-.11.25-.29.37-.44.13-.14.17-.25.25-.41.08-.17.04-.31-.02-.44-.06-.12-.55-1.33-.76-1.83-.2-.48-.4-.42-.55-.42h-.48c-.16 0-.43.06-.66.31-.22.25-.86.84-.86 2.06s.89 2.39 1.01 2.56c.12.16 1.74 2.65 4.2 3.71.59.25 1.04.4 1.4.51.59.19 1.13.16 1.55.1.47-.07 1.46-.6 1.66-1.17.21-.58.21-1.07.15-1.18-.06-.1-.22-.16-.47-.29Z" />
          </svg>
          <span className="sr-only">WhatsApp number </span>
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 xl:flex-col">
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {member.phone || '—'}
            </span>
            {member.phone && typeof member.whatsappVerified === 'boolean' ? (
              <WhatsAppVerificationBadge hasNumber verified={member.whatsappVerified} />
            ) : null}
          </span>
        </p>
      ) : null}
      <div className={styles.actions}>
        <Link
          href={path + query}
          className={styles.actionButton}
          aria-label={'View ' + member.name}
          title="View"
        >
          <EyeIcon aria-hidden="true" className="size-4" />
        </Link>
        {canEdit ? (
          <Link
            href={path + '/edit' + query}
            className={styles.actionButton}
            aria-label={'Edit ' + member.name}
            title="Edit"
          >
            <PencilSquareIcon aria-hidden="true" className="size-4" />
          </Link>
        ) : null}
      </div>
    </li>
  );
}

function TeamDirectory() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const me = useCurrentUser();
  const isAdmin = isAdminRole(me?.roles);
  const { companies, selectedCompany, canLoadCompanyData } = useCompanies();
  const activeCompanies = useMemo(
    () => companies.filter(({ status }) => status === 'active'),
    [companies],
  );
  const companyFilter = searchParams.get('company');
  const allCompanies =
    companyFilter === 'all' || (isAdmin && companyFilter === null);
  const companyId = allCompanies
    ? undefined
    : (activeCompanies.find(({ id }) => id === companyFilter)?.id ??
      selectedCompany?.id);
  const companyIds = useMemo(
    () =>
      allCompanies
        ? activeCompanies.map(({ id }) => id)
        : companyId
          ? [companyId]
          : [],
    [activeCompanies, allCompanies, companyId],
  );
  const roleFilter = isAdmin
    ? getTeamRoleFilter(searchParams.get('role'))
    : null;
  const [result, setResult] = useState<{
    key: string;
    members: TeamMember[];
    error: string;
  }>();
  const [attempt, setAttempt] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(25);
  const [search, setSearch] = useState('');
  const pageRequests = useLatestRequest();
  const resultKey = JSON.stringify([companyIds, isAdmin, attempt]);
  const current = result?.key === resultKey ? result : undefined;
  const busy = !current;
  const error = current?.error;

  useEffect(() => {
    if (!getToken()) {
      router.replace('/auth/login');
      return;
    }
    if (!canLoadCompanyData || !companyIds.length) return;
    const request = pageRequests.begin();
    const employeePath = '/employees';

    async function loadData() {
      try {
        const [rosters, admins] = await Promise.all([
          Promise.all(
            companyIds.map(async (id) => ({
              companyId: id,
              employees: await api<Employee[]>(employeePath, {
                headers: { 'x-company-id': id },
                signal: request.signal,
              }),
            })),
          ),
          isAdmin
            ? api<AdminAccount[]>('/owners', { signal: request.signal })
            : Promise.resolve([]),
        ]);
        if (request.isCurrent())
          setResult({
            key: resultKey,
            members: makeTeamDirectory(rosters, admins),
            error: '',
          });
      } catch (loadError) {
        if (!request.isCurrent()) return;
        setResult({
          key: resultKey,
          members: [],
          error:
            loadError instanceof Error
              ? loadError.message
              : 'Unable to load the team directory.',
        });
        if (isAuthenticationFailure(loadError)) {
          clearAuth();
          router.replace('/auth/login');
        }
      }
    }

    void loadData();
    return () => pageRequests.cancel();
  }, [
    canLoadCompanyData,
    companyIds,
    isAdmin,
    pageRequests,
    resultKey,
    router,
  ]);

  const filtered = filterTeamDirectory(
    current?.members ?? [],
    roleFilter,
    search,
    isAdmin,
  );
  const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
  const currentPage = Math.min(page, totalPages);
  const rows = filtered.slice(
    (currentPage - 1) * perPage,
    currentPage * perPage,
  );

  function handleSection(section: SectionKey) {
    setSidebarOpen(false);
    routeSection(router, section);
  }

  function toggleRole(role: Role | null) {
    const url = new URL(window.location.href);
    if (!role || role === roleFilter) url.searchParams.delete('role');
    else url.searchParams.set('role', role.toLowerCase());
    window.history.replaceState(null, '', url);
    setPage(1);
  }

  function changeCompany(value: string) {
    const url = new URL(window.location.href);
    url.searchParams.set('company', value);
    window.history.replaceState(null, '', url);
    setPage(1);
  }

  const temporaryEmployeesLink = (
    <Link href="/employees/temporary" className="overview-outline-action ml-auto min-h-11">
      Temporary employees
    </Link>
  );

  return (
    <main className="workspace-shell min-h-dvh lg:flex">
      <DashboardSidebar
        activeSection="employees"
        navItems={getWorkspaceNavItems()}
        onClose={() => setSidebarOpen(false)}
        onSelect={handleSection}
        open={sidebarOpen}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <DashboardTopbar
          title="Team"
          initials={me?.name.trim().charAt(0).toUpperCase() || 'A'}
          userEmail={me?.email}
          userName={me?.name}
          onMenuOpen={() => setSidebarOpen(true)}
          navigationOpen={sidebarOpen}
        />
        <section className="workspace-content space-y-5">
          {error ? (
            <div className="workspace-panel flex flex-wrap items-center justify-between gap-2 px-4 py-3">
              <p role="alert" className="text-sm text-[var(--danger)]">
                {error}
              </p>
              <button
                type="button"
                className="overview-outline-action"
                onClick={() => setAttempt((value) => value + 1)}
              >
                Try again
              </button>
            </div>
          ) : null}

          {!canLoadCompanyData ? (
            <>
              <div className="flex">{temporaryEmployeesLink}</div>
              <CompanyDataUnavailable />
            </>
          ) : (
            <section aria-label="Team directory" className={styles.directory}>
              <div className="workspace-panel space-y-2.5 p-3 sm:p-5">
                <div className={styles.toolbar}>
                  <label className="relative block min-w-0">
                    <span className="sr-only">
                      {isAdmin
                        ? 'Search by name, email, or WhatsApp number'
                        : 'Search team by name'}
                    </span>
                    <MagnifyingGlassIcon
                      aria-hidden="true"
                      className="pointer-events-none absolute top-3.5 left-3.5 size-4 text-[var(--muted)]"
                    />
                    <input
                      type="search"
                      className="workspace-field h-11 w-full rounded-lg border pr-3 pl-10 text-base placeholder:text-[var(--muted)] sm:text-sm"
                      onChange={(event) => {
                        setPage(1);
                        setSearch(event.target.value);
                      }}
                      placeholder={isAdmin ? 'Search team' : 'Search by name'}
                      value={search}
                    />
                  </label>
                  <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
                    <div className="relative min-w-0">
                      <BuildingOffice2Icon
                        aria-hidden="true"
                        className="pointer-events-none absolute top-3.5 left-3 size-4 text-[var(--workspace-primary)]"
                      />
                      <select
                        aria-label="Company"
                        value={allCompanies ? 'all' : companyId}
                        onChange={(event) => changeCompany(event.target.value)}
                        className="workspace-field min-h-11 w-full min-w-0 rounded-lg border pr-2 pl-9 text-base sm:text-sm"
                      >
                        <option value="all">All companies</option>
                        {activeCompanies.map(({ id, name }) => (
                          <option key={id} value={id}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <TeamHeader
                      canAdd={isAdmin}
                      companyId={companyId}
                      allCompanies={allCompanies}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {isAdmin ? (
                    <div role="group" aria-label="Filter by role" className={styles.roleFilters}>
                      <button
                        type="button"
                        aria-pressed={roleFilter === null}
                        className={`${roleFilterClass} ${roleFilter === null ? 'border-slate-300 bg-slate-100 text-slate-900' : unselectedRoleFilterClass}`}
                        onClick={() => toggleRole(null)}
                      >
                        All
                      </button>
                      {teamRoles.map(({ value, label, badge }) => (
                        <button
                          key={value}
                          type="button"
                          aria-pressed={roleFilter === value}
                          className={`${roleFilterClass} ${roleFilter === value ? badge : unselectedRoleFilterClass}`}
                          onClick={() => toggleRole(value)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {temporaryEmployeesLink}
                </div>
              </div>
              {busy ? (
                <WorkspaceLoading message="Loading team..." />
              ) : rows.length ? (
                <div className={styles.membersPanel}>
                  <div
                    className={styles.columnHead}
                    data-contact={isAdmin}
                    aria-hidden="true"
                  >
                    <span className={styles.identity}>Name</span>
                    <span className={styles.role}>Role</span>
                    <span className={styles.status}>Status</span>
                    <span className={styles.departments}>Departments</span>
                    <span className={styles.subcategory}>Shops</span>
                    <span className={styles.company}>Company</span>
                    {isAdmin ? (
                      <span className={styles.contact}>WhatsApp number</span>
                    ) : null}
                    <span className={styles.actions}>Actions</span>
                  </div>
                  <ul
                    role="list"
                    aria-label="Team members"
                    aria-busy={busy}
                    className={styles.members}
                  >
                    {rows.map((member) => (
                      <MemberRow
                        key={member.role + ':' + member.id}
                        member={member}
                        canEdit={isAdmin}
                        allCompanies={allCompanies}
                      />
                    ))}
                  </ul>
                </div>
              ) : !error ? (
                <div
                  role="status"
                  className="workspace-panel flex items-center gap-3 p-5 text-sm text-[var(--muted)]"
                >
                  <UserGroupIcon
                    aria-hidden="true"
                    className="size-6 shrink-0 text-[var(--workspace-primary)]"
                  />
                  {roleFilter || search.trim()
                    ? 'No team members match your filters.'
                    : 'No team members found.'}
                </div>
              ) : null}
              {filtered.length ? (
                <div className="workspace-panel p-4 sm:px-5">
                  <PaginationBar
                    busy={busy}
                    itemLabel="Team members"
                    page={currentPage}
                    perPage={perPage}
                    total={filtered.length}
                    totalPages={totalPages}
                    onPageChange={setPage}
                    onPerPageChange={(value) => {
                      setPage(1);
                      setPerPage(value);
                    }}
                  />
                </div>
              ) : null}
            </section>
          )}
        </section>
      </div>
    </main>
  );
}

export default function EmployeesPage() {
  return (
    <Suspense fallback={<WorkspaceLoading message="Loading team..." />}>
      <TeamDirectory />
    </Suspense>
  );
}
