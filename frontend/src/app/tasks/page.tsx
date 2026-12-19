'use client';

import { Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { AdjustmentsHorizontalIcon, ArrowPathIcon, ArrowUturnRightIcon, MagnifyingGlassIcon, PencilSquareIcon, PhotoIcon, PlusIcon, TrashIcon } from '@heroicons/react/24/outline';
import { BrandedLoader } from '../../components/BrandedLoader';
import { DashboardSidebar, DashboardTopbar } from '../../components/DashboardShell';
import { WorkspaceLoading } from '../../components/WorkspaceLoading';
import { PaginationBar } from '../../components/PaginationBar';
import { useCurrentUser } from '../../components/SessionBoundary';
import { WorkspaceIcon } from '../../components/WorkspaceIcon';
import { CompanyDataUnavailable, useCompanies } from '../companies/company-workspace';
import type { Company } from '../companies/company-types';
import { organizationDepartments, organizationPath, shopLabel, taskShopLabel, useOrganization, type Organization } from '../companies/organization-api';
import { TaskAssistance } from '../assistance/TaskAssistance';
import { loadCompanyOverviews } from '../dashboard/company-overview';
import type { Employee, PaginatedResponse, ReportingAssignment, Task, TaskProgressPreview, TemporaryEmployee } from '../dashboard/types';
import { temporaryDirectoryPath } from '../employees/temporary-directory';
import { api, ApiError, apiBlob } from '../lib/api';
import { formatDateInIndia, indiaCalendarDate } from '../lib/date';
import { useLatestRequest } from '../lib/useLatestRequest';
import { getWorkspaceNavItems, routeSection } from '../lib/workspace';
import { canUpdateReport, employeeTaskInView, reportingInView, taskListView, taskStatusLabels, taskWorkflow, type EmployeeWorkType } from './task-presentation';
import { TaskDepartmentField } from './TaskDepartmentField';
import { TaskDeleteDialog } from './TaskDeleteDialog';
import { FreezeTasks } from './FreezeTasks';
import { collectRequests, latestAssignmentReplies, type FreezeRequest } from './freeze-requests';
import { RescheduleMessage, useRescheduleNames } from './reschedule-messages';
import { RequestRescheduleDialog, type RescheduleTarget } from './RequestRescheduleDialog';
import { TaskForwardDialog } from './TaskForwardDialog';
import { TaskForwardedBadge } from './TaskForwardedBadge';
import { TaskAssigneeNames, TemporaryEmployeeBadge } from './TaskAssigneeNames';
import { EmployeeDailyUpdate, EmployeeDailyUpdateFeedback, useEmployeeDailyUpdate } from './EmployeeDailyUpdate';
import { AdminTaskReviewActions, AdminTaskReviewEvidence, useAdminTaskReviews } from './AdminTaskReviews';
import {
  SupervisorDailyReport, SupervisorProgress,
  SupervisorTaskReviewEvidence, useSupervisorTaskReviews,
} from './SupervisorTaskReviews';
import { TaskQuickUpdate, type QuickUpdateSubmission } from './TaskQuickUpdate';
import { openTaskReviewPhoto } from './TaskReviewPhoto';
import { readTaskHandoffs, TaskAssignmentHistory, TaskUpdates, type TaskHandoff } from './TaskUpdates';
import { saveTaskProgress, saveTemporaryTaskProgress } from './task-progress';
import { orderCompanyTasks, pageCompanyTasks } from './task-list-data';
import { employeeHierarchyByTask, employeeNeedsFreshUpdate, useTaskHierarchy, type HierarchyEvent, type HierarchyReviewItem } from './task-hierarchy';
import styles from './tasks.module.css';

const field = 'workspace-field h-11 min-w-0 w-full rounded-lg border px-3 text-sm';
const initialFilters = { assignee: '', temporaryEmployeeId: '', supervisor: '', datePeriod: '', departmentId: '', shopId: '' };
const temporaryAssigneePrefix = 'temporary:';
const taskViews = [['active', 'Active Tasks'], ['done', 'Done Tasks'], ['freeze', 'Freeze Tasks']] as const;
type TaskView = (typeof taskViews)[number][0];
type SupervisorScope = 'all' | 'mine' | 'team';

type CompanyData<T> = { company: Company; data: T | null };

async function readCompanyData<T>(
  companies: readonly Company[],
  load: (company: Company) => Promise<T>,
  signal: AbortSignal,
): Promise<CompanyData<T>[]> {
  const results = new Map<string, T | null>();
  await loadCompanyOverviews(companies, load, (id, result) => results.set(id, result), () => !signal.aborted);
  return companies.map((company) => ({ company, data: results.get(company.id) ?? null }));
}

function companyDepartmentOptions(organization: Organization, companyName: string) {
  return organization.uncategorizedDepartments.map((department) => ({
    ...department, name: `${department.name} · ${companyName}`,
  }));
}

function combineOrganizations(companies: CompanyData<Organization>[]): Organization {
  const subcategories = companies.flatMap(({ data }) =>
    data?.allowsSubcategories ? data.subcategories.map((shop) => ({ ...shop, name: shop.name + ' · ' })) : []);
  return {
    allowsSubcategories: subcategories.length > 0,
    subcategories,
    uncategorizedDepartments: companies.flatMap(({ company, data }) =>
      data ? companyDepartmentOptions(data, company.name) : []),
  };
}

const taskMobileQuery = '(width < 48rem)';

function subscribeToTaskViewport(onChange: () => void) {
  const viewport = window.matchMedia(taskMobileQuery);
  viewport.addEventListener('change', onChange);
  return () => viewport.removeEventListener('change', onChange);
}

function useTaskMobileViewport(enabled = true) {
  return useSyncExternalStore(subscribeToTaskViewport, () => enabled && window.matchMedia(taskMobileQuery).matches, () => false);
}

function TaskFilterPanel({ children }: { children: (mobile: boolean) => ReactNode }) {
  const mobile = useTaskMobileViewport();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();

  if (!mobile) return <div className={styles.desktopFilters}>{children(false)}</div>;

  return (
    <>
      <button ref={trigger} type="button" className="overview-outline-action workspace-compact-action"
        aria-haspopup="dialog" aria-controls={id} onClick={() => dialog.current?.showModal()}>
        <AdjustmentsHorizontalIcon aria-hidden="true" className="size-4" />
        View filters
      </button>
      <dialog ref={dialog} id={id} aria-labelledby={id + '-title'} onClose={() => trigger.current?.focus()}
        className="workspace-panel fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto overscroll-contain rounded-xl p-4 text-[var(--text)] backdrop:bg-black/30">
        <header className="mb-3 flex items-center justify-between gap-2">
          <h2 id={id + '-title'} className="text-lg font-semibold">Task filters</h2>
          <button type="button" className="overview-outline-action min-h-11" onClick={() => dialog.current?.close()}>Close</button>
        </header>
        <div className={styles.mobileFilters}>{children(true)}</div>
      </dialog>
    </>
  );
}

function AdminTaskRecipients({ task, forwarded }: { task: Task; forwarded: boolean }) {
  const [result, setResult] = useState<{ task: Task; handoffs: TaskHandoff[] | null }>();
  const handoffs = result?.task === task ? result.handoffs : undefined;

  useEffect(() => {
    if (!forwarded) return;
    const request = new AbortController();
    void readTaskHandoffs(task, request.signal).then(
      (handoffs) => { if (!request.signal.aborted) setResult({ task, handoffs }); },
      () => { if (!request.signal.aborted) setResult({ task, handoffs: null }); },
    );
    return () => request.abort();
  }, [forwarded, task]);

  const temporary = task.temporaryEmployees?.length ? (
    <p className="text-sm [overflow-wrap:anywhere]">
      <strong><TaskAssigneeNames employees={[]} temporaryEmployees={task.temporaryEmployees} /></strong>
    </p>
  ) : null;

  if (forwarded && handoffs === undefined) return <><p className="text-sm">Loading recipients…</p>{temporary}</>;

  const assigned = task.assignedEmployees.filter(({ id }) => !handoffs?.some(({ employeeId }) => employeeId === id));
  return (
    <>
      {assigned.length > 0 || (!forwarded && !temporary) ? (
        <p className="text-sm [overflow-wrap:anywhere]"><strong>{assigned.map(({ name }) => name).join(', ') || 'Unassigned'}</strong></p>
      ) : null}
      {forwarded && !handoffs?.length && !task.forwardedTemporaryAssignments?.length ? (
        <p className="text-xs text-[var(--muted)]">Forwarded recipients unavailable</p>
      ) : null}
      {handoffs?.map(({ assignmentId, fromName, name }) => (
        <p key={assignmentId} className="text-sm [overflow-wrap:anywhere]">
          <strong>{fromName || 'Unavailable'}</strong><span aria-hidden="true"> → </span><span className="sr-only"> forwarded to </span><strong>{name}</strong>
        </p>
      ))}
      {temporary}
    </>
  );
}

type TaskUpdatePreview = TaskProgressPreview & {
  photoWebViewLink?: string | null;
};

type UpdatePhoto = Parameters<typeof openTaskReviewPhoto>[0];

function TaskLatestUpdate({ update, taskTitle, mobile, submitted, photo, assigneeName, showPhotoAttachment }: {
  update: TaskUpdatePreview; taskTitle: string; mobile: boolean; submitted?: boolean;
  photo?: UpdatePhoto; assigneeName?: string; showPhotoAttachment?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const text = useRef<HTMLParagraphElement>(null);
  const textId = useId();
  const showFullNote = Boolean(assigneeName) || (mobile && expanded);
  const separator = <>{' '}<span aria-hidden="true" className="inline-block size-1 rounded-full bg-[var(--text)] align-middle" />{' '}</>;
  const photoLabel = `Open update photo for ${assigneeName ?? taskTitle} in new tab`;
  const photoActionClass = `overview-text-action ${styles.taskUpdatePhoto}`;
  const photoIcon = <PhotoIcon aria-hidden="true" className="size-4" />;

  useEffect(() => {
    const preview = text.current;
    if (!mobile || showFullNote || !update.note || !preview) return;

    const observer = new ResizeObserver(() => {
      setTruncated(preview.scrollHeight > preview.clientHeight);
    });
    observer.observe(preview);
    return () => observer.disconnect();
  }, [mobile, showFullNote, update.note]);

  return (
    <div role="group" aria-label={assigneeName ? `Latest update for ${assigneeName}` : 'Latest update'}
      className={'col-span-full mt-1 flex min-w-0 items-center gap-1 rounded-md px-2 py-0.5 text-xs text-[var(--muted)] ' +
        (update.status === 'COMPLETED' ? 'bg-[var(--workspace-accent-soft)]' : 'bg-sky-100')}>
      <div className={'relative ' + (mobile && truncated ? 'min-h-11 min-w-11' : 'min-w-0')}>
        <p id={textId} ref={text} className={'[overflow-wrap:anywhere]' + (showFullNote ? '' : ' line-clamp-2')}>
          {assigneeName ? <><strong className="text-[var(--text)]">{assigneeName}</strong>{separator}</> : null}
          <span className="whitespace-nowrap">
            <span className="font-semibold text-[var(--text)]">{update.status === 'COMPLETED' ? 'Done' : 'Working'}</span>
            {separator}
            <time dateTime={update.recordedAt}>{formatDateInIndia(update.recordedAt)}</time>
            {submitted ? <span className="ms-1.5 font-semibold">Submitted</span> : null}
          </span>
          {update.note ? <>{separator}<span title={update.note}>{update.note}</span></> : null}
        </p>
        {mobile && truncated ? (
          <button type="button" className="absolute inset-0 w-full cursor-pointer rounded-sm" onClick={() => setExpanded((open) => !open)}
            aria-expanded={showFullNote} aria-controls={textId} aria-label={showFullNote ? 'Collapse update' : 'Expand update'} />
        ) : null}
      </div>
      {update.hasPhoto && update.photoWebViewLink ? (
        <a href={update.photoWebViewLink} target="_blank" rel="noopener noreferrer"
          aria-label={photoLabel} className={photoActionClass}>
          {photoIcon}
        </a>
      ) : photo ? (
        <button type="button" aria-label={photoLabel} className={photoActionClass}
          onClick={() => void openTaskReviewPhoto(photo)}>
          {photoIcon}
        </button>
      ) : showPhotoAttachment && update.hasPhoto ? (
        <span className="shrink-0 text-xs" title="Photo attached">Photo attached</span>
      ) : null}
    </div>
  );
}

function EmployeeTaskRejection({ event, needsFreshUpdate, dayLocked }: {
  event: HierarchyEvent; needsFreshUpdate: boolean; dayLocked: boolean;
}) {
  const adminRejection = event.actorRole === 'ADMIN';
  return (
    <section aria-label="Task returned for update" className={styles.employeeRejection}>
      {adminRejection ? <h3 className="font-semibold text-[var(--danger)]">Not approved by Admin</h3> : null}
      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
        {!adminRejection ? <><span className="font-semibold text-[var(--danger)]">Supervisor:</span>{' '}</> : null}
        {event.message}
      </p>
      {adminRejection && needsFreshUpdate ? (
        <p className="font-medium text-[var(--muted)]">
          {dayLocked ? 'Fresh update required after the next Kolkata rollover.' : 'Fresh update required.'}
        </p>
      ) : null}
    </section>
  );
}

type ReturnNote = { message: string; name?: string; repliedAt: string };

function EmployeeEvidence({ dailyUpdate, review, returnNote, title, mobile, dayLocked, readPhoto, reporting }: {
  dailyUpdate?: TaskUpdatePreview; review?: { latest: HierarchyReviewItem; rejection?: HierarchyEvent };
  returnNote?: ReturnNote;
  title: string; mobile: boolean; dayLocked: boolean; readPhoto: UpdatePhoto['readPhoto']; reporting?: boolean;
}) {
  const published = review?.latest;
  const latest = published && (!dailyUpdate || Date.parse(published.recordedAt) > Date.parse(dailyUpdate.recordedAt))
    ? { updateId: published.progressUpdateId, status: published.progressKind, recordedAt: published.recordedAt,
      note: published.note, hasPhoto: published.hasPhoto } : dailyUpdate;
  const submitted = Boolean(published && published.progressUpdateId === latest?.updateId);
  const rejection = review?.rejection && employeeNeedsFreshUpdate(review.rejection, published?.recordedAt)
    ? review.rejection : undefined;
  const showReply = returnNote && (!latest || Date.parse(returnNote.repliedAt) > Date.parse(latest.recordedAt));
  return <>
    {showReply ? <RescheduleMessage name={returnNote.name} message={returnNote.message} /> :
      latest ? <TaskLatestUpdate key={latest.updateId} update={latest} taskTitle={title} mobile={mobile} submitted={submitted}
      showPhotoAttachment={reporting}
      photo={submitted && published?.hasPhoto ? { itemId: published.id, readPhoto } : undefined} /> : null}
    {rejection ? <EmployeeTaskRejection event={rejection} dayLocked={dayLocked}
      needsFreshUpdate={employeeNeedsFreshUpdate(rejection, latest?.recordedAt)} /> : null}
  </>;
}

function EmployeeTaskDetails({ task, shop, revision, showHistories }: {
  task: Task; shop?: string; revision: number; showHistories: boolean;
}) {
  const [progressOpen, setProgressOpen] = useState(false);
  const [assignmentOpen, setAssignmentOpen] = useState(false);
  const path = '/tasks/' + encodeURIComponent(task.id);
  const location = [task.companyName, shop, task.departmentName].filter(Boolean).join(' · ');

  return (
    <section aria-label="Task details" className={styles.inlineChat}>
      <div className={styles.conversation}>
        <div className={`${styles.bubble} ${styles.taskInstructions}`}>
          <h3 className="text-sm font-semibold">Task instructions</h3>
          {location ? <p className="mt-1 text-sm text-[var(--muted)] [overflow-wrap:anywhere]">{location}</p> : null}
          <p className="mt-1 whitespace-pre-wrap text-sm leading-6 [overflow-wrap:anywhere]">
            {task.description || 'See the task title for what to do.'}
          </p>
        </div>
      </div>
      {showHistories ? <div className={styles.taskHistories}>
        <details onToggle={(event) => setProgressOpen(event.currentTarget.open)}>
          <summary>Progress history</summary>
          {progressOpen ? <TaskUpdates path={path} revision={revision} /> : null}
        </details>
        <details onToggle={(event) => setAssignmentOpen(event.currentTarget.open)}>
          <summary>Assignment history</summary>
          {assignmentOpen ? <TaskAssignmentHistory path={path} /> : null}
        </details>
      </div> : null}
    </section>
  );
}

function TasksList() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const requestedTaskId = searchParams.get('taskId');
  const requestedView = searchParams.get('view');
  const urlView = requestedView === 'active' || requestedView === 'done' ? requestedView : undefined;
  const viewer = useCurrentUser();
  const role = viewer?.roles[0];
  const admin = role === 'ADMIN';
  const supervisor = role === 'SUPERVISOR';
  const employee = role === 'EMPLOYEE';
  const freezeView = requestedView === 'freeze' && (employee || supervisor || admin);
  const linkedRequestId = freezeView ? searchParams.get('requestId') : null;
  const mobile = useTaskMobileViewport(admin || employee || supervisor);
  const updateLayout = admin || supervisor;
  const mobileUpdateLayout = mobile && updateLayout;
  const teamMember = employee || supervisor;
  const { canLoadCompanyData, companies, selectedCompany, selectCompany, loading: companiesLoading, error: companyError } = useCompanies();
  const activeCompanies = useMemo(() => companies.filter(({ status }) => status === 'active'), [companies]);
  const workspaceCompanyId = selectedCompany?.id ?? viewer?.companyId;
  const filterCompanyId = searchParams.get('company');
  const filterCompany = activeCompanies.find(({ id }) => id === filterCompanyId);
  const companyId = admin ? filterCompany?.id : workspaceCompanyId;
  const linkCompany = linkedRequestId ? filterCompany : undefined;
  const companyMismatch = Boolean(linkedRequestId && filterCompanyId && filterCompanyId !== companyId);
  const attemptedLink = useRef('');
  useEffect(() => {
    if (!linkedRequestId) { attemptedLink.current = ''; return; }
    if (!companyMismatch || !linkCompany || admin || companiesLoading) return;
    const key = JSON.stringify([linkedRequestId, linkCompany.id]);
    if (attemptedLink.current === key) return;
    attemptedLink.current = key;
    selectCompany(linkCompany.id);
  }, [admin, companiesLoading, companyMismatch, linkCompany, linkedRequestId, selectCompany]);
  const freezeCompanyIds = useMemo(() => companyId ? [companyId] : admin ? activeCompanies.map(({ id }) => id) : [],
    [activeCompanies, admin, companyId]);
  const hierarchyCompanyId = teamMember ? companyId : undefined;
  const adminCompanyIds = useMemo(() => admin && canLoadCompanyData
    ? companyId ? [companyId] : activeCompanies.map(({ id }) => id)
    : [], [activeCompanies, admin, canLoadCompanyData, companyId]);
  const employeeDaily = useEmployeeDailyUpdate(employee && canLoadCompanyData ? companyId : undefined, viewer?.id);
  const hierarchy = useTaskHierarchy(canLoadCompanyData ? hierarchyCompanyId : undefined, viewer?.id);
  const supervisorReviews = useSupervisorTaskReviews(hierarchy, refreshTaskDetails,
    supervisor && canLoadCompanyData && companyId && viewer?.id ? JSON.stringify([companyId, viewer.id]) : undefined);
  const { refresh: refreshHierarchy } = hierarchy;
  const { refresh: refreshDaily } = employeeDaily;
  const dailyLocalDate = employeeDaily.summary?.localDate;
  const dailySubmissionStatus = employeeDaily.summary?.status;
  const { reworkTaskIds, lateForwardedTaskIds } = employeeDaily.summary ?? {};
  const editableSubmittedTaskIds = useMemo(
    () => new Set([...(reworkTaskIds ?? []), ...(lateForwardedTaskIds ?? [])]),
    [reworkTaskIds, lateForwardedTaskIds],
  );
  const lateForwardedRevision = lateForwardedTaskIds?.join(',');
  const latestEmployeeUpdates = useMemo(() => new Map(
    employeeDaily.summary?.latestUpdates.map((update) => [update.taskId, update]),
  ), [employeeDaily.summary?.latestUpdates]);
  const latestReportingUpdates = useMemo(() => new Map(
    employeeDaily.summary?.latestReportingUpdates?.map((update) => [update.assignmentId, update]),
  ), [employeeDaily.summary?.latestReportingUpdates]);
  const editableReporting = employeeDaily.summary?.editableReportingAssignmentIds;
  const reportingDayRevision = editableReporting?.join(',');
  const employeeReviews = useMemo(
    () => employeeHierarchyByTask(employee ? hierarchy.data?.items.filter((item) => !item.temporaryEmployeeId) ?? [] : []),
    [employee, hierarchy.data?.items],
  );
  const reportingReviews = useMemo(() => employeeHierarchyByTask(
    employee ? hierarchy.data?.items.filter((item) => item.temporaryEmployeeId) ?? [] : [], 'assignmentId',
  ), [employee, hierarchy.data?.items]);
  const employeeReviewRevision = employee
    ? hierarchy.data?.items.map(({ id, revision }) => `${id}:${revision}`).sort().join(',')
    : undefined;
  const allCompanies = admin && !companyId;
  const scopeKey = allCompanies ? JSON.stringify(activeCompanies.map(({ id }) => id)) : (companyId ?? '');
  const scopedOrganization = useOrganization(canLoadCompanyData ? companyId : undefined, true);
  const [organizations, setOrganizations] = useState<{ scopeKey: string; companies: CompanyData<Organization>[] }>();
  const [organizationAttempt, setOrganizationAttempt] = useState(0);
  const companyOrganizations = organizations?.scopeKey === scopeKey ? organizations.companies : undefined;
  const organization = allCompanies ? {
    result: companyOrganizations ? {
      value: combineOrganizations(companyOrganizations),
      error: companyOrganizations.some(({ data }) => !data) ? 'Could not load organization filters for every company.' : undefined,
    } : undefined,
    refresh: () => setOrganizationAttempt((value) => value + 1),
  } : scopedOrganization;
  const structure = organization.result?.value;
  const shops = structure?.allowsSubcategories ? structure.subcategories : [];
  const placements = organizationDepartments(structure);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [rosterResult, setRoster] = useState<{ scopeKey: string; people: Employee[]; error?: string }>();
  const roster = rosterResult?.scopeKey === scopeKey ? rosterResult : undefined;
  const [temporaryRosterResult, setTemporaryRoster] = useState<{ scopeKey: string; people: TemporaryEmployee[]; error?: string }>();
  const temporaryRoster = temporaryRosterResult?.scopeKey === scopeKey ? temporaryRosterResult : undefined;
  const [rosterAttempt, setRosterAttempt] = useState(0);
  const [scope, setScope] = useState<SupervisorScope>('all');
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(25);
  const [search, setSearch] = useState('');
  const [searchDismissed, setSearchDismissed] = useState(false);
  const [showDateFilters, setShowDateFilters] = useState(false);
  const [period, setPeriod] = useState<'day' | 'month' | 'year'>('day');
  const [filters, setFilters] = useState(initialFilters);
  const [filterNotice, setFilterNotice] = useState('');
  const shopId = shops.some(({ id }) => id === filters.shopId) ? filters.shopId : '';
  const shopCompany = shopId
    ? companyOrganizations?.find(({ data }) => data?.subcategories.some(({ id }) => id === shopId))
    : undefined;
  const departmentOrganization = shopCompany?.data ?? structure;
  const departmentCompanyName = shopCompany?.company.name ?? (admin ? filterCompany?.name : selectedCompany?.name ?? viewer?.companyName);
  const departmentStructure = departmentOrganization && departmentCompanyName
    ? { ...departmentOrganization, uncategorizedDepartments: companyDepartmentOptions(departmentOrganization, departmentCompanyName) }
    : departmentOrganization;
  const employeeScope = employee && viewer && companyId ? JSON.stringify([companyId, viewer.id]) : '';
  const [employeeFilter, setEmployeeFilter] = useState<{ scope: string; workType: EmployeeWorkType; reportPersonId: string }>();
  const workType = employeeFilter?.scope === employeeScope ? employeeFilter.workType : 'all';
  const reportPersonId = employeeFilter?.scope === employeeScope ? employeeFilter.reportPersonId : '';
  const targetId = freezeView || filters.departmentId || shopId || filters.temporaryEmployeeId ? null : requestedTaskId;
  const [taskResult, setTaskResult] = useState<{ scopeKey: string; data: PaginatedResponse<Task> | Task[] }>();
  const scopedResult = taskResult?.scopeKey === scopeKey ? taskResult.data : undefined;
  const tasks = Array.isArray(scopedResult) ? pageCompanyTasks(scopedResult, page, perPage) : scopedResult;
  const requestPage = allCompanies ? undefined : page;
  const requestSize = allCompanies ? undefined : perPage;
  const [focused, setFocused] = useState<{ id: string; scopeKey: string; task?: Task; error?: string }>();
  const [assistanceTarget, setAssistanceTarget] = useState<{ taskId: string; reportingAssignmentId?: string }>();
  const [forwardingTask, setForwardingTask] = useState<Task>();
  const [editingForwardId, setEditingForwardId] = useState<string>();
  const [deletingTask, setDeletingTask] = useState<{ task: Task; scopeKey: string; viewerId: string }>();
  const [rescheduleTarget, setRescheduleTarget] = useState<(RescheduleTarget & { viewerId: string })>();
  const rescheduleTrigger = useRef<HTMLButtonElement>(null);
  const [activeQuickUpdateId, setActiveQuickUpdateId] = useState<string>();
  const [refreshAttempt, setRefreshAttempt] = useState(0);
  const [reportPeopleResult, setReportPeopleResult] = useState<{
    scopeKey: string; people?: { id: string; name: string }[]; error?: string;
  }>();
  const reportPeople = reportPeopleResult?.scopeKey === employeeScope ? reportPeopleResult : undefined;
  const [replyRevision, setReplyRevision] = useState(0);
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [updateNotice, setUpdateNotice] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const requests = useLatestRequest();
  const detailRequests = useLatestRequest();
  const targetRef = useRef<HTMLLIElement>(null);
  const quickUpdateNotice = useRef<HTMLParagraphElement>(null);
  const forwardTrigger = useRef<{ button: HTMLButtonElement; taskLink: HTMLAnchorElement | null }>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const taskSearch = useRef<HTMLInputElement>(null);
  const linkedResult = focused?.id === targetId && focused.scopeKey === scopeKey ? focused : undefined;
  const linked = linkedResult?.task ?? tasks?.items.find(({ id, companyId: taskCompany }) =>
    id === targetId && (!companyId || taskCompany === companyId));
  const currentView = urlView ?? (linked && !(employee && linked.reportingAssignments?.some((entry) => reportingInView(entry, 'active')))
    ? taskListView(linked, employee) : 'active');
  const selectedView = freezeView ? 'freeze' : currentView;
  const waitingForLinkedView = Boolean(targetId) && !urlView && !linkedResult;
  const finalizedLink = employee && workType === 'all' && linked?.hierarchyCompleted ? linked : undefined;
  const visibleLink = linked && (employee ? employeeTaskInView(linked, currentView, workType, reportPersonId) : taskListView(linked, false) === currentView)
    ? linked : undefined;
  const linkedId = visibleLink?.id;
  const searchKey = search.trim();
  const deleteTarget = updateLayout && deletingTask?.scopeKey === scopeKey && deletingTask.viewerId === viewer?.id
    ? deletingTask.task : undefined;

  useEffect(() => {
    if (employeeReviewRevision !== undefined) void refreshDaily();
  }, [employeeReviewRevision, refreshDaily]);

  const refreshRescheduleData = useCallback(() => {
    setReplyRevision((value) => value + 1);
    setRefreshAttempt((attempt) => attempt + 1);
    setDetailAttempt((attempt) => attempt + 1);
    if (employee) void refreshDaily();
  }, [employee, refreshDaily]);

  useEffect(() => {
    if (!canLoadCompanyData || !role) return;
    let timer: number;
    let afterScheduler: number | undefined;
    function scheduleMidnight() {
      window.clearTimeout(timer);
      const tomorrow = indiaCalendarDate(Date.now() + 86_400_000);
      timer = window.setTimeout(() => {
        refreshRescheduleData();
        // The backend releases assignments on its minute tick, which can finish after this read.
        afterScheduler = window.setTimeout(refreshRescheduleData, 65_000);
        scheduleMidnight();
      }, Math.max(1, Date.parse(tomorrow + 'T00:00:00+05:30') - Date.now()));
    }
    const onVisible = () => { if (!document.hidden) { refreshRescheduleData(); scheduleMidnight(); } };
    const onReturn = (event: PageTransitionEvent) => { if (event.persisted) onVisible(); };
    scheduleMidnight();
    window.addEventListener('tms:task-reschedule-changed', refreshRescheduleData);
    window.addEventListener('pageshow', onReturn);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(afterScheduler);
      window.removeEventListener('tms:task-reschedule-changed', refreshRescheduleData);
      window.removeEventListener('pageshow', onReturn);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [canLoadCompanyData, role, refreshRescheduleData]);

  function rescheduleChanged() {
    refreshRescheduleData();
    if (supervisor) void refreshHierarchy();
    window.dispatchEvent(new Event('tms:task-reschedule-mutated'));
  }

  useEffect(() => {
    if (!employee || !canLoadCompanyData) return;
    const refreshReporting = () => {
      setReplyRevision((value) => value + 1);
      setRefreshAttempt((attempt) => attempt + 1);
      setDetailAttempt((attempt) => attempt + 1);
      void refreshDaily();
      void refreshHierarchy();
    };
    window.addEventListener('tms:task-reporting-changed', refreshReporting);
    return () => window.removeEventListener('tms:task-reporting-changed', refreshReporting);
  }, [canLoadCompanyData, employee, refreshDaily, refreshHierarchy]);

  useEffect(() => {
    if (!canLoadCompanyData || employee || !role) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const loadRoster = async () => {
      if (!allCompanies) return { people: await api<Employee[]>('/employees', {
        signal, headers: companyId ? { 'x-company-id': companyId } : undefined,
      }) };
      const rosters = await readCompanyData(activeCompanies,
        (company) => api<Employee[]>('/employees', { signal, headers: { 'x-company-id': company.id } }), signal);
      return {
        people: rosters.flatMap(({ data }) => data ?? []),
        error: rosters.some(({ data }) => !data) ? 'Could not load people for every company.' : undefined,
      };
    };
    void loadRoster().then(
      (result) => { if (!signal.aborted) setRoster({ scopeKey, ...result }); },
      () => { if (!signal.aborted) setRoster({ scopeKey, people: [], error: 'Could not load people for the filters.' }); },
    );
    return () => controller.abort();
  }, [activeCompanies, allCompanies, canLoadCompanyData, companyId, employee, role, rosterAttempt, scopeKey]);

  useEffect(() => {
    if (!canLoadCompanyData || (!admin && !supervisor)) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const path = temporaryDirectoryPath + '?status=all';
    const read = (id?: string) => api<TemporaryEmployee[]>(path, {
      signal, headers: id ? { 'x-company-id': id } : undefined,
    });
    const load = async () => {
      if (!allCompanies) return { people: await read(companyId) };
      const rosters = await readCompanyData(activeCompanies, (company) => read(company.id), signal);
      return {
        people: rosters.flatMap(({ data }) => data ?? []),
        error: rosters.some(({ data }) => !data) ? 'Could not load temporary employees for every company.' : undefined,
      };
    };
    void load().then(
      (result) => { if (!signal.aborted) setTemporaryRoster({ scopeKey, ...result }); },
      () => { if (!signal.aborted) setTemporaryRoster({ scopeKey, people: [], error: 'Could not load temporary employees for the filters.' }); },
    );
    return () => controller.abort();
  }, [activeCompanies, admin, allCompanies, canLoadCompanyData, companyId, rosterAttempt, scopeKey, supervisor]);

  useEffect(() => {
    if (!canLoadCompanyData || !allCompanies) return;
    const controller = new AbortController();
    const signal = controller.signal;
    void readCompanyData(activeCompanies,
      (company) => api<Organization>(organizationPath(company.id) + '?scope=tasks', { signal }), signal)
      .then((result) => { if (!signal.aborted) setOrganizations({ scopeKey, companies: result }); });
    return () => controller.abort();
  }, [activeCompanies, allCompanies, canLoadCompanyData, organizationAttempt, scopeKey]);

  useEffect(() => {
    if (!employeeScope || !companyId || !canLoadCompanyData) return;
    const request = new AbortController();
    void api<{ id: string; name: string }[]>('/tasks/report-people', {
      signal: request.signal, headers: { 'x-company-id': companyId },
    }).then((people) => {
      if (request.signal.aborted) return;
      setReportPeopleResult({ scopeKey: employeeScope, people });
      setEmployeeFilter((current) => current?.scope === employeeScope && current.reportPersonId &&
        !people.some(({ id }) => id === current.reportPersonId) ? { ...current, reportPersonId: '' } : current);
    }, () => {
      if (!request.signal.aborted) setReportPeopleResult((previous) => ({
        scopeKey: employeeScope, people: previous?.scopeKey === employeeScope ? previous.people : undefined,
        error: 'Could not load report names.',
      }));
    });
    return () => request.abort();
  }, [canLoadCompanyData, companyId, employeeScope, refreshAttempt]);

  const load = useCallback(async () => {
    if (freezeView || !canLoadCompanyData || !role || waitingForLinkedView) return;
    const request = requests.begin();
    setBusy(true);
    setError('');
    const query = new URLSearchParams();
    if (requestPage !== undefined && requestSize !== undefined) {
      query.set('page', String(requestPage));
      query.set('perPage', String(requestSize));
    }
    if (searchKey) query.set('search', searchKey);
    for (const [key, value] of Object.entries(filters)) {
      if (key !== 'shopId' && value && (key !== 'datePeriod' || value.length >= 4)) query.set(key, value);
    }
    if (shopId) query.set('shopId', shopId);
    if (supervisor && scope !== 'all') query.set('work', scope);
    if (employee) {
      query.set('employeeTab', currentView);
      if (workType !== 'all') query.set('workType', workType);
      if (reportPersonId) query.set('reportPersonId', reportPersonId);
    } else if (currentView === 'active') query.set('openOnly', 'true');
    else query.set('status', 'COMPLETED');
    try {
      const path = '/tasks' + (query.size ? '?' + query : '');
      let data: PaginatedResponse<Task> | Task[];
      if (allCompanies) {
        const results = await readCompanyData(activeCompanies,
          (company) => api<Task[]>(path, { signal: request.signal, headers: { 'x-company-id': company.id } }), request.signal);
        if (!request.isCurrent()) return;
        const failed = results.find((result) => !result.data);
        if (failed) throw new Error('Could not load tasks for ' + failed.company.name + '.');
        data = orderCompanyTasks(results.flatMap((result) => result.data ?? []));
      } else {
        data = await api<PaginatedResponse<Task>>(path, {
          signal: request.signal,
          headers: companyId ? { 'x-company-id': companyId } : undefined,
        });
      }
      if (request.isCurrent()) {
        setTaskResult({ scopeKey, data });
        setError('');
      }
    } catch (failure) {
      if (request.isCurrent()) {
        setTaskResult(undefined);
        setError(failure instanceof Error ? failure.message : 'Could not load tasks.');
      }
    } finally {
      if (request.isCurrent()) setBusy(false);
    }
  }, [activeCompanies, allCompanies, canLoadCompanyData, companyId, currentView, employee, filters, freezeView, reportPersonId, requestPage, requestSize, requests, role, scope, scopeKey, searchKey, shopId, supervisor, waitingForLinkedView, workType]);

  useEffect(() => {
    const delay = window.setTimeout(() => void load(), searchKey ? 250 : 0);
    return () => { window.clearTimeout(delay); requests.cancel(); };
  }, [load, refreshAttempt, requests, searchKey, dailyLocalDate, dailySubmissionStatus, employeeReviewRevision, lateForwardedRevision, reportingDayRevision]);

  useEffect(() => {
    if (!canLoadCompanyData || !targetId || !role) return;
    const request = detailRequests.begin();
    const loadLinkedTask = async () => {
      const path = '/tasks/' + encodeURIComponent(targetId);
      const candidates = allCompanies
        ? [...new Set([workspaceCompanyId, ...activeCompanies.map(({ id }) => id)].filter(Boolean))]
        : [companyId];
      for (const id of candidates) {
        try {
          const headers = id ? { 'x-company-id': id } : undefined;
          const detail = await api<Task>(path, {
            signal: request.signal,
            headers,
          });
          if (!employee || !detail.ownAssignmentStatus || !detail.reportingAssignments?.length || detail.hierarchyCompleted) return detail;
          // A detail response carries both kinds of work. The tab list is authoritative
          // about which own assignment belongs here, including after an Admin handoff.
          const view = urlView ?? (detail.reportingAssignments.some((entry) => reportingInView(entry, 'active'))
            ? 'active' : taskListView(detail, true));
          const params = new URLSearchParams({ search: detail.referenceId, employeeTab: view });
          const matches = await api<Task[]>('/tasks?' + params, { signal: request.signal, headers });
          return matches.find((task) => task.id === detail.id);
        } catch (failure) {
          if (!allCompanies || request.signal.aborted || !(failure instanceof ApiError) || failure.status !== 404) throw failure;
        }
      }
      return undefined;
    };
    const unavailable = () => {
      if (request.isCurrent()) setFocused({ id: targetId, scopeKey, error: 'This linked task is unavailable in the current workspace.' });
    };
    void loadLinkedTask().then(
      (task) => {
        if (!task) unavailable();
        else if (request.isCurrent()) setFocused({ id: targetId, scopeKey, task });
      },
      unavailable,
    );
    return request.cancel;
  }, [activeCompanies, allCompanies, canLoadCompanyData, companyId, detailAttempt, detailRequests, role, scopeKey, targetId, workspaceCompanyId, dailyLocalDate, dailySubmissionStatus, employeeReviewRevision, lateForwardedRevision, reportingDayRevision, employee, urlView]);

  useEffect(() => {
    if (!linkedId) return;
    targetRef.current?.focus({ preventScroll: true });
    targetRef.current?.scrollIntoView({ block: 'nearest' });
  }, [linkedId]);

  function updateFilter(key: keyof typeof initialFilters, value: string) {
    if (linkedRequestId) clearLinkedRequest();
    setFilters((current) => ({ ...current, [key]: value }));
    setFilterNotice('');
    setPage(1);
  }

  function changeAssigneeFilter(value: string) {
    if (linkedRequestId) clearLinkedRequest();
    const temporary = value.startsWith(temporaryAssigneePrefix);
    setFilters((current) => ({
      ...current,
      assignee: temporary ? '' : value,
      temporaryEmployeeId: temporary ? value.slice(temporaryAssigneePrefix.length) : '',
    }));
    setFilterNotice('');
    setPage(1);
  }

  function resetPendingResults() {
    requests.cancel();
    setTaskResult(undefined);
    setBusy(true);
    setError('');
  }

  function changeCompanyFilter(id: string) {
    if (id === (companyId ?? 'all')) return;
    resetPendingResults();
    detailRequests.cancel();
    setFocused(undefined);
    setFilters((current) => ({ ...current, assignee: '', temporaryEmployeeId: '', supervisor: '', departmentId: '', shopId: '' }));
    setFilterNotice('');
    setPage(1);
    const params = new URLSearchParams(searchParams.toString());
    if (id === 'all') params.delete('company');
    else params.set('company', id);
    params.delete('taskId');
    params.delete('requestId');
    window.history.replaceState(null, '', '/tasks' + (params.size ? '?' + params : ''));
  }

  function changeView(next: TaskView) {
    if (next === selectedView && !waitingForLinkedView) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set('view', next);
    params.delete('requestId');
    if (next === 'freeze') params.delete('taskId');
    resetPendingResults();
    setPage(1);
    setActiveQuickUpdateId(undefined);
    setRescheduleTarget(undefined);
    setUpdateNotice('');
    window.history.pushState(null, '', '?' + params);
  }

  function clearLinkedRequest() {
    const params = new URLSearchParams(searchParams.toString());
    params.delete('requestId');
    if (companyMismatch) params.delete('company');
    window.history.replaceState(null, '', '/tasks?' + params);
  }

  function changeShop(id: string) {
    if (linkedRequestId) clearLinkedRequest();
    const departmentShop = placements.find(({ id }) => id === filters.departmentId)?.shopId;
    const shopOrganization = id && companyOrganizations?.find(({ data }) => data?.subcategories.some((shop) => shop.id === id))?.data;
    const clearDepartment = Boolean(id && (
      (departmentShop && departmentShop !== id) ||
      (shopOrganization && filters.departmentId && !organizationDepartments(shopOrganization).some(({ id }) => id === filters.departmentId))
    ));
    resetPendingResults();
    setFilters((current) => ({
      ...current, shopId: id, departmentId: clearDepartment ? '' : current.departmentId,
    }));
    setFilterNotice(clearDepartment ? 'Department filter cleared because it belongs to a different shop.' : '');
    setPage(1);
  }

  function clearFilters() {
    if (linkedRequestId) clearLinkedRequest();
    if (shopId || workType !== 'all') resetPendingResults();
    setEmployeeFilter(undefined);
    setSearch('');
    setFilters(initialFilters);
    setFilterNotice('');
    setPage(1);
  }

  function changeEmployeeFilter(next: EmployeeWorkType, personId = '') {
    if (linkedRequestId) clearLinkedRequest();
    resetPendingResults();
    setActiveQuickUpdateId(undefined);
    setEmployeeFilter({ scope: employeeScope, workType: next, reportPersonId: personId });
    setPage(1);
  }

  const people = roster?.people ?? [];
  const temporaryPeople = temporaryRoster?.people ?? [];
  const selectedAssignee = filters.temporaryEmployeeId ? temporaryAssigneePrefix + filters.temporaryEmployeeId : filters.assignee;
  const pageOffset = tasks ? (tasks.page - 1) * tasks.perPage : 0;
  const rows = (tasks?.items ?? [])
    .map((task) => linked?.id === task.id && !(employee && linked.reportingAssignments?.length) ? linked : task)
    .filter((task) => (!companyId || task.companyId === companyId) &&
      (employee ? employeeTaskInView(task, currentView, workType, reportPersonId) : taskListView(task, false) === currentView))
    .map((task, index) => ({ task, number: pageOffset + index + 1 }));
  const linkedOnPage = rows.some(({ task }) => task.id === linkedId);
  const employeeActive = employee && selectedView === 'active' && canLoadCompanyData;
  const visibleEmployeeTasks = employeeActive ? [...rows.map(({ task }) => task), ...(visibleLink && !linkedOnPage ? [visibleLink] : [])] : [];
  const replyScope = employeeActive && companyId && viewer && visibleEmployeeTasks.some((task) => task.ownAssignmentId || task.reportingAssignments?.length)
    ? JSON.stringify([companyId, viewer.id]) : undefined;
  const [returned, setReturned] = useState<{ scope: string; assignments: Map<string, FreezeRequest>; error?: boolean }>();
  const replyReads = useLatestRequest();
  useEffect(() => {
    if (!replyScope || !companyId) return;
    const request = replyReads.begin();
    void collectRequests((id, query) => api<PaginatedResponse<FreezeRequest>>('/tasks/reschedule-requests?' + query, {
      headers: { 'x-company-id': id }, signal: request.signal,
    }), companyId, 'history', 'RETURNED_TO_EMPLOYEE').then((history) => {
      if (request.isCurrent()) setReturned({ scope: replyScope, assignments: latestAssignmentReplies(history) });
    }, () => {
      if (request.isCurrent()) setReturned((prior) => ({ scope: replyScope, error: true,
        assignments: prior?.scope === replyScope ? prior.assignments : new Map() }));
    });
    return request.cancel;
  }, [companyId, replyScope, replyReads, replyRevision]);
  const replies = returned && returned.scope === replyScope ? returned : undefined;
  const visibleReplies = visibleEmployeeTasks.flatMap((task) =>
    [task.ownAssignmentId, ...(task.reportingAssignments ?? []).map((a) => a.assignmentId)].flatMap((id) => {
      const reply = id ? replies?.assignments.get(id) : undefined;
      return reply?.taskId === task.id ? [reply] : [];
    }));
  const senderName = useRescheduleNames(visibleReplies, viewer?.id, false, visibleEmployeeTasks);
  function returnNote(task: Task, assignmentId?: string | null): ReturnNote | undefined {
    const reply = assignmentId ? replies?.assignments.get(assignmentId) : undefined;
    if (reply?.taskId !== task.id || !reply.supervisorRepliedAt || !reply.supervisorMessage) return;
    return { message: reply.supervisorMessage, repliedAt: reply.supervisorRepliedAt, name: senderName(reply, 'supervisor') };
  }
  const visibleAdminTasks = admin ? [...rows.map(({ task }) => task), ...(visibleLink && !linkedOnPage ? [visibleLink] : [])] : [];
  const adminReviews = useAdminTaskReviews(adminCompanyIds, viewer?.id, visibleAdminTasks,
    JSON.stringify([scopeKey, currentView, page, perPage, searchKey, filters, shopId]),
    refreshTaskDetails, () => taskSearch.current?.focus({ preventScroll: true }));
  const total = tasks?.total ?? 0;
  const filtered = Boolean(searchKey) || (!freezeView && workType !== 'all') || Object.values(filters).some(Boolean);
  const clearFilterButton = filtered && (
    <button type="button" className="overview-text-action" onClick={clearFilters}>Clear filters</button>
  );

  if (forwardingTask && (forwardingTask.companyId !== companyId || !supervisor)) {
    setForwardingTask(undefined);
  }

  function canQuickUpdate(task: Task, temporaryAssignmentId?: string) {
    if (companyId && task.companyId !== companyId) return false;
    if (employee && temporaryAssignmentId) {
      const report = task.reportingAssignments?.find((item) => item.assignmentId === temporaryAssignmentId);
      return Boolean(report && !employeeDaily.submitting && !employeeDaily.loadError &&
        canUpdateReport(report, currentView, dailySubmissionStatus, editableReporting));
    }
    if (temporaryAssignmentId) return supervisor && Boolean(task.temporaryEmployees?.some(
      ({ assignmentId, canRecordProgress }) => assignmentId === temporaryAssignmentId && canRecordProgress === true,
    ));
    if (currentView !== 'active' || (employee && (task.ownAssignmentFrozen || task.ownAssignmentInTab === false || task.ownAssignmentStatus === null))) return false;
    const ownStatus = task.ownAssignmentStatus ?? task.status;
    const completedToday = employee && ownStatus === 'COMPLETED' && task.awaitingDailySubmission === true &&
      viewer?.roles.length === 1 && task.assignedEmployeeIds.includes(viewer.id);
    return (!employee || dailySubmissionStatus === 'NOT_SUBMITTED' || editableSubmittedTaskIds.has(task.id)) &&
      (taskWorkflow({ ...task, status: employee ? ownStatus : task.status }, viewer).canProgress || completedToday);
  }

  async function saveQuickUpdate(task: Task, submission: QuickUpdateSubmission, temporaryAssignmentId?: string) {
    if (!canQuickUpdate(task, temporaryAssignmentId)) throw new Error('This task no longer accepts progress updates.');
    let updated: Task;
    try {
      updated = temporaryAssignmentId
        ? await saveTemporaryTaskProgress(task, temporaryAssignmentId, submission)
        : await saveTaskProgress(task, submission);
    } catch (failure) {
      if (employee && failure instanceof ApiError) {
        if (temporaryAssignmentId && [403, 404, 409].includes(failure.status)) {
          refreshTaskDetails();
          void refreshHierarchy();
          void refreshDaily();
          if (failure.status !== 409) {
            setUpdateNotice('This report is no longer yours.');
            setActiveQuickUpdateId(undefined);
          }
        } else if (failure.status === 409) void refreshDaily();
      }
      throw failure;
    }
    if (employee) void employeeDaily.refresh();
    if (supervisor) void refreshHierarchy();
    if (!employee || !updated.reportingAssignments?.length) updateTask(updated);
    refreshTaskDetails();
    setActiveQuickUpdateId((current) => current === (temporaryAssignmentId ?? task.id) ? undefined : current);
    if (employee) {
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body) return;
        const taskLink = document.getElementById('employee-task-' + task.id)?.querySelector<HTMLAnchorElement>('h2 a');
        const selectedTab = document.querySelector<HTMLButtonElement>('button[aria-controls="task-view-panel"][aria-selected="true"]');
        (taskLink ?? selectedTab)?.focus({ preventScroll: true });
      });
    } else {
      setUpdateNotice(submission.action === 'COMPLETED'
        ? 'Marked done: ' + task.title : 'Working update saved for ' + task.title + '.');
      requestAnimationFrame(() => quickUpdateNotice.current?.focus({ preventScroll: true }));
    }
  }

  function refreshTaskDetails() {
    setRefreshAttempt((current) => current + 1);
    setDetailAttempt((current) => current + 1);
  }

  function updateTask(updated: Task) {
    setTaskResult((current) => {
      if (current?.scopeKey !== scopeKey || Array.isArray(current.data)) return current;
      return { scopeKey, data: { ...current.data,
        items: current.data.items.map((task) => task.id === updated.id ? updated : task) } };
    });
    if (updated.id === targetId) {
      detailRequests.cancel();
      setFocused({ id: updated.id, scopeKey, task: updated });
    }
  }

  function updateForwardedTask(updated: Task) {
    if (updated.companyId !== companyId) return;
    updateTask(updated);
    setForwardingTask((current) => current?.id === updated.id ? updated : current);
    refreshTaskDetails();
    void refreshHierarchy();
  }

  function closeForwarding() {
    const origin = forwardTrigger.current;
    setForwardingTask(undefined);
    setEditingForwardId(undefined);
    requestAnimationFrame(() => {
      const focusTarget = origin?.button.isConnected ? origin.button
        : origin?.taskLink?.isConnected ? origin.taskLink : taskSearch.current;
      focusTarget?.focus({ preventScroll: true });
    });
  }

  function closeDeletion() {
    const trigger = deleteTrigger.current;
    setDeletingTask(undefined);
    requestAnimationFrame(() => (trigger?.isConnected ? trigger : taskSearch.current)?.focus({ preventScroll: true }));
  }

  function closeReschedule() {
    const trigger = rescheduleTrigger.current;
    setRescheduleTarget(undefined);
    requestAnimationFrame(() => (trigger?.isConnected ? trigger : document.getElementById('tasks-tab-active'))?.focus({ preventScroll: true }));
  }

  function removeDeletedTask(deleted: Task) {
    requests.cancel();
    setTaskResult((current) => {
      if (current?.scopeKey !== scopeKey) return current;
      const keep = (task: Task) => task.id !== deleted.id || task.companyId !== deleted.companyId;
      if (Array.isArray(current.data)) return { scopeKey, data: current.data.filter(keep) };
      const items = current.data.items.filter(keep);
      return { scopeKey, data: { ...current.data, items, total: current.data.total - (current.data.items.length - items.length) } };
    });
    if (targetId === deleted.id) {
      detailRequests.cancel();
      setFocused(undefined);
      const params = new URLSearchParams(searchParams.toString());
      params.delete('taskId');
      params.set('view', currentView);
      window.history.replaceState(null, '', '/tasks?' + params);
    }
    if (page > 1 && rows.length === 1 && rows[0].task.id === deleted.id) setPage(page - 1);
    setDeletingTask(undefined);
    setUpdateNotice(`Deleted ${deleted.title}.`);
    refreshTaskDetails();
    if (admin) void adminReviews.refresh();
    if (supervisor) void refreshHierarchy();
    requestAnimationFrame(() => quickUpdateNotice.current?.focus({ preventScroll: true }));
  }

  function row(task: Task, serialNumber?: number, isLinked = false) {
    const reports = employee && workType !== 'tasks' ? (task.reportingAssignments ?? []).filter((entry) =>
      reportingInView(entry, currentView, reportPersonId)) : [];
    const path = reports.length ? '/tasks?' + new URLSearchParams({ taskId: task.id, view: currentView }) : '/tasks/' + encodeURIComponent(task.id) + '/edit' +
      (admin ? '?company=' + encodeURIComponent(task.companyId) + (companyId ? '&list=company' : '') : '');
    const workflow = taskWorkflow(task, viewer);
    const ownTask = employee && workType !== 'reports' && task.companyId === companyId && !task.ownAssignmentFrozen && task.ownAssignmentInTab !== false && task.ownAssignmentStatus !== null;
    const reportOnly = reports.length > 0 && !ownTask;
    const status = employee
      ? { IN_PROGRESS: 'In Progress', COMPLETED: 'Done' }[task.status]
      : taskStatusLabels[task.status];
    const adminForwarded = admin && (task.isForwarded === true || Boolean(task.forwardedAssignments?.length || task.forwardedTemporaryAssignments?.length));
    const employeeUpdates = supervisorReviews.rowsByTask.get(task.id)?.evidence;
    // Older list responses include the current roster but omit the recorded handoff recipients.
    const recipients = supervisor && workflow.showForwarded
      ? task.forwardedAssignments ?? task.assignedEmployees
        .filter(({ id, roles }) => id !== viewer?.id && (!roles?.length || roles.includes('EMPLOYEE')))
        .map(({ id, name }) => ({ employeeId: id, name }))
      : undefined;
    const recipientNames = recipients
      ?.filter(({ employeeId }) => !employeeUpdates?.some((update) => update.employeeId === employeeId))
      .map(({ name }) => name).join(', ');
    const showForwardedStatus = workflow.showForwarded && task.status === 'IN_PROGRESS';
    const hideStatusBadge = !showForwardedStatus && currentView === 'active' &&
      (task.status === 'IN_PROGRESS' || (employee && task.status === 'COMPLETED'));
    const action = workflow.canEdit ? 'Edit task' : 'Open task';
    const detailAction = !employee ? (
      <Link href={path} className={updateLayout ? 'workspace-icon-button min-h-11 min-w-11 shrink-0' : 'overview-outline-action workspace-compact-action'}
        aria-label={updateLayout ? action : undefined} title={action}>
        {workflow.canEdit ? <PencilSquareIcon aria-hidden="true" className="size-4" /> : <WorkspaceIcon name="arrow-up-right" className="size-4" />}
        {updateLayout ? null : <span className="sr-only lg:not-sr-only">{action}</span>}
      </Link>
    ) : null;
    const deleteAction = updateLayout && task.canDelete === true && viewer ? (
      <button type="button" className={`${styles.taskDeleteAction} workspace-icon-button min-h-11 min-w-11 shrink-0 text-[var(--danger)]`}
        aria-label={`Delete ${task.title}`} title="Delete task" aria-haspopup="dialog" onClick={(event) => {
          deleteTrigger.current = event.currentTarget;
          setDeletingTask({ task, scopeKey, viewerId: viewer.id });
        }}>
        <TrashIcon aria-hidden="true" className="size-4" />
      </button>
    ) : null;
    const taskOrganization = allCompanies ? companyOrganizations?.find(({ company }) => company.id === task.companyId)?.data ?? undefined : structure;
    const serial = serialNumber !== undefined ? (
      <span className={styles.taskNumber}>
        <span className="sr-only">Serial number </span>{updateLayout ? null : <span aria-hidden="true">#</span>}{serialNumber}
      </span>
    ) : null;
    const forwardButton = (label: string, assignmentId?: string) => (
      <button key={assignmentId} type="button" aria-label={label} title={assignmentId ? label : 'Forward task'} aria-haspopup="dialog"
        className="workspace-icon-button min-h-11 min-w-11 shrink-0" onClick={(event) => {
          const button = event.currentTarget;
          forwardTrigger.current = { button, taskLink: button.closest('li')?.querySelector('h2 a') ?? null };
          setEditingForwardId(assignmentId);
          setForwardingTask(task);
        }}>
        <ArrowUturnRightIcon aria-hidden="true" className="size-5" />
      </button>
    );
    const editableCollectorAssignments = supervisor ? task.temporaryEmployees?.filter(({ assignmentId, reporting }) =>
      reporting?.submitted === false && task.forwardedTemporaryAssignments?.some((item) => item.assignmentId === assignmentId)) : undefined;
    const hasForwardAction = workflow.canForward || Boolean(editableCollectorAssignments?.length);
    const renderTaskSerial = (calendar?: ReactNode, showHeading = true, report?: ReportingAssignment) => (
      <div className={styles.taskSerial}>
        {showHeading ? serial : null}
        {mobile ? calendar : null}
        {teamMember && viewer && (report || task.assignedEmployeeIds.includes(viewer.id)) ? (
          <button type="button" aria-label={report ? `Assistance for report from ${report.temporaryEmployeeName}` : `Assistance for ${task.title}`}
            title="Assistance" aria-haspopup="dialog" className={`${styles.taskAssistanceAction} workspace-icon-button shrink-0`}
            onClick={() => setAssistanceTarget({ taskId: task.id, reportingAssignmentId: report?.assignmentId })}>
            <WorkspaceIcon name="messages-square" className="size-4" />
          </button>
        ) : null}
        {mobileUpdateLayout ? <>{detailAction}{deleteAction}</> : null}
      </div>
    );
    const statusBadge = showForwardedStatus ? (
      <span className={styles.taskForwardedStatus}><TaskForwardedBadge visible /></span>
    ) : hideStatusBadge ? null : (
      <span className={styles.status} data-status={task.status}>
        <span className="sr-only">Status </span>{status}
      </span>
    );
    const dueDate = (deadline: string | null) => (
      <p className={styles.taskDue}>
        <WorkspaceIcon name="calendar-days" className="size-4 shrink-0" />
        {deadline ? (
          <>
            <span className="sr-only">Due </span>
            <time dateTime={deadline}>{formatDateInIndia(deadline)}</time>
          </>
        ) : 'No deadline'}
      </p>
    );
    const due = dueDate(task.dueDate);
    function requestAction(assignmentId: string | null | undefined, eligible?: boolean, assigneeName?: string) {
      if (currentView !== 'active' || !eligible || !assignmentId || !viewer || !teamMember || task.companyId !== companyId) return null;
      return <button key={assignmentId} type="button" className={`workspace-icon-button ${styles.rescheduleCalendar}`}
        title={supervisor && assigneeName ? `Request Reschedule for ${assigneeName}` : 'Request Reschedule'} aria-haspopup="dialog"
        aria-label={'Request Reschedule for ' + (assigneeName || task.title)}
        onClick={(event) => {
          rescheduleTrigger.current = event.currentTarget;
          setRescheduleTarget({ taskId: task.id, companyId: task.companyId, assignmentId, title: task.title, assigneeName, viewerId: viewer.id });
        }}><WorkspaceIcon name="calendar-days" className="size-4" /></button>;
    }
    const important = task.isImportant === true;
    const taskHeading = (
      <h2 className="text-base font-semibold [overflow-wrap:anywhere]">
        <Link href={path} className="hover:text-[var(--workspace-primary)]">{task.title}</Link>
      </h2>
    );
    const metadata = (reportName?: string, showTaskBadges = true, deadline = task.dueDate) => (
      <div className={reportName === undefined ? styles.taskMeta : styles.reportMeta}>
        {showTaskBadges && important ? <span className={styles.taskImportant}>Important</span> : null}
        {showTaskBadges && (hideStatusBadge ? <span className="sr-only">Status {status}</span> : statusBadge)}
        {dueDate(deadline)}
        {reportName !== undefined && (
          <span className={styles.reportIdentity}>
            <span className={styles.reportBadge}>Report</span>
            <span className="min-w-0 text-sm [overflow-wrap:anywhere]">{reportName}</span>
          </span>
        )}
      </div>
    );
    function renderTaskRow(quickUpdateActions?: ReactNode) {
      const calendar = ownTask ? requestAction(task.ownAssignmentId, task.canRequestReschedule) : null;
      const supervisorCalendars = supervisor ? task.temporaryEmployees?.map(({ assignmentId, name, canRequestReschedule, frozen }) =>
        requestAction(assignmentId, canRequestReschedule && !frozen, name)).filter((button) => button !== null) : undefined;
      const showTitleActions = hasForwardAction || (!mobile && Boolean(supervisorCalendars?.length));
      return (
        <div className={styles.taskRow} data-employee={employee} data-supervisor={supervisor} data-update-layout={updateLayout} data-quick-update={Boolean(quickUpdateActions)}>
          {!employee && !updateLayout ? (
            <div className={styles.taskSideActions}>
              {renderTaskSerial()}
              {detailAction ? <div className={styles.taskDetailAction}>{detailAction}</div> : null}
            </div>
          ) : renderTaskSerial(supervisor ? supervisorCalendars : calendar)}
          <div className={showTitleActions ? `${styles.taskTitle} ${styles.taskTitleWithForward}` : styles.taskTitle}>
            {taskHeading}
            {showTitleActions ? (
              <div className={styles.taskForwardActions}>
                {workflow.canForward ? forwardButton(`Forward ${task.title}`) : null}
                {editableCollectorAssignments?.map(({ assignmentId, name }) => forwardButton(`Change report collector for ${name}`, assignmentId))}
                {mobile ? null : supervisorCalendars}
              </div>
            ) : null}
            {updateLayout ? (
              <div className={styles.supervisorTaskMeta}>
                {supervisor && currentView === 'done' && task.status === 'COMPLETED' ? statusBadge : null}
                {important ? <span className={styles.taskImportant}>Important</span> : null}
                <TaskForwardedBadge visible={workflow.showForwarded || adminForwarded} />
                {due}
              </div>
            ) : metadata()}
            {ownTask ? <EmployeeEvidence dailyUpdate={latestEmployeeUpdates.get(task.id)} review={employeeReviews.get(task.id)}
              returnNote={returnNote(task, task.ownAssignmentId)}
              title={task.title} mobile={mobile} dayLocked={dailySubmissionStatus === 'SUBMITTED' && !editableSubmittedTaskIds.has(task.id)}
              readPhoto={hierarchy.readPhoto} /> : null}
            {supervisor ? task.temporaryEmployees?.map(({ name, latestProgress }) => latestProgress ? (
              <TaskLatestUpdate key={latestProgress.updateId} update={latestProgress} taskTitle={task.title} mobile={mobile}
                assigneeName={name} photo={latestProgress.hasPhoto ? {
                  itemId: latestProgress.updateId,
                  readPhoto: (updateId, signal) => apiBlob(`/tasks/${encodeURIComponent(task.id)}/updates/${encodeURIComponent(updateId)}/photo`,
                    { headers: { 'x-company-id': task.companyId }, signal }),
                } : undefined} />
            ) : null) : null}
            {mobile ? null : calendar}
          </div>
          {updateLayout ? (
            <>
              <div className={styles.taskSupervisorUpdate} role="group" aria-label="Update">
                {admin ? (
                  <AdminTaskReviewEvidence task={task} reviews={adminReviews}
                    fallback={<AdminTaskRecipients task={task} forwarded={adminForwarded} />} />
                ) : (
                  <>
                    {recipientNames ? (
                      <p className="text-sm"><strong>{recipientNames}</strong></p>
                    ) : null}
                    <SupervisorTaskReviewEvidence taskId={task.id} reviews={supervisorReviews} />
                    {!workflow.showForwarded && task.latestSupervisorProgress ? (
                      <SupervisorProgress taskId={task.id} companyId={task.companyId} progress={task.latestSupervisorProgress} />
                    ) : null}
                    {quickUpdateActions ? (
                      <div className={styles.supervisorQuickUpdate}>{quickUpdateActions}</div>
                    ) : null}
                    {task.temporaryEmployees?.map(({ assignmentId, name }) => (
                      <div className={styles.supervisorQuickUpdate} key={assignmentId}>
                        <p data-update-assignee className="min-w-0 justify-self-center text-center text-sm font-medium [overflow-wrap:anywhere]">{name} <TemporaryEmployeeBadge /></p>
                        {canQuickUpdate(task, assignmentId) ? (
                          <TaskQuickUpdate taskTitle={name} requireDoneNote
                            active={activeQuickUpdateId === assignmentId}
                            onActivate={() => setActiveQuickUpdateId(assignmentId)} onCancel={() => setActiveQuickUpdateId(undefined)}
                            onSave={(submission) => saveQuickUpdate(task, submission, assignmentId)}>
                            {(actions) => actions}
                          </TaskQuickUpdate>
                        ) : null}
                      </div>
                    ))}
                  </>
                )}
              </div>
              {mobileUpdateLayout ? null : (
                <div className={styles.supervisorTaskActions} role="group" aria-label="Actions">
                  {detailAction}
                  {deleteAction}
                </div>
              )}
            </>
          ) : employee || quickUpdateActions ? (
            <div className={`${styles.rowAction} flex flex-wrap items-center gap-1`}>
              {quickUpdateActions}
            </div>
          ) : null}
        </div>
      );
    }
    const assistanceReport = reports.find((report) => report.assignmentId === assistanceTarget?.reportingAssignmentId);
    const renderContents = (quickUpdateActions?: ReactNode) => (
      <>
        {reportOnly ? null : renderTaskRow(quickUpdateActions)}
        {reports.map((report, index) => {
          const showTaskHeading = reportOnly && index === 0;
          const calendar = requestAction(report.assignmentId, report.canRequestReschedule, report.temporaryEmployeeName);
          return (
            <div className={styles.taskRow} data-employee="true" data-quick-update={canQuickUpdate(task, report.assignmentId)}
              key={`${report.assignmentId}:${report.revision}`} role="group" aria-label={`Report for ${report.temporaryEmployeeName}`}>
              {renderTaskSerial(calendar, showTaskHeading, report)}
              <div className={styles.taskTitle}>
                {showTaskHeading ? taskHeading : null}
                {metadata(report.temporaryEmployeeName, showTaskHeading, report.dueDate === undefined ? task.dueDate : report.dueDate)}
                <EmployeeEvidence reporting dailyUpdate={latestReportingUpdates.get(report.assignmentId)} review={reportingReviews.get(report.assignmentId)}
                  returnNote={returnNote(task, report.assignmentId)}
                  title={report.temporaryEmployeeName} mobile={mobile} readPhoto={hierarchy.readPhoto}
                  dayLocked={dailySubmissionStatus === 'SUBMITTED' && !editableReporting?.includes(report.assignmentId)} />
                {mobile ? null : calendar}
              </div>
              <div className={`${styles.rowAction} flex flex-wrap items-center gap-1`}>
                  {canQuickUpdate(task, report.assignmentId) ? <TaskQuickUpdate taskTitle={report.temporaryEmployeeName} requireDoneNote active={activeQuickUpdateId === report.assignmentId}
                    onActivate={() => setActiveQuickUpdateId(report.assignmentId)} onCancel={() => setActiveQuickUpdateId(undefined)}
                    onSave={(submission) => saveQuickUpdate(task, submission, report.assignmentId)}>
                    {(actions) => actions}
                  </TaskQuickUpdate> : null}
              </div>
            </div>
          );
        })}
        {assistanceTarget?.taskId === task.id && (!assistanceTarget.reportingAssignmentId || assistanceReport) ? (
          <TaskAssistance key={assistanceReport?.assignmentId ?? task.id} taskId={task.id} title={task.title}
            report={assistanceReport} companyId={task.companyId} onClose={() => setAssistanceTarget(undefined)} />
        ) : null}
        {employee && isLinked ? (
          <EmployeeTaskDetails task={task} shop={taskShopLabel(taskOrganization, task.shopId)} revision={refreshAttempt}
            showHistories={task.ownAssignmentStatus !== null} />
        ) : null}
      </>
    );

    return (
      <li
        key={task.id}
        id={employee ? 'employee-task-' + task.id : undefined}
        ref={isLinked ? targetRef : undefined}
        tabIndex={isLinked ? -1 : undefined}
        className={styles.taskItem + (isLinked ? ' ring-2 ring-inset ring-[var(--workspace-primary)]' : '')}
      >
        {!reportOnly && canQuickUpdate(task) ? (
          <TaskQuickUpdate
            taskTitle={task.title}
            requireDoneNote
            active={activeQuickUpdateId === task.id}
            onActivate={() => setActiveQuickUpdateId(task.id)}
            onCancel={() => setActiveQuickUpdateId(undefined)}
            onSave={(submission) => saveQuickUpdate(task, submission)}
          >
            {renderContents}
          </TaskQuickUpdate>
        ) : renderContents()}
      </li>
    );
  }

  return (
    <main className="workspace-shell min-h-dvh lg:flex">
      <DashboardSidebar
        activeSection="tasks"
        navItems={getWorkspaceNavItems()}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        onSelect={(section) => { setSidebarOpen(false); routeSection(router, section); }}
      />
      <div className="min-w-0 flex-1">
        <DashboardTopbar title={employee ? 'My Tasks' : 'Tasks'} initials={viewer?.name.trim().charAt(0) || 'A'} navigationOpen={sidebarOpen} onMenuOpen={() => setSidebarOpen(true)} />
        <div className="workspace-content space-y-3">
          {!canLoadCompanyData ? <CompanyDataUnavailable /> : (
            <>
              <section aria-label="Task search and filters" className="workspace-panel overflow-hidden">
                <div className={styles.toolbar}>
                  <div className={styles.viewControls}>
                    <div className={styles.views} role="tablist" aria-label="Task status">
                      {taskViews.map(([key, label], index) => (
                        <button type="button" role="tab" key={key} id={'tasks-tab-' + key}
                          aria-selected={selectedView === key} aria-controls="task-view-panel" tabIndex={selectedView === key ? 0 : -1}
                          onClick={() => changeView(key)}
                          onKeyDown={(event) => {
                            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                            event.preventDefault();
                            const offset = event.key === 'ArrowLeft' ? -1 : 1;
                            const next = event.key === 'Home' ? 'active' : event.key === 'End' ? 'freeze'
                              : taskViews[(index + offset + taskViews.length) % taskViews.length][0];
                            changeView(next);
                            document.getElementById('tasks-tab-' + next)?.focus();
                          }}>
                          {label}
                        </button>
                      ))}
                    </div>
                    <button type="button" className="overview-outline-action workspace-compact-action" title="Refresh tasks" disabled={!freezeView && busy} onClick={() => {
                      if (freezeView) { refreshRescheduleData(); return; }
                      void load();
                      if (replyScope) setReplyRevision((value) => value + 1);
                      if (employee) void employeeDaily.refresh();
                      if (hierarchyCompanyId) void refreshHierarchy();
                      if (admin) void adminReviews.refresh();
                    }}>
                      <ArrowPathIcon aria-hidden="true" className={'size-4 ' + (!freezeView && busy ? 'motion-safe:animate-spin' : '')} />
                      <span className="sr-only lg:not-sr-only">Refresh</span>
                    </button>
                  </div>
                  {!employee ? (
                    <Link href={'/tasks/new' + (admin && companyId ? '?company=' + encodeURIComponent(companyId) + '&list=company' : '')} className="workspace-primary workspace-compact-action" title="Assign task">
                      <PlusIcon aria-hidden="true" className="size-5" />
                      <span className="sr-only lg:not-sr-only">Assign task</span>
                    </Link>
                  ) : null}
                  {!freezeView && supervisor && companyId ? <SupervisorDailyReport reviews={supervisorReviews} /> : null}
                </div>
                {!freezeView && employee ? <EmployeeDailyUpdateFeedback controls={employeeDaily} /> : null}
                {!freezeView && employee && hierarchy.error ? (
                  <div className="flex flex-wrap items-center gap-x-3 px-3 pt-2 sm:px-4">
                    <p role="alert" className="text-sm text-[var(--danger)]">{hierarchy.error}</p>
                    <button type="button" className="overview-outline-action workspace-compact-action" disabled={hierarchy.loading}
                      onClick={() => void refreshHierarchy()}>Retry task reviews</button>
                  </div>
                ) : null}
                <div className={styles.filterBar + ' p-3 sm:px-4'} data-dense={!employee}>
                  <div className={styles.filterInputs}>
                    <label className={styles.searchField} data-has-query={search !== '' && !searchDismissed}>
                      <span className="sr-only">Search tasks</span>
                      <span className={styles.searchBox}>
                        <MagnifyingGlassIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-[var(--muted)]" />
                        <input ref={taskSearch} type="search" className={field + ' pl-9'} placeholder="Search tasks or reference ID" value={search}
                          onFocus={() => setSearchDismissed(false)}
                          onChange={(event) => {
                            if (linkedRequestId) clearLinkedRequest();
                            setSearch(event.target.value);
                            setSearchDismissed(false);
                            setPage(1);
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape' && search && !searchDismissed && !event.nativeEvent.isComposing) {
                              event.preventDefault();
                              setSearchDismissed(true);
                            }
                          }} />
                      </span>
                    </label>
                    <TaskFilterPanel>
                      {(mobile) => (
                        <>
                          {!employee && (!mobile || filtered) ? (
                            <div className={styles.filterActions}>
                              {!mobile ? (
                                <button type="button" className="overview-outline-action workspace-compact-action aria-expanded:bg-[var(--workspace-accent-soft)]" title="Date filters" aria-expanded={showDateFilters} aria-controls="task-date-filters" onClick={() => setShowDateFilters((open) => !open)}>
                                  <AdjustmentsHorizontalIcon aria-hidden="true" className="size-4" />
                                  <span className={styles.filterActionLabel + ' sr-only lg:not-sr-only'}>Date filters</span>
                                  {filters.datePeriod ? (
                                    <><span aria-hidden="true" className="size-2 rounded-full bg-current" /><span className="sr-only">Filter applied</span></>
                                  ) : null}
                                </button>
                              ) : null}
                              {clearFilterButton}
                            </div>
                          ) : null}
                          <div className={styles.filterFields}>
                            {employee && !freezeView ? <>
                              <label className={styles.filter}>
                                <select className={field} aria-label="Work type" value={workType}
                                  onChange={(event) => changeEmployeeFilter(event.target.value as EmployeeWorkType)}>
                                  <option value="all">All</option>
                                  <option value="tasks">Tasks</option>
                                  <option value="reports">Reports</option>
                                </select>
                              </label>
                              <label className={styles.filter}>
                                <select className={field} aria-label="Report employee" value={reportPersonId}
                                  disabled={workType === 'tasks' || !reportPeople?.people?.length}
                                  onChange={(event) => changeEmployeeFilter('reports', event.target.value)}>
                                  <option value="">{!reportPeople ? 'Loading names…' :
                                    reportPeople.people?.length === 0 ? 'No assigned report employees' : 'All temporary employees'}</option>
                                  {reportPeople?.people?.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                                </select>
                              </label>
                            </> : null}
                            {!employee ? (
                              <select aria-label="Employee" title="Filter by employee" className={field} value={selectedAssignee}
                                disabled={!people.length && !temporaryPeople.length} onChange={(event) => changeAssigneeFilter(event.target.value)}>
                                <option value="">All employees</option>
                                {people.filter(({ roles }) => !roles.includes('SUPERVISOR')).map(({ id, name, companyName }) => (
                                  <option value={id} key={id}>{name}{allCompanies && companyName ? ' · ' + companyName : ''}</option>
                                ))}
                                {temporaryPeople.map(({ id, name, companyName }) => (
                                  <option value={temporaryAssigneePrefix + id} key={temporaryAssigneePrefix + id}>
                                    {name} (Temporary){allCompanies && companyName ? ' · ' + companyName : ''}
                                  </option>
                                ))}
                              </select>
                            ) : null}
                            {admin ? (
                              <>
                                <select aria-label="Company" className={field} value={companyId ?? 'all'} onChange={(event) => changeCompanyFilter(event.target.value)}>
                                  <option value="all">All companies</option>
                                  {activeCompanies.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
                                </select>
                                <select aria-label="Supervisor" className={field} value={filters.supervisor} disabled={!people.length} onChange={(event) => updateFilter('supervisor', event.target.value)}>
                                    <option value="">All supervisors</option>
                                    {people.filter(({ roles }) => roles.includes('SUPERVISOR')).map(({ id, name, companyName }) => (
                                      <option value={id} key={id}>{name}{allCompanies && companyName ? ' · ' + companyName : ''}</option>
                                    ))}
                                  </select>
                              </>
                            ) : null}
                            {supervisor && !freezeView ? (
                              <select aria-label="Task scope" className={field} value={scope} onChange={(event) => {
                                setScope(event.target.value as SupervisorScope);
                                setPage(1);
                              }}>
                                <option value="all">All tasks</option>
                                <option value="mine">Assigned to me</option>
                                <option value="team">Team tasks</option>
                              </select>
                            ) : null}
                            {shops.length ? (
                              <select aria-label="Shop" className={field} value={shopId} onChange={(event) => changeShop(event.target.value)}>
                                <option value="">All shops</option>
                                {shops.map((shop) => <option key={shop.id} value={shop.id}>{shopLabel(shop)}</option>)}
                              </select>
                            ) : null}
                            <TaskDepartmentField filter organization={departmentStructure} shopId={shopId}
                              departmentId={filters.departmentId} field={field}
                              onDepartment={(departmentId) => updateFilter('departmentId', departmentId)} />
                            {employee && clearFilterButton}
                          </div>
                          {employee && !freezeView && reportPeople?.error ? (
                            <p role="status" className={styles.filterExtra + ' text-sm text-[var(--muted)]'}>
                              {reportPeople.error}{' '}
                              <button type="button" className="overview-text-action" onClick={() => setRefreshAttempt((value) => value + 1)}>Retry</button>
                            </p>
                          ) : null}
                          {filterNotice ? <p role="status" className={styles.filterExtra + ' text-sm text-[var(--muted)]'}>{filterNotice}</p> : null}
                          {organization.result?.error ? <p role="status" className={styles.filterExtra + ' text-sm text-[var(--muted)]'}>{organization.result.error}{' '}
                            <button type="button" className="overview-text-action" onClick={organization.refresh}>Retry departments</button>
                          </p> : null}
                          {roster?.error || temporaryRoster?.error ? (
                            <p role="status" className={styles.filterExtra + ' text-sm text-[var(--muted)]'}>
                              {[roster?.error, temporaryRoster?.error].filter(Boolean).join(' ')}{' '}
                              <button type="button" className="overview-text-action" onClick={() => setRosterAttempt((n) => n + 1)}>Retry</button>
                            </p>
                          ) : null}
                          {!employee ? (
                            <div id="task-date-filters" hidden={!mobile && !showDateFilters} className={styles.filterExtra}>
                              <div className="grid gap-2 sm:grid-cols-3">
                                <select aria-label="Date period" className={field} value={period} onChange={(event) => { setPeriod(event.target.value as typeof period); updateFilter('datePeriod', ''); }}>
                                  <option value="day">Day</option><option value="month">Month</option><option value="year">Year</option>
                                </select>
                                <input aria-label="Date" className={field} value={filters.datePeriod} type={period === 'year' ? 'text' : period === 'day' ? 'date' : 'month'} inputMode={period === 'year' ? 'numeric' : undefined} placeholder={period === 'year' ? 'YYYY' : undefined}
                                  maxLength={period === 'year' ? 4 : undefined}
                                  onChange={(event) => updateFilter('datePeriod', event.target.value.replace(period === 'year' ? /\D/g : /\s/g, ''))} />
                              </div>
                            </div>
                          ) : null}
                        </>
                      )}
                    </TaskFilterPanel>
                  </div>
                  {employee && !freezeView ? (
                    <div className={styles.dailyUpdateControls}>
                      <EmployeeDailyUpdate controls={employeeDaily} onSubmitted={() => {
                        refreshTaskDetails();
                        void refreshHierarchy();
                      }} />
                    </div>
                  ) : null}
                </div>
              </section>

              {finalizedLink ? (
                <div className="workspace-panel px-3 py-1">
                  <Link href={'/tasks/' + encodeURIComponent(finalizedLink.id) + '/edit'}
                    className="overview-text-action workspace-compact-action">View task history</Link>
                </div>
              ) : null}

               <div id="task-view-panel" role="tabpanel" aria-labelledby={'tasks-tab-' + selectedView} className="space-y-3">
               {freezeView && viewer ? (
                 companyMismatch ? (
                   <div className="workspace-panel flex flex-wrap items-center gap-2 p-4" role="status">
                     {companiesLoading ? 'Opening the request’s company…' : companyError || 'This request belongs to another company.'}
                     {!companiesLoading && linkCompany && !admin ? <button type="button" className="overview-outline-action"
                       onClick={() => selectCompany(linkCompany.id)}>Open {linkCompany.name}</button> : null}
                     <button type="button" className="overview-text-action" onClick={clearLinkedRequest}>Show all requests</button>
                   </div>
                 ) : <FreezeTasks key={JSON.stringify([scopeKey, viewer.id, linkedRequestId])}
                   role={role} viewerId={viewer.id} companyIds={freezeCompanyIds} companies={activeCompanies} people={people}
                   filters={filters} search={searchKey} requestId={linkedRequestId}
                   revision={refreshAttempt} onChanged={rescheduleChanged} onClearRequest={clearLinkedRequest} />
               ) : <>
               {replies?.error ? <p role="status" className="workspace-panel px-3 py-2 text-sm">Could not load reschedule replies. Refresh tasks to try again.</p> : null}
               {updateNotice ? (
                 <p ref={quickUpdateNotice} role="status" tabIndex={-1}
                   className="workspace-panel px-3 py-2 text-sm font-semibold [overflow-wrap:anywhere]">{updateNotice}</p>
               ) : null}
              {error ? (
                <div className="workspace-panel flex flex-wrap items-center justify-between gap-2 p-4">
                  <p role="alert" className="text-sm text-[var(--danger)]">{error}</p>
                  <button type="button" className="overview-outline-action" onClick={() => void load()}>Try again</button>
                </div>
              ) : null}
               {!linked && linkedResult?.error ? <p role="status" className="workspace-panel p-4 text-sm">{linkedResult.error}</p> : null}
               {busy && !rows.length && !visibleLink ? <div className="workspace-panel"><WorkspaceLoading message="Loading tasks…" /></div> : null}
               {visibleLink && !linkedOnPage ? (
                 <section className={`workspace-panel ${styles.taskList}`} data-update-layout={updateLayout} aria-label="Linked task">
                  <h2 className="px-3 pt-3 text-sm font-semibold sm:px-4">Linked task</h2>
                  {admin && !rows.length ? <AdminTaskReviewActions reviews={adminReviews} /> : null}
                   <ul>{row(visibleLink, undefined, true)}</ul>
                </section>
              ) : null}
               {rows.length ? (
                <div className={`workspace-panel ${styles.taskList}`} data-update-layout={updateLayout}>
                  {admin ? <AdminTaskReviewActions reviews={adminReviews} /> : null}
                  <div className={`${styles.taskRow} ${styles.taskColumnHead}`} data-employee={employee} data-supervisor={supervisor}
                    data-update-layout={updateLayout} aria-hidden="true">
                    <span className={styles.taskNumber}>{updateLayout ? 'S.No.' : '#'}</span>
                    <span className={styles.taskTitle}>Task</span>
                    {updateLayout ? <span className={styles.taskSupervisorUpdate}>Update</span> : null}
                    <span className={updateLayout ? styles.supervisorTaskActions : styles.rowAction}>Actions</span>
                  </div>
                  <ul aria-label="Tasks" aria-busy={busy || (admin && adminReviews.loading)}>
                     {rows.map(({ task, number }) => row(task, number, task.id === linkedId))}
                  </ul>
                </div>
               ) : !busy && !error && !visibleLink ? (
                <div className="workspace-panel p-6 text-center">
                  <WorkspaceIcon name="list-todo" className="mx-auto mb-2 size-6 text-[var(--workspace-primary)]" />
                   <p className="font-semibold">{filtered ? 'No tasks match these filters' : currentView === 'active' ? 'No active tasks' : 'No done tasks'}</p>
                </div>
              ) : null}
              {total > perPage || (!employee && total > 0) ? (
                <div className="workspace-panel p-4">
                  <PaginationBar itemLabel="Tasks" busy={busy} page={tasks?.page ?? page} perPage={perPage} total={total} totalPages={Math.max(1, Math.ceil(total / perPage))} onPageChange={setPage} onPerPageChange={(size) => { setPage(1); setPerPage(size); }} />
                </div>
              ) : null}
               </>}
               </div>
            </>
          )}
        </div>
      </div>
      {!freezeView && canLoadCompanyData && rescheduleTarget && rescheduleTarget.companyId === companyId &&
        rescheduleTarget.viewerId === viewer?.id ? (
        <RequestRescheduleDialog key={rescheduleTarget.assignmentId} target={rescheduleTarget} onClose={closeReschedule}
          onConflict={refreshRescheduleData} onCreated={() => {
            setRescheduleTarget(undefined);
            rescheduleChanged();
            setUpdateNotice('Reschedule request submitted. You can follow it in Freeze Tasks.');
            requestAnimationFrame(() => quickUpdateNotice.current?.focus({ preventScroll: true }));
          }} />
      ) : null}
      {viewer && supervisor && canLoadCompanyData && forwardingTask && forwardingTask.companyId === companyId ? (
        <TaskForwardDialog key={`${forwardingTask.companyId}:${forwardingTask.id}:${editingForwardId ?? ''}`} task={forwardingTask} assignmentId={editingForwardId}
          supervisorName={viewer.name} onForwarded={updateForwardedTask} onClose={closeForwarding} />
      ) : null}
      {canLoadCompanyData && deleteTarget ? (
        <TaskDeleteDialog key={`${deleteTarget.companyId}:${deleteTarget.id}`} task={deleteTarget}
          onClose={closeDeletion} onDeleted={() => removeDeletedTask(deleteTarget)} />
      ) : null}
    </main>
  );
}

export default function TasksPage() {
  return <Suspense fallback={<BrandedLoader message="Loading tasks…" />}><TasksList /></Suspense>;
}
