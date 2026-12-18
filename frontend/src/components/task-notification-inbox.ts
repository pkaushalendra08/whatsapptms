export type TaskNoticeKind = 'deletion' | 'reporting' | 'reschedule' | 'assignment';

type NoticeSummary = {
  id: string;
  companyId: string;
  message: string;
};

type RescheduleNotice = NoticeSummary & {
  kind: 'ADMIN_RETURN' | 'SUPERVISOR_MESSAGE';
  requestId: string;
};
type AssignmentNotice = NoticeSummary & { taskId: string };
export type TaskNotice = NoticeSummary | RescheduleNotice | AssignmentNotice;

export function assignmentNoticeHref(notice: AssignmentNotice) {
  return '/tasks?' + new URLSearchParams({ taskId: notice.taskId, company: notice.companyId });
}

export function rescheduleNoticeHref(notice: RescheduleNotice) {
  return '/tasks?' + new URLSearchParams({ view: 'freeze', requestId: notice.requestId, company: notice.companyId });
}

type TaskInbox = { unread: number; previews: TaskNotice[]; latestChangeId?: string | null };

export function readTaskInbox(kind: TaskNoticeKind, value: unknown, role?: string): TaskInbox | undefined {
  if (!value || typeof value !== 'object') return;
  const inbox = value as Record<string, unknown>;
  const { unread, latestChangeId } = inbox;
  if (typeof unread !== 'number' || !Number.isSafeInteger(unread) || unread < 0 || !Array.isArray(inbox.previews)) return;
  const tracksChanges = kind === 'reporting' || kind === 'reschedule';
  if (tracksChanges && latestChangeId !== null && typeof latestChangeId !== 'string') return;
  const previews: TaskNotice[] = [];
  const seen = new Set<string>();
  for (const notice of inbox.previews) {
    if (!notice || typeof notice !== 'object') return;
    const { id, companyId, message } = notice;
    if (typeof id !== 'string' || !id || typeof companyId !== 'string' || !companyId ||
        typeof message !== 'string' || !message.trim()) return;
    if (seen.has(id)) continue;
    seen.add(id);
    if (kind === 'assignment') {
      if (role !== 'EMPLOYEE' && role !== 'SUPERVISOR') return;
      if (notice.kind !== 'ASSIGNED' && (notice.kind !== 'FORWARDED' || role !== 'EMPLOYEE')) return;
      const { taskId } = notice;
      if (typeof taskId !== 'string' || !taskId) return;
      previews.push({ id, companyId, taskId, message });
      continue;
    }
    if (kind === 'reschedule') {
      if (role !== 'EMPLOYEE' && role !== 'SUPERVISOR') return;
      if (notice.kind === 'ADMIN_RETURN' && role !== 'SUPERVISOR') return;
      if (notice.kind !== 'ADMIN_RETURN' && notice.kind !== 'SUPERVISOR_MESSAGE') return;
      if (typeof notice.requestId !== 'string' || !notice.requestId) return;
      previews.push({ id, companyId, kind: notice.kind, requestId: notice.requestId, message });
      continue;
    }
    if (kind === 'deletion') {
      if (notice.actorRole !== 'ADMIN' && notice.actorRole !== 'SUPERVISOR') return;
    } else {
      if (notice.kind !== 'ADDED' && notice.kind !== 'REMOVED') return;
    }
    previews.push({ id, companyId, message });
  }
  return { unread, previews, ...(tracksChanges && { latestChangeId: typeof latestChangeId === 'string' ? latestChangeId : null }) };
}
