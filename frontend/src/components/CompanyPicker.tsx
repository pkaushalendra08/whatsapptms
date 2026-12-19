'use client';

import { useCompanies } from '../app/companies/company-workspace';
import { WorkspaceIcon } from './WorkspaceIcon';

export function CompanyPicker({ compact = false, disabled = false, inHeader = false }: {
  compact?: boolean; disabled?: boolean; inHeader?: boolean;
}) {
  const { companies, selectedCompany, selectCompany } = useCompanies();
  const active = companies.filter(({ status }) => status === 'active');
  if (!selectedCompany) return null;

  return (
    <div className={`relative min-w-0 ${compact ? 'w-60 max-w-[calc(100vw-2rem)]' : ''}`}>
      {(!inHeader || active.length < 2) && <WorkspaceIcon name="building-2" className="pointer-events-none absolute top-3.5 left-3 size-4 text-[var(--workspace-primary)]" />}
      {active.length > 1 ? (
        <>
          <select
            aria-label="Company"
            title={selectedCompany.name}
            disabled={disabled}
            className={inHeader
              ? 'peer absolute inset-0 z-10 size-full cursor-pointer rounded-lg bg-[var(--surface-strong)] text-base opacity-0 disabled:cursor-wait'
              : 'workspace-field min-h-11 w-full min-w-0 rounded-lg border pr-2 pl-9 text-base sm:text-sm'}
            value={selectedCompany.id}
            onChange={(event) => selectCompany(event.target.value)}
          >
            {active.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
          {inHeader && (
            <span aria-hidden="true" className="flex min-h-11 items-center gap-1 rounded-lg border border-[var(--line)] bg-[var(--workspace-accent-soft)] px-2 text-[0.875rem] font-semibold leading-tight text-[var(--workspace-primary-hover)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-emerald-300 peer-disabled:opacity-75">
              <span className="line-clamp-2 min-w-0 flex-1 [overflow-wrap:anywhere]">{selectedCompany.name}</span>
              <WorkspaceIcon name="chevron-down" className="size-3 shrink-0" />
            </span>
          )}
        </>
      ) : (
        <p className="workspace-field min-h-11 rounded-lg border py-2.5 pr-3 pl-9 text-sm font-medium [overflow-wrap:anywhere]">
          {selectedCompany.name}
        </p>
      )}
    </div>
  );
}
