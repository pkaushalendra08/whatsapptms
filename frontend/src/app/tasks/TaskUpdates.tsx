'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { PhotoIcon } from '@heroicons/react/24/outline';
import { PaginationBar } from '../../components/PaginationBar';
import type { ForwardedAssignment, PaginatedResponse, Task } from '../dashboard/types';
import { api, apiBlob } from '../lib/api';
import { formatDateTimeInIndia } from '../lib/date';
import { TaskAssigneeNames, TemporaryEmployeeBadge } from './TaskAssigneeNames';
import { openTaskReviewPhoto } from './TaskReviewPhoto';
import { taskStatusLabels } from './task-presentation';
import styles from './tasks.module.css';

export type ProgressAction = 'PROGRESS' | 'COMPLETED' | 'INCOMPLETE';

type ProgressUpdate = {
  id: string;
  action: ProgressAction;
  note: string | null;
  incompleteReason?: string | null;
  recordedAt: string;
  employeeName: string;
  hasPhoto: boolean;
  photoWebViewLink?: string | null;
  departmentName: string | null;
  assignmentType?: 'TEMPORARY';
  actorName?: string | null;
  previousStatus?: Task['status'];
  newStatus?: Task['status'];
};

type AssignmentAssignee = { id: string; name: string; assignmentType?: 'TEMPORARY'; temporaryEmployeeId?: string };

type Assignment = {
  id: string;
  action: 'INITIAL' | 'CHANGED' | 'LEGACY_ADDED' | 'LEGACY_REMOVED';
  actorId: string | null;
  actorName: string | null;
  occurredAt: string;
  previousAssignees: AssignmentAssignee[];
  newAssignees: AssignmentAssignee[];
  departmentName: string | null;
};

function internalRoster({ previousAssignees, newAssignees }: Assignment) {
  return {
    previous: previousAssignees.filter(({ assignmentType }) => assignmentType !== 'TEMPORARY'),
    next: newAssignees.filter(({ assignmentType }) => assignmentType !== 'TEMPORARY'),
  };
}

export async function readTaskAssignmentHistory(task: Pick<Task, 'id' | 'companyId'>, signal: AbortSignal) {
  const path = '/tasks/' + encodeURIComponent(task.id) + '/assignment-history';
  const events: Assignment[] = [];
  let page = 1;

  while (!signal.aborted) {
    const query = new URLSearchParams({ page: String(page), perPage: '100' });
    const history = await api<PaginatedResponse<Assignment>>(path + '?' + query, {
      signal, headers: { 'x-company-id': task.companyId },
    });
    events.push(...history.items);
    if (!history.items.length || history.page * history.perPage >= history.total) break;
    page = history.page + 1;
  }
  return events;
}

async function readForwardedRecipient(task: Task, employeeId: string, signal: AbortSignal) {
  const recipients = new Map<string, string>();
  for (const event of await readTaskAssignmentHistory(task, signal)) {
    if (event.action !== 'CHANGED') continue;
    const { previous, next } = internalRoster(event);
    // A handoff replaces the Supervisor's own assignment and retains the other assignees.
    if (previous.length !== next.length || !previous.some(({ id }) => id === employeeId) ||
      next.some(({ id }) => id === employeeId)) continue;
    const added = next.filter(({ id }) => !previous.some((person) => person.id === id));
    if (added.length === 1) recipients.set(added[0].id, added[0].name);
  }

  const [recipient] = recipients;
  if (recipients.size !== 1 || !recipient) return null;
  const [id, recordedName] = recipient;
  return task.assignedEmployees.find((person) => person.id === id)?.name || recordedName;
}

export type TaskHandoff = ForwardedAssignment & { fromName: string | null };

export async function readTaskHandoffs(task: Task, signal: AbortSignal): Promise<TaskHandoff[]> {
  const forwarded = task.forwardedAssignments ?? (await api<Task>('/tasks/' + encodeURIComponent(task.id), {
    signal, headers: { 'x-company-id': task.companyId },
  })).forwardedAssignments ?? [];
  if (!forwarded.length) return [];

  const events = await readTaskAssignmentHistory(task, signal).catch(() => []);
  const recipientIds = new Set(forwarded.map(({ employeeId }) => employeeId));
  const senders = new Map<string, string | null>();
  // History is oldest first. Use the latest recorded addition for each confirmed forward recipient.
  for (const event of events) {
    if (event.action !== 'CHANGED') continue;
    const { previous, next } = internalRoster(event);
    const added = next.filter(({ id }) => !previous.some((person) => person.id === id));
    if (added.length !== 1 || !recipientIds.has(added[0].id)) continue;
    const removed = previous.filter(({ id }) => !next.some((person) => person.id === id));
    if (removed.length <= 1) senders.set(added[0].id, removed[0]?.name || event.actorName);
  }
  return forwarded.map((recipient) => ({ ...recipient, fromName: senders.get(recipient.employeeId) ?? null }));
}

export function TaskForwardedRecipient({ task, employeeId }: { task: Task; employeeId: string }) {
  const [result, setResult] = useState<{ task: Task; name: string | null }>();

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    void readForwardedRecipient(task, employeeId, signal).then(
      (name) => { if (!signal.aborted) setResult({ task, name }); },
      () => { if (!signal.aborted) setResult({ task, name: null }); },
    );
    return () => controller.abort();
  }, [task, employeeId]);

  return <strong>{result?.task === task ? result.name || 'Unavailable' : 'Loading…'}</strong>;
}

export function TaskProvenance({ task }: { task: Task }) {
  return (
    <>
      <div><dt className="font-semibold">Task creator</dt><dd>{task.creatorName ?? 'Unavailable'}</dd></div>
      <div><dt className="font-semibold">Original assigner</dt><dd>{task.originalAssignerName ?? 'Not recorded'}</dd></div>
      <div><dt className="font-semibold">Latest assigner</dt><dd>{task.currentAssignerName ?? 'Not recorded'}</dd></div>
    </>
  );
}

function History<T extends { id: string }>({ endpoint, heading, itemLabel, empty, chat = false, render }: {
  endpoint: string;
  heading: string;
  itemLabel: string;
  empty: string;
  chat?: boolean;
  render: (record: T) => ReactNode;
}) {
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(10);
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<{ key: string; data: PaginatedResponse<T> } | { key: string; error: true }>();
  const requestPath = endpoint + '?' + new URLSearchParams({ page: String(page), perPage: String(perPage) });
  const key = requestPath + '#' + attempt;
  const result = response?.key === key ? response : undefined;
  const data = result && 'data' in result ? result.data : undefined;

  useEffect(() => {
    const controller = new AbortController();
    void api<PaginatedResponse<T>>(requestPath, { signal: controller.signal }).then(
      (data) => { if (!controller.signal.aborted) setResponse({ key, data }); },
      () => { if (!controller.signal.aborted) setResponse({ key, error: true }); },
    );
    return () => controller.abort();
  }, [key, requestPath]);

  return (
    <section aria-label={heading} aria-busy={!result} className="min-w-0 space-y-3">
      <h2 className="font-semibold">{heading}</h2>
      {!result ? <p role="status" className="text-sm text-[var(--muted)]">Loading history…</p> : null}
      {result && 'error' in result ? (
        <p role="status" className="text-sm text-[var(--muted)]">
          Could not load {heading.toLowerCase()}. <button type="button" className="overview-text-action" onClick={() => setAttempt((n) => n + 1)}>Retry</button>
        </p>
      ) : null}
      {data?.total === 0 ? <p className="text-sm text-[var(--muted)]">{empty}</p> : null}
      {data && data.items.length > 0 ? (
        <>
          <ol aria-label={itemLabel} className="grid gap-2">
            {data.items.map((item) => (
              <li key={item.id} className={chat ? `${styles.bubble} ${styles.submission}` : 'min-w-0 rounded-lg border border-[var(--line)] p-3'}>
                <div className="[overflow-wrap:anywhere]">{render(item)}</div>
              </li>
            ))}
          </ol>
          <PaginationBar itemLabel={itemLabel} page={data.page} perPage={data.perPage} total={data.total}
            totalPages={Math.max(1, Math.ceil(data.total / data.perPage))} onPageChange={setPage}
            onPerPageChange={(value) => { setPerPage(value); setPage(1); }} />
        </>
      ) : null}
    </section>
  );
}

export function TaskUpdates({ path, revision, chat }: { path: string; revision: number; chat?: boolean }) {
  return (
    <History<ProgressUpdate> key={revision} endpoint={path + '/updates'} heading="Progress history"
      itemLabel="Progress updates" empty="No updates have been submitted for this task." chat={chat} render={(update) => {
        const timestamp = <time dateTime={update.recordedAt}>{formatDateTimeInIndia(update.recordedAt)}</time>;
        const temporary = update.assignmentType === 'TEMPORARY';
        return (
          <>
            <p className="text-sm font-semibold">
              {{ PROGRESS: 'Progress sent', COMPLETED: temporary ? 'Assignment completed' : 'Task completed', INCOMPLETE: 'Incomplete' }[update.action]}
            </p>
            <p className="mt-0.5 text-xs text-[var(--muted)]">
              {update.employeeName} · {timestamp}
              {temporary ? <> · <TemporaryEmployeeBadge /></> : null}
            </p>
            {temporary ? <p className="mt-1 text-xs text-[var(--muted)]">
              Recorded by {update.actorName ?? 'Unavailable'}
              {update.previousStatus && update.newStatus ? <> · {taskStatusLabels[update.previousStatus]} → {taskStatusLabels[update.newStatus]}</> : null}
            </p> : null}
            {update.departmentName ? <p className="mt-1 text-xs text-[var(--muted)]">
              {update.departmentName}
            </p> : null}
            {update.incompleteReason ? <p className="mt-2 whitespace-pre-wrap text-sm"><strong>Reason</strong> {update.incompleteReason}</p> : null}
            {update.note ? <p className="mt-2 whitespace-pre-wrap text-sm">{update.note}</p> : null}
            {update.hasPhoto ? <UpdatePhoto path={path} update={update} /> : null}
          </>
        );
      }} />
  );
}

export function TaskAssignmentHistory({ path }: { path: string }) {
  return (
    <History<Assignment> endpoint={path + '/assignment-history'} heading="Assignment history"
      itemLabel="Assignment events" empty="No assignment events are available for this task." render={(event) => {
        const legacy = event.action === 'LEGACY_ADDED' || event.action === 'LEGACY_REMOVED';
        const department = event.departmentName;
        return (
          <>
            <p className="text-sm font-semibold">
              {{ INITIAL: 'Initial assignment', CHANGED: 'Assignment changed', LEGACY_ADDED: 'Assignee added', LEGACY_REMOVED: 'Assignee removed' }[event.action]}
            </p>
            <p className="mt-0.5 text-xs text-[var(--muted)]">
              {event.actorName ?? 'Assigner not recorded'} · <time dateTime={event.occurredAt}>{formatDateTimeInIndia(event.occurredAt)}</time>
            </p>
            {department ? <p className="mt-1 text-xs text-[var(--muted)]">{department}</p> : null}
            <dl className="mt-2 grid gap-2 text-sm sm:grid-cols-2">
              {!legacy || event.action === 'LEGACY_REMOVED' ? (
                <div><dt className="font-medium">{legacy ? 'Removed assignee' : 'Previous assignees'}</dt><dd><TaskAssigneeNames employees={event.previousAssignees} empty="None" /></dd></div>
              ) : null}
              {!legacy || event.action === 'LEGACY_ADDED' ? (
                <div><dt className="font-medium">{legacy ? 'Added assignee' : 'New assignees'}</dt><dd><TaskAssigneeNames employees={event.newAssignees} empty="None" /></dd></div>
              ) : null}
            </dl>
          </>
        );
      }} />
  );
}

function UpdatePhoto({ path, update }: { path: string; update: ProgressUpdate }) {
  const label = `Open progress photo for ${update.employeeName} in new tab`;
  const props = { 'aria-label': label, title: label, className: 'overview-text-action workspace-compact-action' };
  const icon = <PhotoIcon aria-hidden="true" className="size-5" />;
  if (update.photoWebViewLink) {
    return <a {...props} href={update.photoWebViewLink} target="_blank" rel="noopener noreferrer">{icon}</a>;
  }
  return (
    <button type="button" {...props} onClick={() => void openTaskReviewPhoto({
      itemId: update.id,
      readPhoto: (id, signal) => apiBlob(path + '/updates/' + encodeURIComponent(id) + '/photo', { signal }),
    })}>
      {icon}
    </button>
  );
}
