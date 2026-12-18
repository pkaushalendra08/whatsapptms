import assert from 'node:assert/strict';
import { formatNotificationMessage } from '../../backend/src/modules/core/notification-message.ts';

export function createReportingFixture({ task, worker, supervisor, priya, meera, localDate, nextRolloverAt }) {
  const row = task('report-collection', 'Check the delivery boxes', [supervisor, priya], { canForward: true });
  const extra = { ...worker, id: 'second-worker', name: 'Mira Lakshminarayanan Subramaniam', assignmentId: 'second-report' };
  const reports = new Map();
  const evidence = new Map();
  const notices = [];
  const base = '/api/tasks/' + row.id;
  const inboxPath = '/api/task-reporting-notifications';
  const stamp = new Date().toISOString();
  let stale = true;
  let collectorUnavailable = true;
  let cachedSupervisorRow;
  let receipt = null;
  let hasOwnAssignment = false;

  function notify(person, kind) {
    notices.unshift({ id: 'report-notice-' + (notices.length + 1), companyId: row.companyId, taskId: row.id,
      assignmentId: person.assignmentId, taskTitle: row.title, kind, message: formatNotificationMessage(kind, row.title), createdAt: stamp, read: false });
  }
  function move(report, next) {
    if (report.collector?.id === priya.id) notify(report.person, 'REMOVED');
    if (next?.id === priya.id) notify(report.person, 'ADDED');
    report.collector = next;
    report.revision++;
  }
  const belonging = () => [...reports.values()].filter(({ collector }) => collector?.id === priya.id);
  function project(role) {
    if (role === 'supervisor') {
      const first = reports.get(worker.assignmentId);
      return first ? { ...row, canForward: false, forwardedByMe: true, assignedEmployeeIds: [], assignedEmployees: [],
        forwardedAssignments: [], forwardedTemporaryAssignments: [{ assignmentId: worker.assignmentId, temporaryEmployeeId: worker.id, name: worker.name }],
        temporaryEmployees: [{ ...worker, canRecordProgress: first.collector === null, reporting: {
          collectorEmployeeId: first.collector?.id ?? null, collectorName: first.collector?.name ?? null,
          revision: first.revision, submitted: first.submitted,
        } }] } : row;
    }
    const ownStatus = evidence.get('own')?.status === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS';
    return { ...row, assignedEmployeeIds: hasOwnAssignment ? [priya.id] : [], assignedEmployees: hasOwnAssignment ? [priya] : [],
      status: ownStatus, ownAssignmentStatus: hasOwnAssignment ? ownStatus : null,
      ownAssignmentInTab: hasOwnAssignment, awaitingDailySubmission: !receipt && evidence.get('own')?.status === 'COMPLETED',
      reportingAssignments: belonging().map(({ person, revision, submitted }) => ({
        assignmentId: person.assignmentId, temporaryEmployeeId: person.id, temporaryEmployeeName: person.name,
        status: evidence.get(person.assignmentId)?.status === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS',
        revision, submitted, hierarchyCompleted: false,
        awaitingDailySubmission: !receipt && evidence.get(person.assignmentId)?.status === 'COMPLETED',
      })) };
  }
  function daily() {
    const reportKeys = belonging().map(({ person }) => person.assignmentId);
    const keys = hasOwnAssignment ? ['own', ...reportKeys] : reportKeys;
    const updated = keys.filter((key) => evidence.has(key)).length;
    return { localDate, nextRolloverAt, status: receipt ? 'SUBMITTED' : 'NOT_SUBMITTED', receipt,
      eligibleTaskCount: keys.length, updatedTaskCount: updated, pendingTaskCount: keys.length - updated,
      canSubmit: !receipt && updated === keys.length, latestUpdates: evidence.has('own') ? [evidence.get('own')] : [],
      editableReportingAssignmentIds: receipt ? [] : reportKeys,
      latestReportingUpdates: reportKeys.filter((key) => evidence.has(key)).map((key) => evidence.get(key)) };
  }
  function mock(url, method, body, scope, role) {
    const path = url.pathname;
    if (path === '/api/tasks/reschedule-requests' && method === 'GET') {
      return [200, { items: [], total: 0, page: 1, perPage: Number(url.searchParams.get('perPage') || 25) }];
    }
    if (path === '/api/tasks/report-people') {
      if (role !== 'employee') return [403, { message: 'Forbidden' }];
      assert.equal(scope, row.companyId);
      return [200, belonging().map(({ person: { id, name } }) => ({ id, name }))];
    }
    if (path === inboxPath) {
      assert.equal(scope, row.companyId);
      const unread = notices.filter((notice) => !notice.read);
      return [200, { unread: unread.length, latestChangeId: notices[0]?.id ?? null, previews: unread.slice(0, 5) }];
    }
    if (path.startsWith(inboxPath + '/') && method === 'PATCH') {
      assert.equal(scope, row.companyId);
      const notice = notices.find(({ id }) => path === inboxPath + '/' + id + '/read');
      assert.ok(notice);
      notice.read = true;
      return [200, { id: notice.id }];
    }
    if (path === '/api/tasks/daily-update') return [200, daily()];
    if (path === '/api/tasks/daily-update/submit') {
      assert.deepEqual(body, { localDate });
      const summary = daily();
      assert.ok(summary.canSubmit);
      receipt = { localDate, submittedAt: stamp, eligibleTaskCount: summary.eligibleTaskCount,
        updatedTaskCount: summary.updatedTaskCount, eligibleTaskIds: [row.id] };
      for (const report of belonging()) report.submitted = true;
      return [200, daily()];
    }
    if (path === '/api/tasks') {
      const current = role === 'supervisor' && cachedSupervisorRow ? cachedSupervisorRow : project(role);
      const workType = url.searchParams.get('workType') ?? 'all';
      const reportPersonId = url.searchParams.get('reportPersonId');
      const reportsMatch = belonging().some(({ person }) => !reportPersonId || person.id === reportPersonId);
      const matches = role !== 'employee' || (workType !== 'reports' && hasOwnAssignment) || (workType !== 'tasks' && reportsMatch);
      const items = url.searchParams.get('employeeTab') === 'done' || url.searchParams.get('work') === 'team' || !matches ? [] : [current];
      return [200, url.searchParams.has('page') ? { items, total: items.length, page: 1, perPage: 25 } : items];
    }
    if (path === base) return [200, project(role)];
    if (path === base + '/forward-candidates') return [200, {
      items: url.searchParams.get('assignmentType') === 'TEMPORARY' ? [{ temporaryEmployeeId: worker.id, name: worker.name }] : [],
      hasMore: false,
    }];
    if (path === base + '/report-collectors') {
      const matches = [priya, meera].filter(({ name }) => name.toLowerCase().includes((url.searchParams.get('q') ?? '').toLowerCase()));
      return [200, { items: matches.map(({ id, name }) => ({ employeeId: id, name })), hasMore: false }];
    }
    if (path === base + '/forward') {
      assert.equal(scope, row.companyId);
      assert.deepEqual(body, { temporaryEmployeeId: worker.id, collectorEmployeeId: priya.id });
      reports.set(worker.assignmentId, { person: worker, collector: priya, revision: 1, submitted: false });
      notify(worker, 'ADDED');
      return [200, { added: true, task: project(role) }];
    }
    if (path === base + '/temporary-assignments/' + worker.assignmentId + '/report-collector') {
      const report = reports.get(worker.assignmentId);
      assert.equal(scope, row.companyId);
      assert.equal(role, 'supervisor');
      assert.equal(body.revision, report.revision);
      if (stale) {
        stale = false;
        move(report, null);
        return [409, { message: 'The report collector changed. Refresh the task.' }];
      }
      if (report.submitted) return [409, { message: 'The report has already been submitted.' }];
      if (collectorUnavailable) {
        collectorUnavailable = false;
        return [503, { message: 'Could not save the change. Try again.' }];
      }
      const next = [priya, meera].find(({ id }) => id === body.collectorEmployeeId) ?? null;
      move(report, next);
      return [200, { collectorEmployeeId: next?.id ?? null, revision: report.revision, submitted: false }];
    }
    if (path.startsWith(base + '/') && path.endsWith('/progress')) {
      const key = path === base + '/progress' ? 'own' : path.split('/').at(-2);
      assert.equal(role, 'employee');
      assert.equal(scope, row.companyId);
      assert.ok(!receipt && (key === 'own' || reports.get(key)?.collector?.id === priya.id));
      assert.match(body.requestKey, /^[\da-f-]{36}$/i);
      evidence.set(key, { taskId: row.id, ...(key !== 'own' && { assignmentId: key }),
        updateId: 'update-' + key, status: body.action, note: body.note, recordedAt: stamp,
        hasPhoto: Boolean(body.photo), photoWebViewLink: null });
      return [201, project(role)];
    }
  }
  return { row, extra, reports, evidence, mock, move,
    addOwnAssignmentAndSecondReport() {
      hasOwnAssignment = true;
      reports.set(extra.assignmentId, { person: extra, collector: priya, revision: 1, submitted: false });
    },
    cacheSupervisorList() { cachedSupervisorRow = project('supervisor'); },
    resumeSupervisorList() { cachedSupervisorRow = undefined; },
  };
}
