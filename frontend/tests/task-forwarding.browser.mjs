import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createReportingFixture } from './task-reporting-fixture.mjs';
import { addTemporaryReviewItems, temporaryReviewResponse, verifyTemporaryReview } from './temporary-report-review.browser.mjs';
import { createDashboardFixture } from './dashboard-overview.browser.mjs';

// Like company-creation.browser.mjs, this drives a local Next.js instance with a mocked API.
const photosOnly = process.argv.includes('--photos-only');
const hierarchyOnly = process.argv.includes('--hierarchy-only');
const adminHierarchyOnly = process.argv.includes('--admin-hierarchy-only');
const temporaryReviewOnly = process.argv.includes('--temporary-review-only');
const taskDeleteOnly = process.argv.includes('--task-delete-only');
const assignmentInboxOnly = process.argv.includes('--assignment-inbox-only');
const temporaryForwardOnly = process.argv.includes('--temporary-forward-only');
const reportingOnly = process.argv.includes('--reporting-only');
const reschedulesOnly = process.argv.includes('--reschedules-only');
const dashboardsOnly = process.argv.includes('--dashboards-only');
const origin = new URL(
  process.env.TMS_BROWSER_ORIGIN || 'http://localhost:3010',
).origin;
assert.match(origin, /^http:\/\/(localhost|127\.0\.0\.1):\d+$/);
const profile = await mkdtemp(
  join(process.env.TMS_BROWSER_ARTIFACT_DIR || tmpdir(), 'tms-forwarding-browser-'),
);
const browser = spawn(
  process.env.TMS_BROWSER_PATH ||
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  [
    '--headless=new',
    '--disable-gpu',
    '--disable-background-networking',
    '--disable-extensions',
    '--no-first-run',
    '--no-default-browser-check',
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    'about:blank',
  ],
  { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
);
let diagnostics = '';
let socket;
browser.stderr.on('data', (chunk) => {
  diagnostics += chunk;
});
browser.on('error', (error) => {
  diagnostics += error.message;
});

const company = {
  id: 'company-forwarding',
  name: 'Forwarding Workspace',
  status: 'active',
  description: '',
  departments: ['Dispatch', 'Packing'],
  whatsappPrefix: 'FW',
};
const department = (id, name) => ({ id, name, active: true });
const dispatch = department('dispatch', 'Dispatch');
const packing = department('packing', 'Packing');
const satelliteDispatch = department('satellite-dispatch', 'Satellite Dispatch');
const satelliteCompany = {
  ...company,
  id: 'company-satellite',
  name: 'Satellite Workspace',
  whatsappPrefix: 'SW',
  departments: [satelliteDispatch.name],
};
const dispatchShop = { id: 'dispatch-shop', name: 'Dispatch Shop', code: 'DSP', departments: [dispatch] };
const packingShop = { id: 'packing-shop', name: 'Packing Shop', code: null, departments: [packing] };
const organization = {
  allowsSubcategories: false,
  subcategories: [],
  uncategorizedDepartments: [dispatch, packing],
};
const member = (id, name, role, placement = dispatch) => ({
  id,
  name,
  roles: [role],
  active: true,
  companyName: company.name,
  companyId: company.id,
  department: placement.name,
  organizationAssignments: [
    {
      departmentId: placement.id,
      departmentName: placement.name,
      active: true,
    },
  ],
});
const supervisor = member('supervisor', 'Preview Supervisor', 'SUPERVISOR');
const priya = member('employee-priya', 'Priya Patel', 'EMPLOYEE');
const meera = member('employee-meera', 'Meera Shah', 'EMPLOYEE');
const stale = member('employee-stale', 'Nadia Rao', 'EMPLOYEE');
const zoya = member('employee-zoya', 'Zoya Singh', 'EMPLOYEE');
const ordinary = member('employee-ordinary', 'Amir Das', 'EMPLOYEE');
const packer = member('employee-packer', 'Ravi Sen', 'EMPLOYEE', packing);
const protectedEmployee = member('employee-forwarded', 'Neha Roy', 'EMPLOYEE');
const inactiveLogin = member(
  'employee-inactive-login',
  'Aditi Sen',
  'EMPLOYEE',
);
const roster = [priya, meera, stale, zoya, ordinary, packer, protectedEmployee];
const forwardingDirectory = [
  ...roster,
  supervisor,
  ...Array.from({ length: 16 }, (_, index) => {
    const number = String(index + 1).padStart(2, '0');
    return member(
      `employee-dispatch-${number}`,
      `Dispatch Employee ${number}`,
      'EMPLOYEE',
    );
  }),
];
const forwardedAssignment = {
  assignmentId: 'protected-row-neha',
  employeeId: protectedEmployee.id,
  name: protectedEmployee.name,
};
const user = (person) => ({
  id: person.id,
  name: person.name,
  email: person.id + '@example.test',
  roles: person.roles,
  companyId: company.id,
  companyName: company.name,
  memberships: [
    { companyId: company.id, companyName: company.name, employeeId: person.id },
  ],
});
const users = {
  supervisor: user(supervisor),
  admin: {
    id: 'owner',
    name: 'Preview Owner',
    email: 'owner@example.test',
    roles: ['ADMIN'],
  },
  employee: user(priya),
};
const dashboard = createDashboardFixture({ company, satelliteCompany, supervisor, priya, meera, dispatch });
const task = (id, title, assignees, fields = {}) => ({
  id,
  title,
  description: 'Test task instructions',
  referenceId: 'FW-' + id,
  type: 'SIMPLE',
  status: 'IN_PROGRESS',
  isImportant: false,
  companyId: company.id,
  companyName: company.name,
  shopId: null,
  departmentId: dispatch.id,
  departmentName: dispatch.name,
  assignedByName: 'Preview Owner',
  dueDate: '2031-01-01T12:00:00.000Z',
  assignedEmployeeIds: assignees.map(({ id }) => id),
  assignedEmployees: assignees.map(({ id, name }) => ({ id, name })),
  ...fields,
});
const handoff = task('handoff', 'Dispatch handoff work', [supervisor, ordinary], {
  canForward: true,
  forwardedByMe: false,
  shopId: dispatchShop.id,
});
const supervisorDone = task('supervisor-done', 'Completed dispatch work', [supervisor], {
  status: 'COMPLETED',
  canForward: false,
});
const employeeDone = task('employee-done', 'Completed employee work', [priya], {
  status: 'COMPLETED',
});
const progressTask = task(
  'progress',
  'Progress dispatch work',
  [supervisor, ordinary],
  { canForward: false, forwardedByMe: false, originalAssignerName: 'Dispatch Lead', isImportant: true },
);
const denied = task('denied', 'Task with forwarding disabled', [ordinary], {
  canForward: false,
  forwardedByMe: false,
  shopId: dispatchShop.id,
  departmentId: null,
  departmentName: null,
});
const legacy = task('legacy', 'Task without forwarding fields', [supervisor], {
  departmentId: packing.id,
  departmentName: packing.name,
});
const mobileTask = task(
  'mobile-forward',
  'Mobile dispatch work',
  [supervisor],
  { canForward: true, forwardedByMe: false },
);
const legacyForwardTask = task(
  'legacy-forward',
  'Legacy dispatch work',
  [supervisor, ordinary],
  { canForward: true, forwardedByMe: false },
);
const employeeTask = task('employee', 'Employee dispatch work', [priya], {
  dueDate: null,
  originalAssignerName: 'Preview Owner',
  isImportant: true,
});
const employeePhotoTask = task('employee-photo', 'Employee photo evidence', [priya]);
const newlyEligibleTask = task('new-daily-task', 'Additional dispatch assignment', [priya]);
const postSubmitTask = task('post-submit-task', 'Assignment after daily submission', [priya]);
const previouslyUpdatedTasks = Array.from({ length: 25 }, (_, index) =>
  task(`employee-page-${index + 1}`, `Employee checklist task ${index + 1}`, [priya]),
);
const undatedTeamTask = task('team-undated', 'Undated team work', [ordinary], {
  canManage: true,
  dueDate: null,
});
const datedTeamTask = task('team-dated', 'Dated team work', [packer], {
  canManage: true,
});
const spacerTasks = Array.from({ length: 9 }, (_, index) =>
  task('older-' + index, 'Dispatch archive ' + index, [supervisor]),
);
const adminTask = task(
  'admin-work',
  'Admin dispatch assignment',
  [ordinary, protectedEmployee],
  { isForwarded: true, forwardedAssignments: [forwardedAssignment], isImportant: true },
);
const adminDone = task('admin-done', 'Completed Admin dispatch work', [ordinary, meera, protectedEmployee], {
  status: 'COMPLETED',
  shopId: dispatchShop.id,
  isForwarded: true,
  originalAssignerName: 'Preview Owner',
  forwardedAssignments: [{ ...forwardedAssignment, assignmentId: 'completed-forwarded-row-neha' }],
});
const directTask = task('direct-work', 'Ordinary assignment edit', [ordinary], { isImportant: undefined, priority: 'CRITICAL' });
const adminShopWithoutCode = task('packing-work', 'Packing inventory count', [packer], {
  shopId: packingShop.id,
  departmentId: packing.id,
  departmentName: packing.name,
  isImportant: undefined,
  priority: 'HIGH',
  dueDate: null,
});
const satelliteAssignment = { id: 'satellite-employee', name: 'Isha Rao' };
const satelliteTaskScope = {
  companyId: satelliteCompany.id,
  companyName: satelliteCompany.name,
  departmentId: satelliteDispatch.id,
  departmentName: satelliteDispatch.name,
};
const satelliteActive = task('satellite-active', 'Satellite delivery preparation', [satelliteAssignment], satelliteTaskScope);
const satelliteDone = task('satellite-done', 'Satellite delivery completed', [satelliteAssignment], {
  ...satelliteTaskScope,
  status: 'COMPLETED',
});
const visibleTasks = {
  supervisor: [
    handoff,
    supervisorDone,
    progressTask,
    denied,
    undatedTeamTask,
    legacy,
    mobileTask,
    legacyForwardTask,
    ...spacerTasks,
    datedTeamTask,
  ],
  admin: [adminTask, directTask, adminDone, adminShopWithoutCode, satelliteActive, satelliteDone],
  employee: [employeeTask, employeePhotoTask, employeeDone],
};

const deletableAdminTask = task('delete-admin', 'Remove the duplicate satellite delivery', [satelliteAssignment], {
  ...satelliteTaskScope, canDelete: true,
});
const deletableSupervisorTask = task('delete-supervisor', 'Supervisor-owned stock count', [priya], {
  canManage: true, canDelete: true,
});
const deletableForwardedTask = task('delete-forwarded', 'Remove the Supervisor-owned forwarded task', [priya], {
  forwardedByMe: true, isForwarded: true, canDelete: true,
  forwardedAssignments: [{ assignmentId: 'delete-forwarded-recipient', employeeId: priya.id, name: priya.name }],
});
const assignedOnlyTask = task('delete-assigned-only', 'Admin-owned task assigned to Supervisor', [supervisor], {
  canDelete: false,
});
const forwardedByNonOwner = task('delete-forwarded-non-owner', 'Admin-owned task forwarded by Supervisor', [priya], {
  forwardedByMe: true, isForwarded: true, canDelete: false,
});
const taskDeletionRows = {
  admin: [deletableAdminTask, assignedOnlyTask],
  supervisor: [deletableSupervisorTask, deletableForwardedTask, assignedOnlyTask, forwardedByNonOwner],
  employee: [deletableForwardedTask],
};
const deletedFixtureIds = new Set();
const deleteTemporaryFailure = 'The task could not be deleted right now.';
let failAdminDelete = true;
const deletionNotificationPath = '/api/task-deletion-notifications';
const priorAdminDeletionNotice = {
  id: 'notice-for-supervisor', companyId: company.id, taskTitle: 'Verify the archived stock counts',
  message: 'Task deleted: Verify the archived stock counts', actorRole: 'ADMIN', createdAt: '2031-01-01T12:00:00.000Z',
};
const supervisorDeletionNotice = {
  id: 'notice-for-employee', companyId: deletableForwardedTask.companyId, taskTitle: deletableForwardedTask.title,
  message: 'Task deleted: ' + deletableForwardedTask.title, actorRole: 'SUPERVISOR', createdAt: '2031-01-01T13:00:00.000Z',
};
const mockDeletionNotices = { admin: [], supervisor: [priorAdminDeletionNotice], employee: [] };
const assignmentNotificationPath = '/api/task-assignment-notifications';
const mockAssignmentNotices = [
  { id: 'assigned-notice', companyId: company.id, taskId: deletableSupervisorTask.id,
    taskTitle: 'Assigned stock count', kind: 'ASSIGNED', message: 'New task assigned: Assigned stock count', actorName: 'Admin One', referenceId: 'TSK-ASSIGN' },
  { id: 'forwarded-notice', companyId: company.id, taskId: deletableForwardedTask.id,
    taskTitle: 'Forwarded stock count', kind: 'FORWARDED', message: 'Task forwarded: Forwarded stock count', actorName: 'Preview Supervisor', referenceId: 'TSK-FORWRD' },
];

function deferred() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const firstWrite = deferred();
const slowSearch = deferred();
const firstEmployeeProgress = deferred();
const firstDailySubmit = deferred();
const requests = [];
const errors = [];
const emptyPage = { items: [], page: 1, perPage: 25, total: 0, hasMore: false };
const recordedAt = '2030-12-28T12:00:00.000Z';
const dailyUpdatePath = '/api/tasks/daily-update';
const dailySubmitPath = `${dailyUpdatePath}/submit`;
const localDate = '2030-12-28';
const nextRolloverAt = new Date(Date.now() + 3_600_000).toISOString();
const employeeLatestUpdates = new Map();
let dailyReceipt = null;
let rejectDailyTransport = !reportingOnly;
let newlyEligible = false;

const hierarchyPath = '/api/tasks/hierarchy';
const kolkataCalendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
});
const hierarchyDate = (offset = 0) => kolkataCalendar.format(new Date(Date.now() + offset * 86_400_000));
const hierarchyToday = hierarchyDate();
const hierarchyReviewTask = task('hierarchy-review', 'Inspect shared dispatch records', [priya, meera], {
  originalAssignerName: supervisor.name,
});
const hierarchyForwardedTask = task('hierarchy-forwarded', 'Verify forwarded packing records', [zoya], {
  forwardedByMe: true, isForwarded: true, canForward: false,
  forwardedAssignments: [{ assignmentId: 'hierarchy-forwarded-zoya', employeeId: zoya.id, name: zoya.name }],
});
const hierarchyLegacyForwardedTask = task('hierarchy-legacy-forwarded', 'Collect legacy courier receipts', [ordinary, supervisor, users.admin], {
  forwardedByMe: true, isForwarded: true, canForward: false,
  assignedEmployees: [
    { id: ordinary.id, name: ordinary.name, roles: ordinary.roles },
    { id: supervisor.id, name: supervisor.name },
    { id: users.admin.id, name: users.admin.name, roles: users.admin.roles },
  ],
});
const hierarchyEmptyForwardedTask = task('hierarchy-empty-forwarded', 'Check courier roster', [packer], {
  forwardedByMe: true, isForwarded: true, canForward: false, forwardedAssignments: [],
});
const hierarchyRetainedTask = task('hierarchy-retained', 'Reconcile retained stock', [supervisor], {
  canForward: true, originalAssignerName: 'Preview Owner', isImportant: true,
});
const retainedAssistancePath = `/api/assistance/tasks/${hierarchyRetainedTask.id}`;
const hierarchyTemporaryWorker = {
  id: 'hierarchy-temporary-worker', name: 'Casey Runner', active: true,
  assignmentId: 'hierarchy-temporary-assignment', assignmentType: 'TEMPORARY',
  status: 'IN_PROGRESS', canRecordProgress: true,
};
const hierarchyTemporaryTask = task('hierarchy-temporary', 'Check the final courier manifest', [], {
  canManage: true, originalAssignerName: supervisor.name, temporaryEmployeeIds: [hierarchyTemporaryWorker.id],
  temporaryEmployees: [hierarchyTemporaryWorker],
});
const temporaryForwardRecipient = {
  id: 'temporary-forward-worker', name: 'Casey Porter', active: true,
  assignmentId: 'temporary-forward-assignment', assignmentType: 'TEMPORARY',
  status: 'IN_PROGRESS', canRecordProgress: true,
};
const temporaryForwardTask = task('temporary-forward', 'Audit the warehouse cartons', [supervisor], {
  canForward: true, forwardedByMe: false, temporaryEmployees: [], forwardedTemporaryAssignments: [],
});
const reportingFixture = reportingOnly ? createReportingFixture({
  task, worker: temporaryForwardRecipient, supervisor, priya, meera, localDate, nextRolloverAt,
}) : undefined;
const reschedules = reschedulesOnly ? (await import('./task-reschedule.browser.mjs')).createRescheduleBrowser({
  company, satelliteCompany, task, supervisor, priya, meera, dispatch,
}) : null;
const hierarchyAdminTask = task('hierarchy-direct', 'Check direct dispatch count', [priya]);
const hierarchyLateForwardedTask = task('hierarchy-late-forwarded', 'Review newly forwarded courier confirmations', [priya], {
  isForwarded: true, originalAssignerName: supervisor.name,
});
const hierarchyFinishedTask = task('hierarchy-finished', 'Fully reviewed assignment', [priya], {
  status: 'COMPLETED', hierarchyCompleted: true,
});
const hierarchyRetained = {
  taskId: hierarchyRetainedTask.id, assignmentId: 'hierarchy-assignment-supervisor',
  title: hierarchyRetainedTask.title, message: null, hasProgressToday: false,
};
const hierarchyLateSupervisorTask = task('hierarchy-late-supervisor', 'Verify the replacement inventory sheet', [supervisor]);
const hierarchyLateSupervisorRetained = {
  taskId: hierarchyLateSupervisorTask.id, assignmentId: 'hierarchy-late-supervisor-assignment',
  title: hierarchyLateSupervisorTask.title, message: null, hasProgressToday: false,
};
function hierarchyItem(row, person, sequence, fields) {
  return {
    id: `d007a000-aaaa-4bbb-8ccc-12345678900${sequence}`,
    taskId: row.id, title: row.title, assignmentId: `${row.id}-${person.id}`,
    employeeUserId: person.id, employeeId: person.id, employeeName: person.name,
    progressUpdateId: `hierarchy-progress-${sequence}`, supervisorUserId: supervisor.id,
    adminUserId: users.admin.id, supervisorReportId: null,
    revision: 1, active: true, stage: 'SUPERVISOR_REVIEW', events: [],
    localDate: hierarchyToday, recordedAt: `${hierarchyToday}T03:00:00.000Z`,
    hasPhoto: false, progressKind: 'PROGRESS', ...fields,
  };
}
const hierarchyPriya = hierarchyItem(hierarchyReviewTask, priya, 1, {
  localDate: hierarchyDate(-1), recordedAt: `${hierarchyDate(-1)}T03:00:00.000Z`,
  note: 'Counted the original dispatch parcels.', hasPhoto: true,
  photoWebViewLink: 'https://drive.google.com/file/d/fixture-dispatch-photo/view?usp=sharing',
});
const hierarchyMeera = hierarchyItem(hierarchyReviewTask, meera, 2, {
  note: 'Matched all dispatch receipts.', progressKind: 'COMPLETED',
});
const hierarchyZoya = hierarchyItem(hierarchyForwardedTask, zoya, 'b', {
  note: 'Checked all forwarded packing records. The morning delivery matched the manifest. The afternoon shipment still needs the dispatch team to confirm the revised label DISPATCH-COURIER-MANIFEST-REFERENCE-CASE-2026-001-RECEIVING-REGISTRY-SECOND-DELIVERY-DECEMBER.',
  hasPhoto: true,
});
const hierarchyLegacyEvidence = hierarchyItem(hierarchyLegacyForwardedTask, ordinary, 'e', {
  localDate: hierarchyDate(-1), recordedAt: `${hierarchyDate(-1)}T03:00:00.000Z`,
  note: 'Collected the final courier receipts.', progressKind: 'COMPLETED', stage: 'ADMIN_REVIEW',
  supervisorReportId: 'earlier-supervisor-report-fixture',
});
const earlierHierarchyPriya = hierarchyItem(hierarchyReviewTask, priya, 'c', {
  localDate: hierarchyDate(-2), recordedAt: `${hierarchyDate(-2)}T03:00:00.000Z`,
  note: 'Older independently submitted packing counts.', stage: 'ADMIN_REVIEW',
  supervisorReportId: 'earlier-supervisor-report-fixture',
});
const hierarchyAdminRemark = 'Please include the broken seal in the dispatch count.';
const hierarchySupervisorRemark = 'Recount the three labelled dispatch parcels.';
const hierarchyAdmin = hierarchyItem(hierarchyAdminTask, priya, 3, {
  note: 'Submitted the initial direct count.', stage: 'EMPLOYEE_REWORK',
  supervisorUserId: null,
});
const hierarchyItems = [hierarchyPriya, hierarchyMeera, hierarchyAdmin, hierarchyZoya, hierarchyLegacyEvidence, earlierHierarchyPriya];
function hierarchyEvent(item, type, actorRole, message) {
  return {
    id: `${item.id}-${type}-${item.revision}`, itemId: item.id, taskId: item.taskId,
    assignmentId: item.assignmentId,
    actorUserId: { ADMIN: users.admin.id, SUPERVISOR: supervisor.id, EMPLOYEE: item.employeeUserId }[actorRole],
    actorRole, type, message, stage: item.stage, revision: item.revision,
    reportId: item.supervisorReportId, occurredAt: `${hierarchyToday}T04:00:00.000Z`,
  };
}
for (const item of [hierarchyPriya, hierarchyMeera, hierarchyZoya, hierarchyLegacyEvidence, earlierHierarchyPriya]) {
  item.events.push({ ...hierarchyEvent(item, 'EMPLOYEE_UPDATE_RECEIVED', 'EMPLOYEE', null),
    occurredAt: `${item.localDate}T03:20:00.000Z` });
}
hierarchyAdmin.events.push(hierarchyEvent(hierarchyAdmin, 'ADMIN_REJECTED', 'ADMIN', hierarchyAdminRemark));

const adminForwardedReview = hierarchyItem(adminTask, protectedEmployee, 4, {
  stage: 'ADMIN_REVIEW', revision: 7, supervisorUserId: 'supervisor-user',
  supervisorReportId: 'local-report-1', hasPhoto: true,
  progressKind: 'COMPLETED', note: 'Reconciled the employee dispatch manifest.',
});
const adminDirectReview = hierarchyItem(directTask, ordinary, 5, {
  stage: 'ADMIN_REVIEW', revision: 3, supervisorUserId: null, hasPhoto: true,
  note: 'Recorded the direct assignment inventory count.',
});
const adminCommonReview = hierarchyItem(adminShopWithoutCode, packer, 6, {
  stage: 'ADMIN_REVIEW', revision: 5, supervisorUserId: null,
  note: 'Checked the packing count against the purchase order.',
});
const adminIndividualTask = task('admin-bulk-recheck', 'Recheck shared packing invoices', [priya, meera]);
const adminIndividualFirst = hierarchyItem(adminIndividualTask, priya, 7, {
  stage: 'ADMIN_REVIEW', revision: 9, supervisorReportId: 'local-report-2',
  note: 'Checked the first shipment invoices.',
});
const adminIndividualSecond = hierarchyItem(adminIndividualTask, meera, 8, {
  stage: 'ADMIN_REVIEW', revision: 4, supervisorUserId: null,
  note: 'Checked the second shipment invoices.',
});
const adminPreviouslyReturned = hierarchyItem(adminDone, meera, 9, {
  stage: 'SUPERVISOR_REWORK', revision: 11, supervisorUserId: 'archive-supervisor-user',
  supervisorReportId: 'local-report-3',
  note: 'Reviewed the older packing manifest.',
});
const adminSatelliteReview = hierarchyItem(satelliteActive, satelliteAssignment, 'a', {
  stage: 'ADMIN_REVIEW', revision: 2, supervisorUserId: null,
  note: 'Checked the Satellite Workspace dispatch manifest.',
});
const adminUnauthorizedCompanyId = 'company-not-managed';
const adminForwardedSupervisorNote = 'Verified the forwarded work with the dispatch lead.';
const adminHistoricalRemark = 'Check the earlier manifest against the new seal numbers.';
const adminIndividualRemark = 'Record the pallet numbers next to each replacement box.';
const adminBulkCommonRemark = 'Attach corrected packing invoice references.';
const adminIndividualRemarks = new Map([
  [adminIndividualFirst.id, 'Check invoice totals against Priya’s dispatch register.'],
  [adminIndividualSecond.id, 'Add Meera’s revised quantities by shipment number.'],
]);
const adminCompanyReviews = new Map([
  [company.id, [adminForwardedReview, adminDirectReview, adminCommonReview,
    adminIndividualFirst, adminIndividualSecond, adminPreviouslyReturned]],
  [satelliteCompany.id, [adminSatelliteReview]],
]);
adminForwardedReview.events.push(
  hierarchyEvent(adminForwardedReview, 'EMPLOYEE_UPDATE_RECEIVED', 'EMPLOYEE', null),
  hierarchyEvent(adminForwardedReview, 'SUPERVISOR_UPDATE', 'SUPERVISOR', adminForwardedSupervisorNote),
  hierarchyEvent(adminForwardedReview, 'SUPERVISOR_APPROVED', 'SUPERVISOR', null),
);
adminForwardedReview.events.push(hierarchyEvent(
  { ...adminForwardedReview, revision: 8 }, 'SUPERVISOR_UPDATE', 'SUPERVISOR', 'A private Supervisor draft',
));
adminPreviouslyReturned.events.push(hierarchyEvent(adminPreviouslyReturned, 'ADMIN_REJECTED', 'ADMIN', adminHistoricalRemark));
const adminCompanyRead = deferred();
let adminPauseCompanyRead = false;
let adminIndividualDenied = true;
let adminCommonFailure = true;
let adminIndividualBulkStale = true;

const hierarchyLatest = new Map([hierarchyPriya, hierarchyAdmin].map((item) => [item.taskId, {
  taskId: item.taskId, updateId: item.progressUpdateId, note: item.note, status: item.progressKind,
  recordedAt: item.recordedAt, hasPhoto: item.hasPhoto, photoWebViewLink: null,
}]));
const hierarchyReceipt = Object.freeze({
  localDate: hierarchyToday, submittedAt: `${hierarchyToday}T03:30:00.000Z`,
  eligibleTaskCount: 2, updatedTaskCount: 2, eligibleTaskIds: [hierarchyReviewTask.id, hierarchyAdminTask.id],
});
const hierarchyReportRequest = deferred();
let hierarchyEmployeeDay = 0;
let hierarchyFreshUpdates = 0;
let hierarchyReworkConflict = true;
let hierarchyReworkPublished = false;
let hierarchyLateForwarded = false;
let hierarchyLateForwardedPublished = false;
let hierarchyReport = null;
let hierarchyPendingFollowUp = false;
let hierarchyPhotoFailures = 1;
let hierarchyMeeraPublished = false;
let hierarchyZoyaPublished = false;
let hierarchyLegacyPublished = false;

function hierarchyEmployeeDailySummary() {
  const receipt = hierarchyEmployeeDay === 0 ? hierarchyReceipt : null;
  const rework = Boolean(receipt && hierarchyPriya.stage === 'EMPLOYEE_REWORK' && !hierarchyReworkPublished);
  const freshRework = rework && hierarchyLatest.get(hierarchyPriya.taskId).updateId !== hierarchyPriya.progressUpdateId;
  const lateForward = Boolean(receipt && hierarchyLateForwarded && !hierarchyLateForwardedPublished);
  const freshLateForward = lateForward && hierarchyLatest.has(hierarchyLateForwardedTask.id);
  const pendingFollowUps = Number(rework) + Number(lateForward);
  const eligibleTaskCount = pendingFollowUps || 2;
  const updatedTaskCount = pendingFollowUps ? Number(freshRework) + Number(freshLateForward) : receipt ? 2 : hierarchyFreshUpdates;
  return {
    localDate: hierarchyDate(hierarchyEmployeeDay), nextRolloverAt, receipt,
    status: receipt ? 'SUBMITTED' : 'NOT_SUBMITTED', eligibleTaskCount, updatedTaskCount,
    pendingTaskCount: eligibleTaskCount - updatedTaskCount,
    canSubmit: pendingFollowUps ? updatedTaskCount === eligibleTaskCount : !receipt && hierarchyFreshUpdates === 2,
    ...(rework ? { reworkTaskIds: [hierarchyPriya.taskId] } : {}),
    ...(lateForward ? { lateForwardedTaskIds: [hierarchyLateForwardedTask.id] } : {}),
    latestUpdates: [...hierarchyLatest.values()],
  };
}

function awaitingDailySubmission({ id, status }) {
  if (hierarchyOnly) {
    const summary = hierarchyEmployeeDailySummary();
    return status === 'COMPLETED' && (summary.reworkTaskIds?.includes(id) === true || summary.lateForwardedTaskIds?.includes(id) === true);
  }
  return status === 'COMPLETED' && !dailyReceipt && employeeLatestUpdates.get(id)?.status === 'COMPLETED';
}

function taskResponse(row) {
  if (hierarchyOnly && role === 'supervisor' && [hierarchyRetainedTask.id, hierarchyLateSupervisorTask.id].includes(row.id)) {
    const [update] = progressHistory.get(row.id) ?? [];
    return { ...row, latestSupervisorProgress: update ? {
      updateId: update.id, note: update.note ?? null, status: update.action,
      recordedAt: update.recordedAt, hasPhoto: update.hasPhoto,
    } : null };
  }
  return role === 'employee' ? { ...row, awaitingDailySubmission: awaitingDailySubmission(row) } : row;
}

function employeeDailySummary() {
  const checklist = photosOnly ? [employeePhotoTask] : [employeeTask, employeePhotoTask, handoff];
  if (newlyEligible) checklist.push(newlyEligibleTask);
  const alreadyUpdated = photosOnly ? [] : previouslyUpdatedTasks;
  const eligibleTaskCount = dailyReceipt?.eligibleTaskCount ?? checklist.length + alreadyUpdated.length;
  const updatedTaskCount = dailyReceipt?.updatedTaskCount ??
    alreadyUpdated.length + checklist.filter(({ id }) => employeeLatestUpdates.has(id)).length;
  return {
    localDate,
    nextRolloverAt,
    status: dailyReceipt ? 'SUBMITTED' : 'NOT_SUBMITTED',
    eligibleTaskCount,
    updatedTaskCount,
    pendingTaskCount: eligibleTaskCount - updatedTaskCount,
    canSubmit: !dailyReceipt && eligibleTaskCount === updatedTaskCount,
    receipt: dailyReceipt,
    latestUpdates: [...employeeLatestUpdates.values()],
  };
}

const archivedForwarderName = 'Archive Supervisor';
const assignmentEvents = new Map([
  [progressTask.id, [{
    id: 'progress-initial-assignment',
    action: 'INITIAL',
    actorId: 'supervisor-user',
    actorName: 'Dispatch Supervisor Account',
    occurredAt: recordedAt,
    departmentName: dispatch.name,
    previousAssignees: [],
    newAssignees: progressTask.assignedEmployees,
  }]],
  [adminTask.id, [{
    id: 'admin-handoff-replacement',
    action: 'CHANGED',
    actorId: 'supervisor-user',
    actorName: 'Dispatch Supervisor Account',
    occurredAt: recordedAt,
    departmentName: dispatch.name,
    previousAssignees: [
      { id: ordinary.id, name: ordinary.name },
      { id: supervisor.id, name: supervisor.name },
    ],
    newAssignees: adminTask.assignedEmployees,
  }]],
  [adminDone.id, [{
    id: 'admin-handoff-addition',
    action: 'CHANGED',
    actorId: 'archive-supervisor-user',
    actorName: archivedForwarderName,
    occurredAt: recordedAt,
    departmentName: dispatch.name,
    previousAssignees: [
      { id: ordinary.id, name: ordinary.name },
      { id: meera.id, name: meera.name },
    ],
    newAssignees: adminDone.assignedEmployees,
  }]],
]);
const progressHistory = new Map([
  [
    progressTask.id,
    [
      {
        id: 'earlier-progress',
        action: 'PROGRESS',
        note: 'Initial dispatch count.',
        employeeName: supervisor.name,
        recordedAt,
        departmentName: dispatch.name,
        hasPhoto: false,
      },
      {
        id: 'earlier-incomplete',
        action: 'INCOMPLETE',
        incompleteReason: 'Awaiting the last approved dispatch label.',
        employeeName: supervisor.name,
        recordedAt,
        departmentName: dispatch.name,
        hasPhoto: true,
      },
    ],
  ],
]);
const evidencePng =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=';
const replacementPng =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7ZcAAAAASUVORK5CYII=';
const candidate = ({ id, name }) => ({ employeeId: id, name });
const retryQuery = 'temporary';
const destinationConflict =
  'Forwarded assignees must belong to the destination department. Explicitly remove those outside the department before moving the task.';
const refreshedDeadline = '2031-01-02T12:30:00.000Z';
let role = adminHierarchyOnly || taskDeleteOnly || dashboardsOnly ? 'admin' : photosOnly || assignmentInboxOnly ? 'employee' : 'supervisor';
let singleSupervisorDepartment = false;
let rejectSearch = true;
let requireCandidateSearch = false;
let rejectEmployeeProgress = true;
let photoFailures = 2;

async function mockAdminHierarchy(path, method, body, scope) {
  assert.equal(role, 'admin');
  const items = adminCompanyReviews.get(scope);
  if (!items) return [403, { message: 'Select a company you manage or belong to.' }];
  if (temporaryReviewOnly) {
    const response = temporaryReviewResponse(items, role, path, method, body, evidencePng, hierarchyEvent);
    if (response) return response;
  }
  if (path === hierarchyPath && method === 'GET') {
    if (scope === company.id && adminPauseCompanyRead) {
      adminPauseCompanyRead = false;
      await adminCompanyRead.promise;
    }
    return [200, { items, retainedTasks: [], report: null,
      submittedSupervisorUpdates: scope === company.id ? [{
        id: 'submitted-retained-note', taskId: adminDone.id, assignmentId: 'retained-assignment',
        message: 'Retained Supervisor note from the submitted report.',
      }] : [],
    }];
  }
  if (method === 'GET') {
    const item = items.find(({ id }) => path === `${hierarchyPath}/items/${id}/photo`);
    return item?.hasPhoto ? [200, evidencePng, 'image/png'] : [404, { message: 'Review item not found.' }];
  }
  assert.equal(method, 'POST');
  assert.equal(scope, company.id);
  assert.match(body.requestKey, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);

  function reject(item, remark) {
    const stage = item.supervisorReportId === null ? 'EMPLOYEE_REWORK' : 'SUPERVISOR_REWORK';
    item.stage = stage;
    item.revision += 1;
    item.events.push(hierarchyEvent(item, 'ADMIN_REJECTED', 'ADMIN', remark));
    if (stage === 'SUPERVISOR_REWORK') item.events.push(hierarchyEvent(item, 'RETURNED_TO_SUPERVISOR', 'ADMIN', null));
    return item;
  }
  if (path === hierarchyPath + '/rejections') {
    if (body.itemId === adminForwardedReview.id) {
      assert.equal(body.revision, adminForwardedReview.revision);
      assert.equal(body.remark, adminIndividualRemark);
      return [200, { items: [reject(adminForwardedReview, body.remark)] }];
    }
    assert.deepEqual(body, {
      itemId: adminDirectReview.id, revision: adminDirectReview.revision,
      remark: adminIndividualRemark, requestKey: body.requestKey,
    });
    if (adminIndividualDenied) {
      adminIndividualDenied = false;
      return [403, { message: 'Your permission for this review could not be verified.' }];
    }
    return [200, { items: [reject(adminDirectReview, body.remark)] }];
  }
  assert.equal(path, `${hierarchyPath}/rejections/bulk`);
  assert.equal(body.items.length, 2);
  const byItem = new Map(body.items.map((target) => [target.itemId, target]));
  if (body.commonRemark !== undefined) {
    assert.equal(body.commonRemark, adminBulkCommonRemark);
    const pair = [adminForwardedReview, adminCommonReview];
    for (const item of pair) {
      assert.deepEqual(byItem.get(item.id), { itemId: item.id, revision: item.revision });
    }
    if (adminCommonFailure) {
      adminCommonFailure = false;
      return [503, { message: 'Bulk review unavailable. No selected updates were changed.' }];
    }
    return [200, { items: pair.map((item) => reject(item, body.commonRemark)) }];
  }
  const pair = [adminIndividualFirst, adminIndividualSecond];
  for (const item of pair) {
    assert.deepEqual(byItem.get(item.id), {
      itemId: item.id, revision: item.revision, remark: adminIndividualRemarks.get(item.id),
    });
  }
  if (adminIndividualBulkStale) {
    adminIndividualBulkStale = false;
    adminIndividualSecond.revision += 1;
    return [409, { message: 'This review item changed. Refresh and try again.' }];
  }
  return [200, { items: pair.map((item) => reject(item, adminIndividualRemarks.get(item.id))) }];
}

async function mockHierarchy(path, method, body, date) {
  if (!hierarchyOnly) {
    assert.equal(method, 'GET');
    assert.equal(path, hierarchyPath);
    return [200, { items: [], retainedTasks: [], report: null }];
  }
  const visible = role === 'supervisor'
    ? hierarchyItems.filter((item) => item.supervisorUserId === supervisor.id &&
      (item !== hierarchyMeera || hierarchyMeeraPublished) && (item !== hierarchyZoya || hierarchyZoyaPublished) &&
      (item !== hierarchyLegacyEvidence || hierarchyLegacyPublished))
    : hierarchyItems.filter(({ employeeUserId }) => employeeUserId === priya.id);
  if (temporaryReviewOnly) {
    const response = temporaryReviewResponse(visible, role, path, method, body, evidencePng, hierarchyEvent);
    if (response) return response;
  }
  if (path === hierarchyPath && method === 'GET') return [200, {
    items: date ? visible.filter(({ localDate }) => localDate === date) : visible,
    retainedTasks: role === 'supervisor' ? (hierarchyReport
      ? hierarchyPendingFollowUp ? [hierarchyLateSupervisorRetained] : []
      : [hierarchyRetained]) : [],
    report: role === 'supervisor' ? hierarchyReport : null,
    ...(role === 'supervisor' && hierarchyPendingFollowUp ? { reportFollowUpPending: true } : {}),
  }];
  if (method === 'GET' && path === `${hierarchyPath}/items/${hierarchyZoya.id}/photo`) {
    if (hierarchyPhotoFailures-- > 0) return [503, { message: 'Original photo temporarily unavailable.' }];
    return [200, evidencePng, 'image/png'];
  }
  if (method === 'GET' && path.startsWith(`${hierarchyPath}/events/`)) {
    const photoEvent = visible.flatMap(({ events }) => events)
      .find(({ id, hasPhoto }) => hasPhoto && path === `${hierarchyPath}/events/${id}/photo`);
    return photoEvent ? [200, evidencePng, 'image/png'] : [404, { message: 'Supervisor update photo unavailable.' }];
  }
  assert.equal(role, 'supervisor');
  assert.equal(method, 'POST');
  assert.match(body.requestKey, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  if (path === `${hierarchyPath}/updates`) {
    assert.ok(body.message?.trim());
    assert.equal(body.itemId, hierarchyZoya.id);
    assert.equal(body.revision, body.photo ? String(hierarchyZoya.revision) : hierarchyZoya.revision);
    hierarchyZoya.revision += 1;
    hierarchyZoya.events.push({
      ...hierarchyEvent(hierarchyZoya, 'SUPERVISOR_UPDATE', 'SUPERVISOR', body.message),
      actorName: supervisor.name, hasPhoto: Boolean(body.photo),
    });
    return [200, { items: [hierarchyZoya] }];
  }
  if (path === `${hierarchyPath}/rejections`) {
    assert.equal(body.itemId, hierarchyPriya.id);
    assert.equal(body.revision, hierarchyPriya.revision);
    assert.equal(body.remark, hierarchySupervisorRemark);
    assert.equal(hierarchyPriya.stage, 'SUPERVISOR_REVIEW');
    hierarchyPriya.revision += 1;
    hierarchyPriya.stage = 'EMPLOYEE_REWORK';
    hierarchyPriya.events.push(hierarchyEvent(hierarchyPriya, 'SUPERVISOR_REJECTED', 'SUPERVISOR', body.remark));
    return [200, { items: [hierarchyPriya] }];
  }
  assert.equal(path, `${hierarchyPath}/report`);
  assert.equal(body.localDate, hierarchyToday);
  await hierarchyReportRequest.promise;
  if (hierarchyReport && hierarchyPendingFollowUp) {
    assert.equal(hierarchyLateSupervisorRetained.hasProgressToday, true);
    hierarchyPendingFollowUp = false;
    hierarchyReport = { ...hierarchyReport, latestSubmittedAt: `${hierarchyToday}T07:00:00.000Z` };
    return [200, { report: hierarchyReport, items: [] }];
  }
  const reportId = 'supervisor-report-fixture';
  const approvedItems = visible.filter(({ active, stage }) => active && stage === 'SUPERVISOR_REVIEW');
  const decisions = approvedItems.map((item) => {
    item.stage = 'ADMIN_REVIEW';
    item.revision += 1;
    item.supervisorReportId = reportId;
    const approval = hierarchyEvent(item, 'SUPERVISOR_APPROVED', 'SUPERVISOR', null);
    item.events.push(approval);
    return approval;
  });
  hierarchyReport = {
    id: reportId, localDate: hierarchyToday, submittedAt: `${hierarchyToday}T05:00:00.000Z`,
    decisions,
  };
  return [200, { report: hierarchyReport, items: approvedItems }];
}

async function mock(url, method, body, scope) {
  const { pathname: path, searchParams: query } = url;
  if (path === '/api/dashboard/overview') return dashboard.response(role, scope, method);
  if (dashboardsOnly && path === '/api/task-recurrences') return [200, []];
  const rescheduleResponse = await reschedules?.mock(url, method, body, scope, role);
  if (rescheduleResponse) return rescheduleResponse;
  if (path === '/api/task-reschedule-notifications') return [200, { unread: 0, latestChangeId: null, previews: [] }];
  if (path === assignmentNotificationPath && method === 'GET') {
    const previews = assignmentInboxOnly && role === 'employee' ? mockAssignmentNotices : [];
    return [200, { unread: previews.length, previews }];
  }
  if (assignmentInboxOnly && path.startsWith(assignmentNotificationPath + '/') && method === 'PATCH') {
    const index = mockAssignmentNotices.findIndex(({ id, companyId }) =>
      path === `${assignmentNotificationPath}/${id}/read` && companyId === scope);
    assert.ok(index >= 0 && role === 'employee', 'Mark read is scoped to the recipient and company');
    const [{ id }] = mockAssignmentNotices.splice(index, 1);
    return [200, { id }];
  }
  const reportingResponse = reportingFixture?.mock(url, method, body, scope, role);
  if (reportingResponse) return reportingResponse;
  if (path === '/api/task-reporting-notifications') return [200, { unread: 0, latestChangeId: null, previews: [] }];
  if (path === '/api/auth/session') return [200, users[role]];
  if (path === '/api/companies') return [200, role === 'admin' ? [company, satelliteCompany] : [company]];
  if (path === '/api/dashboard')
    return [200, { companyId: company.id, departments: [], employees: [] }];
  if (path.endsWith('/organization')) {
    if (path === `/api/companies/${satelliteCompany.id}/organization`) {
      return [200, { ...organization, uncategorizedDepartments: [satelliteDispatch] }];
    }
    if (role === 'admin') return [200, { allowsSubcategories: true, subcategories: [dispatchShop, packingShop], uncategorizedDepartments: [] }];
    if (reportingOnly && role === 'employee') return [200, { allowsSubcategories: true, subcategories: [dispatchShop], uncategorizedDepartments: [packing] }];
    if (role === 'supervisor') return [200, {
      allowsSubcategories: true,
      subcategories: [dispatchShop],
      uncategorizedDepartments: singleSupervisorDepartment && query.get('scope') === 'tasks' ? [] : [packing],
    }];
    return [200, organization];
  }
  if (path === '/api/employees') return [200, scope === satelliteCompany.id ? [] : roster];
  if (path === '/api/temporary-employees' && (hierarchyOnly || adminHierarchyOnly || taskDeleteOnly || temporaryForwardOnly || reportingOnly || reschedulesOnly || dashboardsOnly)) return [200, []];
  if (path === '/api/tasks/assignees')
    return [
      200,
      (requireCandidateSearch
        ? [inactiveLogin, ...forwardingDirectory]
        : roster
      ).filter(
        (person) =>
          person.organizationAssignments[0].departmentId ===
          query.get('departmentId'),
      ),
    ];
  if (path.startsWith('/api/assistance/tasks/')) {
    const recipients = hierarchyOnly && role === 'supervisor' && path === retainedAssistancePath
      ? [{ id: users.admin.id, name: users.admin.name }] : [];
    return [200, { ...emptyPage, recipients, conversations: [] }];
  }
  if (path.startsWith('/api/assistance'))
    return [200, { unread: 0, previews: [] }];
  if (path === deletionNotificationPath && method === 'GET') {
    const previews = taskDeleteOnly ? mockDeletionNotices[role]
      : assignmentInboxOnly && role === 'employee' ? [supervisorDeletionNotice] : [];
    return [200, { unread: previews.length, previews }];
  }
  if (taskDeleteOnly && path.startsWith(deletionNotificationPath + '/') && method === 'PATCH') {
    const index = mockDeletionNotices[role].findIndex(({ id, companyId }) =>
      `${deletionNotificationPath}/${id}/read` === path && companyId === scope);
    assert.ok(index >= 0, 'Mark read targets the notified recipient and company');
    const [{ id }] = mockDeletionNotices[role].splice(index, 1);
    return [200, { id }];
  }
  if (path === '/api/meta')
    return [
      200,
      { roles: ['ADMIN', 'SUPERVISOR', 'EMPLOYEE'], taskTypes: ['SIMPLE'] },
    ];
  if (path === hierarchyPath || path.startsWith(`${hierarchyPath}/`)) {
    if (adminHierarchyOnly) return mockAdminHierarchy(path, method, body, scope);
    assert.ok(scope === company.id || (role === 'admin' && scope === satelliteCompany.id));
    return mockHierarchy(path, method, body, query.get('date'));
  }
  if (path === dailyUpdatePath && method === 'GET') {
    assert.equal(role, 'employee');
    assert.equal(scope, company.id);
    return [200, hierarchyOnly ? hierarchyEmployeeDailySummary() : employeeDailySummary()];
  }
  if (path === '/api/tasks/report-people') return [200, []];
  if (path === dailySubmitPath && method === 'POST') {
    assert.equal(role, 'employee');
    assert.equal(scope, company.id);
    if (hierarchyOnly) {
      assert.deepEqual(body, { localDate: hierarchyToday });
      const summary = hierarchyEmployeeDailySummary();
      assert.equal(summary.canSubmit, true);
      if (hierarchyReworkConflict) {
        hierarchyReworkConflict = false;
        return [409, { message: 'Rework could not be submitted. Try again.' }];
      }
      const late = summary.lateForwardedTaskIds?.includes(hierarchyLateForwardedTask.id);
      const row = late ? hierarchyLateForwardedTask : hierarchyReviewTask;
      const fresh = hierarchyLatest.get(row.id);
      assert.equal(fresh.status, 'COMPLETED');
      const replacement = hierarchyItem(row, priya, late ? 'f' : 'd', {
        note: fresh.note, progressUpdateId: fresh.updateId, progressKind: fresh.status, recordedAt: fresh.recordedAt,
      });
      replacement.events.push({ ...hierarchyEvent(replacement, 'EMPLOYEE_UPDATE_RECEIVED', 'EMPLOYEE', null),
        occurredAt: `${hierarchyToday}${late ? 'T05:45:00.000Z' : 'T04:45:00.000Z'}` });
      hierarchyItems.push(replacement);
      if (late) hierarchyLateForwardedPublished = true;
      else hierarchyReworkPublished = true;
      return [200, hierarchyEmployeeDailySummary()];
    }
    assert.deepEqual(body, { localDate });
    const summary = employeeDailySummary();
    if (summary.receipt) return [200, summary];
    assert.equal(summary.canSubmit, true);
    if (!newlyEligible) {
      newlyEligible = true;
      return [409, { message: 'Update every eligible task before submitting.', ...employeeDailySummary() }];
    }
    dailyReceipt = {
      localDate,
      submittedAt: '2030-12-28T13:30:00.000Z',
      eligibleTaskCount: summary.eligibleTaskCount,
      updatedTaskCount: summary.updatedTaskCount,
      eligibleTaskIds: [employeeTask, employeePhotoTask, handoff, newlyEligibleTask, ...previouslyUpdatedTasks]
        .map(({ id }) => id),
    };
    return [200, employeeDailySummary()];
  }
  if (path === '/api/tasks' && method === 'POST')
    return [201, body.items
      ? { ids: body.items.map((_, index) => `new-task-${index}`) }
      : task('new-task', body.title, [ordinary], { isImportant: body.isImportant })];
  const taskRows = temporaryForwardOnly ? [temporaryForwardTask] : taskDeleteOnly
    ? taskDeletionRows[role].filter(({ id }) => !deletedFixtureIds.has(id))
    : hierarchyOnly && role === 'employee'
    ? [hierarchyReviewTask, hierarchyAdminTask, hierarchyFinishedTask, employeeDone,
      ...(hierarchyLateForwarded ? [hierarchyLateForwardedTask] : [])]
    : hierarchyOnly && role === 'supervisor'
      ? [hierarchyReviewTask, hierarchyRetainedTask, hierarchyForwardedTask, hierarchyTemporaryTask,
        hierarchyLegacyForwardedTask, hierarchyEmptyForwardedTask,
        ...(hierarchyPendingFollowUp || hierarchyReport?.latestSubmittedAt ? [hierarchyLateSupervisorTask] : [])]
      : role === 'employee' && !photosOnly
        ? [...visibleTasks.employee, newlyEligibleTask, ...(dailyReceipt ? [postSubmitTask] : []), ...previouslyUpdatedTasks]
        : adminHierarchyOnly && role === 'admin' ? [...visibleTasks.admin, adminIndividualTask] : visibleTasks[role];
  if (path === '/api/tasks') {
    const employeeTab = query.get('employeeTab');
    if (employeeTab !== null) {
      assert.equal(role, 'employee');
      assert.ok(['active', 'done'].includes(employeeTab));
      assert.ok(!query.has('openOnly') && !query.has('status'));
    }
    const filteredRows = taskRows.filter(
      (row) => {
        const { title, status, assignedEmployeeIds, forwardedByMe, companyId, dueDate } = row;
        const done = status === 'COMPLETED';
        const matchesView = employeeTab === null
          ? (!query.has('openOnly') || !done) && (!query.has('status') || status === query.get('status'))
          : (employeeTab === 'done') === (done && !awaitingDailySubmission(row)) && !row.hierarchyCompleted;
        return matchesView && (role !== 'admin' || scope === companyId) && title
          .toLowerCase()
          .includes((query.get('search') || '').toLowerCase()) &&
          (!query.has('dueDate') || dueDate?.startsWith(query.get('dueDate'))) &&
          (!query.has('datePeriod') || dueDate?.startsWith(query.get('datePeriod'))) &&
          (!query.has('work') ||
            (query.get('work') === 'mine') === (
              assignedEmployeeIds.includes(users[role].id) || forwardedByMe === true
            ));
      },
    );
    const rows = filteredRows.map((row) => {
      if (employeeTab !== null || role === 'supervisor') return taskResponse(row);
      if (role !== 'admin') return row;
      const item = { ...row };
      delete item.forwardedAssignments;
      return item;
    });
    if (!query.has('page')) return [200, rows];
    const page = Number(query.get('page'));
    const perPage = Number(query.get('perPage'));
    return [
      200,
      {
        items: rows.slice((page - 1) * perPage, page * perPage),
        page,
        perPage,
        total: rows.length,
      },
    ];
  }
  const [, id, route] = /^\/api\/tasks\/([^/]+)(?:\/(.+))?$/.exec(path) || [];
  const selected = taskRows.find((row) => row.id === id && (role !== 'admin' || scope === row.companyId));
  if (!selected) return [404, { message: 'Mock task unavailable.' }];
  if (taskDeleteOnly && method === 'DELETE' && !route) {
    assert.ok(role === 'admin' || role === 'supervisor');
    assert.equal(selected.canDelete, true);
    assert.equal(scope, selected.companyId);
    assert.equal(body, undefined);
    if (selected === deletableAdminTask && failAdminDelete) {
      failAdminDelete = false;
      return [503, { message: deleteTemporaryFailure }];
    }
    deletedFixtureIds.add(selected.id);
    if (selected === deletableForwardedTask) mockDeletionNotices.employee.push(supervisorDeletionNotice);
    return [204, undefined];
  }
  if (route === 'updates') {
    const items = progressHistory.get(id) || [];
    return [200, { ...emptyPage, items, total: items.length }];
  }
  if (id === progressTask.id && route === 'updates/earlier-incomplete/photo' && method === 'GET') {
    return [200, evidencePng, 'image/png'];
  }
  if (selected === temporaryForwardTask && method === 'GET' &&
      temporaryForwardRecipient.latestProgress?.hasPhoto &&
      route === `updates/${temporaryForwardRecipient.latestProgress.updateId}/photo`) {
    assert.equal(scope, company.id);
    return [200, evidencePng, 'image/png'];
  }
  if (id === employeePhotoTask.id && method === 'GET') {
    const [, updateId] = /^updates\/([^/]+)\/photo$/.exec(route ?? '') || [];
    const update = updateId && progressHistory.get(id)?.find((item) => item.id === updateId);
    if (update?.hasPhoto) return [200, evidencePng, 'image/png'];
  }
  if (route === 'assignment-history') {
    const events = assignmentEvents.get(id) || [];
    const perPage = Number(query.get('perPage') || 25);
    const page = Math.min(Number(query.get('page') || 1), Math.max(1, Math.ceil(events.length / perPage)));
    return [200, {
      items: events.slice((page - 1) * perPage, page * perPage),
      page,
      perPage,
      total: events.length,
      hasMore: page * perPage < events.length,
    }];
  }
  const temporaryAssignment = selected.temporaryEmployees?.find(({ assignmentId }) => route === `temporary-assignments/${assignmentId}/progress`);
  if (temporaryAssignment && method === 'POST') {
    assert.equal(role, 'supervisor');
    assert.equal(scope, company.id);
    assert.ok(body.note?.trim());
    assert.ok(['PROGRESS', 'COMPLETED'].includes(body.action));
    assert.match(body.requestKey, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
    temporaryAssignment.latestProgress = {
      updateId: body.requestKey, note: body.note, status: body.action,
      recordedAt: new Date().toISOString(), hasPhoto: Boolean(body.photo),
    };
    if (body.action === 'COMPLETED') {
      temporaryAssignment.status = 'COMPLETED';
      temporaryAssignment.canRecordProgress = false;
      selected.status = 'COMPLETED';
    }
    return [201, taskResponse(selected)];
  }
  if (route === 'progress' && method === 'POST') {
    const { action, note, photo, quantityDone } = body;
    assert.ok(['PROGRESS', 'COMPLETED'].includes(action), action);
    if (!selected.assignedEmployeeIds.includes(users[role].id))
      return [403, { message: 'Only an assignee can update task progress.' }];
    if (role === 'employee') {
      assert.ok(note && note === note.trim() && note.length <= 2000);
      if (hierarchyOnly) {
        if (hierarchyEmployeeDay === 0) {
          const late = id === hierarchyLateForwardedTask.id;
          if (late) assert.ok(hierarchyLateForwarded && !hierarchyLateForwardedPublished);
          else {
            assert.equal(id, hierarchyPriya.taskId);
            assert.equal(hierarchyPriya.stage, 'EMPLOYEE_REWORK');
            assert.ok(!hierarchyReworkPublished);
          }
          selected.status = action === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS';
          hierarchyLatest.set(id, {
            taskId: id, updateId: `${id}-${action}`, note, status: action,
            recordedAt: `${hierarchyToday}${late ? 'T05' : 'T04'}:${action === 'COMPLETED' ? '35' : '30'}:00.000Z`,
            hasPhoto: false, photoWebViewLink: null,
          });
          return [201, taskResponse(selected)];
        }
        assert.equal(id, hierarchyAdminTask.id);
        assert.equal(action, 'PROGRESS');
        assert.equal(hierarchyEmployeeDay, 1);
        hierarchyFreshUpdates += 1;
        hierarchyLatest.set(id, {
          taskId: id, updateId: 'hierarchy-fresh-progress', note, status: action,
          recordedAt: `${hierarchyDate(1)}T03:00:00.000Z`, hasPhoto: false, photoWebViewLink: null,
        });
        return [201, taskResponse(selected)];
      }
      if (dailyReceipt) return [409, { message: 'Today’s task updates have already been submitted.' }];
    }
    if (selected.status !== 'IN_PROGRESS' && !(role === 'employee' && awaitingDailySubmission(selected)))
      return [409, { message: 'This assignment is no longer in progress.' }];
    if (action === 'PROGRESS' && !note?.trim() && quantityDone == null)
      return [400, { message: 'Invalid progress details.' }];
    if (id === employeeTask.id && action === 'PROGRESS' && rejectEmployeeProgress) {
      rejectEmployeeProgress = false;
      await firstEmployeeProgress.promise;
      return [503, { message: 'Temporary progress submission failure.' }];
    }
    if (id === employeePhotoTask.id && action === 'PROGRESS' && photoFailures > 0) {
      photoFailures--;
      return [503, { message: 'Photo upload unavailable. Try again.' }];
    }
    if (action === 'COMPLETED' || role === 'employee') {
      selected.status = action === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS';
      if (id === handoff.id) handoff.status = selected.status;
    }
    const history = progressHistory.get(id) || [];
    const isRetainedProgress = hierarchyOnly && role === 'supervisor' && id === hierarchyRetainedTask.id;
    const updateId = `progress-${history.length + 1}`;
    const event = {
      id: updateId,
      action,
      note,
      hasPhoto: Boolean(photo),
      photoWebViewLink: photo ? `https://drive.google.com/open?id=fixture-${id}-${updateId}` : null,
      employeeName: users[role].name,
      departmentName: selected.departmentName,
      recordedAt: new Date(Date.parse(isRetainedProgress ? `${hierarchyToday}T04:10:00.000Z` : recordedAt) + history.length * 60_000).toISOString(),
    };
    progressHistory.set(id, [event, ...history]);
    if (isRetainedProgress) hierarchyRetained.hasProgressToday = true;
    if (id === hierarchyLateSupervisorTask.id) hierarchyLateSupervisorRetained.hasProgressToday = true;
    if (role === 'employee') {
      employeeLatestUpdates.set(id, {
        taskId: id,
        updateId: event.id,
        note,
        status: action,
        recordedAt: event.recordedAt,
        hasPhoto: event.hasPhoto,
        photoWebViewLink: event.photoWebViewLink,
      });
    }
    return [201, taskResponse(selected)];
  }
  if (route === 'report-collectors' && temporaryForwardOnly) return [200, { items: [candidate(priya)], hasMore: false }];
  if (route === 'forward-candidates') {
    const name = query.get('q') ?? '';
    if (query.get('assignmentType') === 'TEMPORARY') {
      assert.equal(role, 'supervisor');
      assert.equal(scope, company.id);
      const recipientMatches = temporaryForwardOnly && selected === temporaryForwardTask &&
        selected.canForward && temporaryForwardRecipient.name.toLowerCase().includes(name.toLowerCase());
      return [200, { items: recipientMatches ? [{ temporaryEmployeeId: temporaryForwardRecipient.id, name: temporaryForwardRecipient.name }] : [], hasMore: false }];
    }
    if (temporaryForwardOnly && selected === temporaryForwardTask) {
      const recipientMatches = selected.canForward && ordinary.name.toLowerCase().includes(name.toLowerCase());
      return [200, { items: recipientMatches ? [candidate(ordinary)] : [], hasMore: false }];
    }
    if (requireCandidateSearch && !name.trim()) {
      return [
        400,
        { message: 'Check the required text fields and length limits.' },
      ];
    }
    if (name === 'slow') {
      await slowSearch.promise;
      return [200, { items: [candidate(stale)], hasMore: false }];
    }
    if (name === retryQuery && rejectSearch) {
      rejectSearch = false;
      return [503, { message: 'Temporary candidate lookup failure.' }];
    }
    const people =
      name === retryQuery
        ? [zoya]
        : forwardingDirectory.filter(
            (person) =>
              person.roles.includes('EMPLOYEE') &&
              person.organizationAssignments[0].departmentId ===
                selected.departmentId &&
              person.name.toLowerCase().includes(name.toLowerCase()),
          );
    const available = people
      .filter(({ id }) => !selected.assignedEmployeeIds.includes(id))
      .sort((left, right) => left.name.localeCompare(right.name));
    const first = (Number(query.get('page') ?? 1) - 1) * 20;
    return [
      200,
      {
        items: available.slice(first, first + 20).map(candidate),
        hasMore: available.length > first + 20,
      },
    ];
  }
  if (route === 'forward' && method === 'POST') {
    if (temporaryForwardOnly && selected === temporaryForwardTask) {
      assert.equal(role, 'supervisor');
      assert.equal(scope, company.id);
      assert.deepEqual(body, { temporaryEmployeeId: temporaryForwardRecipient.id, collectorEmployeeId: null });
      assert.equal(selected.canForward, true);
      Object.assign(selected, {
        assignedEmployeeIds: [], assignedEmployees: [],
        canForward: false, forwardedByMe: true, isForwarded: true, forwardedAssignments: [],
        temporaryEmployeeIds: [temporaryForwardRecipient.id], temporaryEmployees: [temporaryForwardRecipient],
        forwardedTemporaryAssignments: [{
          assignmentId: temporaryForwardRecipient.assignmentId, temporaryEmployeeId: temporaryForwardRecipient.id,
          name: temporaryForwardRecipient.name,
        }],
      });
      return [200, { task: selected, added: true }];
    }
    if (body.employeeId === zoya.id)
      return [409, { message: 'Completed tasks cannot be forwarded.' }];
    if (body.employeeId === priya.id) await firstWrite.promise;
    const person = forwardingDirectory.find(({ id }) => id === body.employeeId);
    const added =
      person.id !== stale.id &&
      !selected.assignedEmployeeIds.includes(person.id);
    if (added) {
      const previousAssignees = selected.assignedEmployees.toSorted((left, right) => left.name.localeCompare(right.name));
      selected.assignedEmployeeIds = selected.assignedEmployeeIds.filter((id) => id !== supervisor.id).concat(person.id);
      selected.assignedEmployees = selected.assignedEmployees.filter(({ id }) => id !== supervisor.id).concat({ id: person.id, name: person.name });
      assignmentEvents.set(id, [{
        id: id + '-handoff-change',
        action: 'CHANGED',
        actorId: 'supervisor-user',
        actorName: supervisor.name,
        occurredAt: recordedAt,
        departmentName: selected.departmentName,
        previousAssignees,
        newAssignees: selected.assignedEmployees.toSorted((left, right) => left.name.localeCompare(right.name)),
      }]);
      selected.status = 'IN_PROGRESS';
      selected.canForward = false;
      selected.forwardedByMe = true;
      selected.forwardedAssignments = [{ assignmentId: `${id}-forwarded`, employeeId: person.id, name: person.name }];
      if (id === handoff.id && person.id === priya.id) {
        visibleTasks.employee.push(task(handoff.id, handoff.title, [priya]));
      }
    }
    return [200, { task: selected, added }];
  }
  if (method === 'PATCH') {
    const kept = (selected.forwardedAssignments || []).filter(
      ({ assignmentId }) =>
        !body.removeForwardedAssignmentIds?.includes(assignmentId),
    );
    if (body.departmentId === packing.id && kept.length) {
      selected.dueDate = refreshedDeadline;
      return [409, { message: destinationConflict }];
    }
    Object.assign(selected, {
      title: body.title,
      description: body.description,
      departmentId: body.departmentId,
      ...(Object.hasOwn(body, 'isImportant') ? { isImportant: body.isImportant } : {}),
      assignedEmployeeIds: [
        ...body.assignedEmployeeIds,
        ...kept.map(({ employeeId }) => employeeId),
      ],
    });
    if (selected.forwardedAssignments) {
      selected.forwardedAssignments = kept;
      selected.isForwarded = kept.length > 0;
    }
  }
  return [200, taskResponse(selected)];
}

scenarios: try {
  let tabs;
  for (
    let attempt = 0;
    attempt < 40 && !tabs && browser.exitCode === null;
    attempt++
  ) {
    try {
      const [port] = (
        await readFile(join(profile, 'DevToolsActivePort'), 'utf8')
      ).split('\n');
      tabs = await (
        await fetch('http://127.0.0.1:' + port + '/json/list')
      ).json();
    } catch {
      await sleep(250);
    }
  }
  assert.ok(tabs, diagnostics);
  socket = new WebSocket(
    tabs.find(({ type }) => type === 'page').webSocketDebuggerUrl,
  );
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const pending = new Map();
  let sequence = 0;
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  socket.addEventListener('close', () => {
    for (const { reject } of pending.values())
      reject(new Error(diagnostics || 'Browser socket closed.'));
    pending.clear();
  });
  socket.addEventListener('message', async ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const call = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) call.reject(new Error(message.error.message));
      else call.resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const { exception, text, url, lineNumber } = message.params.exceptionDetails;
      errors.push([exception?.description || text, url, lineNumber].filter((part) => part != null).join(' '));
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      const diagnostic = message.params.args.map((argument) => argument.value ?? argument.description).join(' ');
      if (/same key|unique "key" prop|hydration (?:failed|mismatch)/i.test(diagnostic)) errors.push(diagnostic);
    }
    if (message.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = message.params;
    const url = new URL(request.url);
    try {
      if (!url.pathname.startsWith('/api/')) {
        return url.origin === origin
          ? await send('Fetch.continueRequest', { requestId })
          : await send('Fetch.failRequest', {
              requestId,
              errorReason: 'BlockedByClient',
            });
      }
      const headers = Object.fromEntries(
        Object.entries(request.headers).map(([name, value]) => [
          name.toLowerCase(),
          value,
        ]),
      );
      if ((adminHierarchyOnly || hierarchyOnly) && /^\/api\/tasks\/hierarchy\/(?:items|events)\/[^/]+\/photo$/.test(url.pathname)) {
        assert.equal(headers.authorization, 'Bearer mock-' + role);
      }
      const requestContentType = headers['content-type'];
      if (reschedulesOnly && request.method !== 'OPTIONS' && /reschedule/.test(url.pathname)) {
        assert.equal(headers.authorization, 'Bearer mock-' + role);
      }
      let body;
      if (requestContentType?.startsWith('multipart/form-data')) {
        assert.match(requestContentType, /^multipart\/form-data;\s*boundary=\S+$/);
        const { result } = await send('Runtime.evaluate', {
          expression: 'window.tmsMultipartProgress.shift()',
          returnByValue: true,
        });
        assert.equal(result.value?.path, url.pathname);
        assert.equal(result.value?.manualContentType, false);
        body = Object.fromEntries(result.value.fields);
      } else if (request.postData) {
        body = JSON.parse(request.postData);
      }
      const call = {
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        method: request.method,
        body,
        contentType: requestContentType,
        scope: headers['x-company-id'],
        finished: false,
      };
      requests.push(call);
      try {
        if (!hierarchyOnly && call.path === dailySubmitPath && call.method === 'POST' && rejectDailyTransport) {
          rejectDailyTransport = false;
          await firstDailySubmit.promise;
          await send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
          return;
        }
        const [responseCode, value, contentType = 'application/json'] =
          request.method === 'OPTIONS'
            ? [204, undefined]
            : await mock(url, request.method, body, call.scope);
        await send('Fetch.fulfillRequest', {
          requestId,
          responseCode,
          responseHeaders: [
            { name: 'content-type', value: contentType },
            { name: 'Access-Control-Allow-Origin', value: '*' },
            {
              name: 'Access-Control-Allow-Methods',
              value: 'GET, POST, PATCH, DELETE, OPTIONS',
            },
            {
              name: 'Access-Control-Allow-Headers',
              value: 'authorization, content-type, x-company-id',
            },
          ],
          body: contentType === 'image/png'
            ? value
            : value === undefined ? '' : Buffer.from(JSON.stringify(value)).toString('base64'),
        });
      } finally {
        call.finished = true;
      }
    } catch (error) {
      if (
        !/Invalid InterceptionId|Invalid requestId|target closed/i.test(
          error.message,
        )
      )
        errors.push(error.stack);
    }
  });
  const json = JSON.stringify;
  async function evaluate(expression, userGesture = false) {
    const result = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      userGesture,
    });
    assert.ok(
      !result.exceptionDetails,
      result.exceptionDetails?.exception?.description || expression,
    );
    return result.result.value;
  }
  async function until(check, label) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await check()) return;
      await sleep(150);
    }
    const browserState = await evaluate(`({
      page: (document.body?.innerText || '').slice(0, 900),
      dialog: document.querySelector('dialog[open]')?.innerText,
      focus: document.activeElement?.outerHTML.slice(0, 250),
    })`).catch(() => undefined);
    assert.fail(
      `Timed out: ${label}\nBrowser: ${JSON.stringify(browserState)}\nRequests: ${JSON.stringify(requests.slice(-8))}\n${errors.slice(-2).join('\n')}`,
    );
  }
  const wait = (expression) =>
    until(() => evaluate(expression).catch(() => false), expression);
  const viewport = (width, mobile = width < 600) =>
    send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 800,
      deviceScaleFactor: 1,
      mobile,
    });
  const navigate = (path) => send('Page.navigate', { url: origin + path });
  const select = (selector) => `document.querySelector(${json(selector)})`;
  const click = (element) => evaluate(`(${element}).click()`);
  const buttonText = (container, label) =>
    `Array.from((${container}).querySelectorAll('button')).find((button) => (button.textContent || '').trim() === ${json(label)})`;
  const field = (label, tag = 'input') =>
    `(() => {
      const fieldLabel = Array.from(document.querySelectorAll('label')).find((item) => item.textContent.trim().startsWith(${json(label)}));
      return fieldLabel?.querySelector(${json(tag)}) || (fieldLabel?.control?.matches(${json(tag)}) ? fieldLabel.control : null);
    })()`;
  const enterValue = (element, value) =>
    evaluate(`(() => {
    const field = ${element};
    field.focus();
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, ${json(value)});
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  })()`);
  async function tap(element, userGesture = false) {
    await evaluate(`(() => {
      const target = ${element};
      target.scrollIntoView({ block: 'center', behavior: 'instant' });
      target.click();
    })()`, userGesture);
  }
  async function screenshot(name) {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(profile, name + '.png'), Buffer.from(data, 'base64'));
  }
  const bodyText = (value) =>
    `document.body.innerText.includes(${json(value)})`;
  const workspace = select('main');
  const tab = (label) =>
    `Array.from(document.querySelectorAll('[role="tab"]')).find((button) => button.textContent.trim() === ${json(label)})`;
  const activeTab = tab('Active Tasks');
  const doneTab = tab('Done Tasks');
  const noComments = `!Array.from(document.querySelectorAll('h2, h3, button'))
    .some((element) => /^(Comments|Post comment)$/.test(element.textContent.trim()))`;
  const commentRequests = () => requests.filter(({ path }) => /^\/api\/tasks\/[^/]+\/comments$/.test(path));
  const containsForwarding = (element) => `/forwarded/i.test((${element})?.innerText || '')`;
  const mobileWidthFits = 'document.documentElement.scrollWidth <= innerWidth';
  const forwardButton = (row) =>
    select(`button[aria-label="Forward ${row.title}"]`);
  const listRow = (row) =>
    `Array.from(document.querySelectorAll('ul[aria-label="Tasks"] > li')).find((node) => node.querySelector('h2')?.textContent.trim().startsWith(${json(row.title)}))`;
  const rowControl = (row, selector) =>
    `(${listRow(row)})?.querySelector(${json(selector)})`;
  const supervisorActions = (row) => rowControl(row, '[role="group"][aria-label="Actions"]');
  const actionsHeading = select('[class*="taskColumnHead"] > span:last-child');
  const mobileSupervisorStack = (row, expectedTitles) => `(() => {
    const task = ${listRow(row)};
    const stack = task?.querySelector('[class*="taskSerial"]');
    const serial = stack?.querySelector('[class*="taskNumber"]')?.getBoundingClientRect();
    const actions = Array.from(task?.querySelectorAll('button[title="Assistance"], a[title="Open task"], a[title="Edit task"]') ?? []);
    if (!serial || JSON.stringify(actions.map((action) => action.title)) !== ${json(JSON.stringify(expectedTitles))}) return false;
    const center = serial.left + serial.width / 2;
    const boxes = actions.map((action) => action.getBoundingClientRect());
    return actions.every((action, index) => {
      const box = boxes[index];
      const previous = index === 0 ? serial : boxes[index - 1];
      const icon = action.querySelector('svg')?.getBoundingClientRect();
      const style = getComputedStyle(action);
      return stack.contains(action) && action.innerText.trim() === '' &&
        Math.abs(box.width - 44) <= 1 && Math.abs(box.height - 32) <= 1 &&
        Math.abs(box.left + box.width / 2 - center) <= 1 && Math.abs(box.top - previous.bottom) <= 1 &&
        Math.abs(icon?.width - 16) <= 1 && Math.abs(icon?.height - 16) <= 1 &&
        [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft].every((padding) => padding === '0px');
    }) && ${mobileWidthFits};
  })()`;
  const forwardAtTaskEdge = (row, control = forwardButton(row)) => `(() => {
    const cell = ${rowControl(row, '[class*="taskTitle"]')};
    const title = ${rowControl(row, 'h2 a')};
    const button = ${control};
    if (!cell?.contains(button) || !title || (${supervisorActions(row)})?.contains(button)) return false;
    const cellBox = cell.getBoundingClientRect();
    const iconBox = button.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(title);
    return iconBox.width >= 44 && iconBox.height >= 44 && Math.abs(iconBox.right - cellBox.right) <= 1 &&
      Math.abs(iconBox.top - cellBox.top) <= 1 &&
      Array.from(text.getClientRects()).every((line) => line.right <= iconBox.left + 1) && ${mobileWidthFits};
  })()`;
  async function assertWrappingForwardTitle(row) {
    assert.ok(await evaluate(forwardAtTaskEdge(row)), 'Forward sits at the top-right edge of its Task cell');
    assert.ok(await evaluate(`(() => {
      const heading = ${rowControl(row, 'h2')};
      const title = (${rowControl(row, 'h2 a')}).firstChild;
      const original = title.data;
      const originalHeight = heading.getBoundingClientRect().height;
      try {
        title.data = original + ' ' + 'CourierManifestReference'.repeat(16);
        return heading.getBoundingClientRect().height > originalHeight && ${forwardAtTaskEdge(row)};
      } finally {
        title.data = original;
      }
    })()`), 'A wrapped title leaves Forward at the same Task cell edge without overlapping it');
  }
  const dailySubmit = buttonText('document', 'Submit');
  const dailyRequests = () => requests.filter(({ path, method }) => path === dailyUpdatePath && method === 'GET');
  const dailySubmitRequests = () => requests.filter(({ path, method }) => path === dailySubmitPath && method === 'POST');
  const dailyCount = (value) => `Array.from(document.querySelectorAll('span[role="status"]'))
    .some((status) => status.innerText.trim() === ${json(`Updated Today: ${value}`)})`;
  async function assertLatestEmployeeUpdate(row, mobile = false) {
    const latest = employeeLatestUpdates.get(row.id);
    const group = rowControl(row, '[role="group"][aria-label="Latest update"]');
    const photo = rowControl(row, '[aria-label="Open update photo for ' + row.title + ' in new tab"]');
    const status = latest.status === 'PROGRESS' ? 'Working' : 'Done';
    await wait(`(${group})?.getClientRects().length > 0 &&
      (${group}).classList.contains(${json(latest.status === 'COMPLETED' ? 'bg-[var(--workspace-accent-soft)]' : 'bg-sky-100')}) &&
      (${group}).innerText.includes(${json(status)}) && (${group}).innerText.includes(${json(latest.note)}) &&
      (${group}).querySelector('time[datetime="${latest.recordedAt}"]')?.textContent === '28 Dec 2030' &&
      ${latest.hasPhoto
        ? `(${photo})?.getAttribute('href') === ${json(latest.photoWebViewLink)} && (${photo}).target === '_blank'`
        : `!(${group}).querySelector('a')`}`);
    if (mobile) {
      const working = updateButton(row, 'working');
      await wait(`(!(${working}) || (${group}).getBoundingClientRect().bottom <= (${working}).getBoundingClientRect().top) && ${mobileWidthFits}`);
    } else {
      await wait(`Math.abs((${group}).querySelector('time').getBoundingClientRect().top -
        (${group}).querySelector('span[title]').getBoundingClientRect().top) <= 1`);
    }
  }
  async function assertDailyControlsNearFilters(mobile) {
    const filter = mobile ? buttonText('document', 'View filters') : select('select[aria-label="Department"]');
    await wait(`(() => {
      const button = ${dailySubmit};
      const anchor = ${filter};
      if (!button || !anchor) return false;
      const bounds = button.getBoundingClientRect();
      const filterBounds = anchor.getBoundingClientRect();
      return anchor.closest('[class*="filterBar"]')?.contains(button) && bounds.height >= 44 &&
        getComputedStyle(button).borderTopLeftRadius === '60%' &&
        (${mobile ? 'bounds.top >= filterBounds.bottom' : 'bounds.top >= filterBounds.bottom || bounds.left >= filterBounds.right'});
    })()`);
  }
  const taskStatusBadge = (row, status = row.status) => rowControl(row, `[data-status="${status}"]`);
  const noInProgressBadge = (row) => `!(${taskStatusBadge(row, 'IN_PROGRESS')})`;
  const importanceBadge = (row) => rowControl(row, '[class*="taskImportant"]');
  const expectedImportance = (row) => row.isImportant === true
    ? `(${importanceBadge(row)})?.textContent.trim() === 'Important'`
    : `!(${importanceBadge(row)})`;
  const openTask = (row) => rowControl(row, 'a[title="Open task"]');
  const updateButton = (row, option) =>
    buttonText(listRow(row), option === 'done' ? 'Done' : 'Working');
  const updateForm = (row, option) => rowControl(row, `form[data-option="${option}"]`);
  const updateNote = (row, option) => `(${updateForm(row, option)})?.querySelector('textarea')`;
  const saveUpdate = (row, label = 'Save update') =>
    rowControl(row, `button[aria-label="${label}"]`);
  const closeUpdate = (row) => rowControl(row, 'button[aria-label="Close update"]');
  const assistance = (row) => rowControl(row, `button[aria-label="Assistance for ${row.title}"]`);
  const actionGroup = (row) => rowControl(row, `[role="group"][aria-label="Quick update for ${row.title}"]`);
  const updateCell = (row) => rowControl(row, '[role="group"][aria-label="Update"]');
  const temporaryNameCentered = (row, name) => `(() => {
    const cell = ${updateCell(row)};
    const label = Array.from(cell?.querySelectorAll('[data-update-assignee]') ?? [])
      .find((item) => item.innerText.replace(/\\s+/g, ' ').trim() === ${json(name + ' Temporary')});
    if (!label) return false;
    const contents = document.createRange();
    contents.selectNodeContents(label);
    const text = contents.getBoundingClientRect();
    const column = cell.getBoundingClientRect();
    return text.width > 0 && Math.abs((text.left + text.right - column.left - column.right) / 2) <= 2;
  })()`;
  const forwardedRecipientLabel = (row, name) =>
    `(${updateCell(row)})?.innerText.replace(/\\s+/g, ' ').trim() === ${json(name)}`;
  const activeEmployeeQuickChoices = (row) => `(${updateButton(row, 'done')})?.disabled === false &&
    (${updateButton(row, 'working')})?.disabled === false && !(${taskStatusBadge(row, 'COMPLETED')})`;
  const completedWithoutActions = (row) => `!!(${taskStatusBadge(row, 'COMPLETED')}) && !(${actionGroup(row)})`;
  const boxWithin = (container, element) => evaluate(`(() => {
    const card = (${container}).getBoundingClientRect();
    const bounds = (${element}).getBoundingClientRect();
    return [bounds.left - card.left, bounds.top - card.top, bounds.width, bounds.height];
  })()`);
  const cardBox = (row, element) => boxWithin(listRow(row), element);
  const sameRow = (...boxes) =>
    Math.max(...boxes.map(([, top]) => top)) <
    Math.min(...boxes.map(([, top, , height]) => top + height));
  async function assertDetailActionLayout(row, label, mobile = false) {
    const link = rowControl(row, 'a[title="' + label + '"]');
    const title = rowControl(row, 'h2 a');
    const container = mobile ? rowControl(row, '[class*="taskSerial"]') : supervisorActions(row);
    assert.ok(await evaluate('(' + container + ')?.contains(' + link + ') && ' +
      '(' + link + ')?.getClientRects().length > 0 && (' + link + ').innerText.trim() === "" && ' +
      '(' + link + ').getAttribute("aria-label") === ' + json(label) + ' && ' +
      '(' + link + ').getAttribute("href") === (' + title + ').getAttribute("href")'),
    label + ' is an accessible task icon in the expected column');
  }

  async function assertAdminTaskCard(row, action, mobile, forwarder) {
    const metadata = rowControl(row, '[class*="supervisorTaskMeta"]');
    const due = rowControl(row, '[class*="taskDue"]');
    const update = rowControl(row, '[role="group"][aria-label="Update"]');
    const badge = rowControl(row, '[class*="forwardedBadge"]');
    const dueText = row.dueDate === null
      ? '(' + due + ').innerText.includes("No deadline")'
      : '(' + due + ').querySelector("time")?.getAttribute("datetime") === ' + json(row.dueDate);
    assert.ok(await evaluate('(' + metadata + ')?.lastElementChild === (' + due + ') && ' + dueText + ' && ' +
      expectedImportance(row) + ' && !(' + taskLocationLine(row, row.departmentName) + ') && ' +
      '!(' + forwardButton(row) + ') && !(' + assistance(row) + ') && !(' + updateButton(row, 'working') + ') && ' + mobileWidthFits));
    if (row.isForwarded) {
      assert.ok(await evaluate(visibleForwardedBadgeCount(row) + ' === 1 && (' + badge + ').parentElement === (' + metadata + ')'));
      await wait('(' + update + ')?.innerText.includes(' + json(forwarder) + ') && (' + update + ')?.innerText.includes(' +
        json(row.forwardedAssignments[0].name) + ')');
    }
    await assertDetailActionLayout(row, action, mobile);
  }
  async function assertSupervisorControls(forwardRow, openRow, mobile = false) {
    const forward = forwardButton(forwardRow);
    const open = openTask(openRow);
    await assertDetailActionLayout(openRow, 'Open task', mobile);
    if (mobile) {
      assert.ok(await evaluate(`${forwardAtTaskEdge(forwardRow)} && ${mobileSupervisorStack(forwardRow, ['Assistance', 'Open task'])} &&
        ${mobileSupervisorStack(openRow, ['Open task'])}`), 'Mobile Forward sits at the Task edge and Open sits below its row number');
      return;
    }
    assert.ok(await evaluate(`${forwardAtTaskEdge(forwardRow)} && (${forward}).innerText.trim() === '' &&
      (${forward}).getAttribute('aria-haspopup') === 'dialog' && (${supervisorActions(openRow)})?.contains(${open})`),
    'Forward is an accessible icon in the Task cell and Open remains in Actions');
    assert.ok(await evaluate(`(() => {
      const heading = (${actionsHeading}).getBoundingClientRect();
      const bounds = (${open}).getBoundingClientRect();
      return bounds.left >= heading.left - 2 && bounds.right <= heading.right + 2;
    })()`), 'Open aligns with the desktop Actions column');
  }
  const taskLocationLine = (row, locationLabel) =>
    `Array.from((${rowControl(row, 'h2')})?.parentElement.querySelectorAll('p') ?? [])
      .some((paragraph) => paragraph.innerText === ${json(locationLabel)})`;
  const supervisorStatusIsVisible = (row, status = 'IN_PROGRESS') =>
    `Boolean((${taskStatusBadge(row, status)})?.getClientRects().length)`;
  const visibleForwardedBadgeCount = (row) =>
    `Array.from((${listRow(row)})?.querySelectorAll('[class*="forwardedBadge"]') ?? [])
      .filter((badge) => badge.getClientRects().length > 0 && badge.innerText === 'FORWARDED').length`;
  async function assertMobileUpdatePlacement(row) {
    assert.ok(await evaluate(`(${updateCell(row)}).contains(${actionGroup(row)})`));
    const [titleBox, actionBox] = await Promise.all([
      cardBox(row, rowControl(row, 'h2')),
      cardBox(row, actionGroup(row)),
    ]);
    assert.ok(titleBox[1] + titleBox[3] <= actionBox[1] + 1, 'Mobile update controls sit below the task title');
  }
  async function openInlineUpdate(row, option) {
    const done = updateButton(row, 'done');
    const working = updateButton(row, 'working');
    const group = actionGroup(row);
    const [doneBox, workingBox] = await Promise.all([boxWithin(group, done), boxWithin(group, working)]);
    const left = Math.min(doneBox[0], workingBox[0]);
    const top = Math.min(doneBox[1], workingBox[1]);
    const right = Math.max(doneBox[0] + doneBox[2], workingBox[0] + workingBox[2]);
    const bottom = Math.max(doneBox[1] + doneBox[3], workingBox[1] + workingBox[3]);
    const prior = [left, top, right - left, bottom - top];
    await tap(option === 'done' ? done : working);
    const form = updateForm(row, option);
    await wait(`!!(${form}) && !!(${updateNote(row, option)}) && !(${done}) && !(${working})`);
    const editor = await boxWithin(group, form);
    assert.ok(editor.slice(0, 3).every((value, index) => Math.abs(value - prior[index]) <= 2) &&
      editor[3] >= prior[3] - 2,
      `${option} editor has bounds ${editor}, expected the combined Done and Working bounds ${prior}`);
    assert.equal(await evaluate(`(${updateNote(row, option)})?.getAttribute('aria-label')`),
      option === 'working' ? 'Progress details' : 'Note');
    assert.ok(await evaluate(`!!(${assistance(row)}) && !(${form}).querySelector('select') &&
      (${actionGroup(row)}).querySelectorAll('form').length === 1`));
    const [noteBox, closeBox, saveBox] = await Promise.all([
      cardBox(row, updateNote(row, option)),
      cardBox(row, closeUpdate(row)),
      cardBox(row, saveUpdate(row)),
    ]);
    const centerY = (box) => box[1] + box[3] / 2;
    assert.ok([closeBox, saveBox].every((box) => Math.abs(centerY(box) - centerY(noteBox)) <= 2) &&
      noteBox[0] < closeBox[0] && closeBox[0] < saveBox[0]);
  }
  async function closeInlineUpdate(row) {
    await click(closeUpdate(row));
    await wait(`!!(${updateButton(row, 'done')}) && !!(${updateButton(row, 'working')}) &&
      !(${actionGroup(row)})?.querySelector('form')`);
  }
  async function repeatEmployeeUpdate(row, option, note, mobile) {
    const previousWrites = progressWrites(row).length;
    const editor = updateNote(row, option);
    await tap(updateButton(row, option));
    await wait(`!!(${editor})`);
    assert.equal(await evaluate(`(${editor})?.maxLength`), 2000);
    assert.ok(await evaluate(`(${saveUpdate(row)})?.disabled`));
    await enterValue(editor, `  ${note}  `);
    await tap(saveUpdate(row));
    await until(() => progressWrites(row).length === previousWrites + 1 && progressWrites(row).at(-1)?.finished,
      `Employee repeat ${option} update`);
    await wait(`(${activeTab})?.getAttribute('aria-selected') === 'true' && ${activeEmployeeQuickChoices(row)}`);
    const submission = progressWrites(row).at(-1);
    assert.equal(submission.body.action, option === 'done' ? 'COMPLETED' : 'PROGRESS');
    assert.equal(submission.body.note, note);
    assert.ok(!Object.hasOwn(submission.body, 'photo'));
    await assertLatestEmployeeUpdate(row, mobile);
  }
  async function assertTaskCardLayout(row, employeeLayout) {
    const title = rowControl(row, 'h2');
    const deadline = rowControl(row, '[class*="taskDue"]');
    const serial = rowControl(row, '[class*="taskSerial"]');
    const serialNumber = rowControl(row, '[class*="taskSerial"] [class*="taskNumber"]');
    const help = assistance(row);
    assert.ok(await evaluate(`(() => {
      const metadata = (${title}).parentElement.querySelector(${json(employeeLayout ? '[class*="taskMeta"]' : '[class*="supervisorTaskMeta"]')});
      const serialArea = (${serial});
      const helpButton = (${help});
      return (${deadline})?.parentElement === metadata && ${expectedImportance(row)} && ${noInProgressBadge(row)} &&
        (!!(${deadline}).querySelector('time') || (${deadline}).innerText.includes('No deadline')) &&
        (${serialNumber})?.parentElement === serialArea &&
        helpButton?.parentElement === serialArea && !(${actionGroup(row)})?.contains(helpButton) &&
        ${mobileWidthFits};
    })()`));
    const [doneBox, workingBox, groupBox, helpBox, serialBox, dueBox] = await Promise.all([
      cardBox(row, updateButton(row, 'done')),
      cardBox(row, updateButton(row, 'working')),
      cardBox(row, actionGroup(row)),
      cardBox(row, help),
      cardBox(row, serialNumber),
      cardBox(row, deadline),
    ]);
    const leadingBox = row.isImportant === true ? await cardBox(row, importanceBadge(row)) : dueBox;
    if (row.isImportant === true) {
      assert.ok(sameRow(leadingBox, dueBox) && leadingBox[0] < dueBox[0]);
    }
    assert.ok(Math.abs(doneBox[2] - workingBox[2]) <= 2);
    assert.ok(sameRow(doneBox, workingBox));
    assert.ok(Math.abs(doneBox[0] - groupBox[0]) <= 2 &&
      Math.abs(workingBox[0] + workingBox[2] - groupBox[0] - groupBox[2]) <= 2,
    `Done (${doneBox}) and Working (${workingBox}) span the action group (${groupBox})`);
    assert.ok(helpBox[1] >= serialBox[1] + serialBox[3] - 1 && helpBox[0] + helpBox[2] < doneBox[0]);
    if (!employeeLayout) return;

    assert.ok(await evaluate(`!(${listRow(row)}).innerText.includes('Assigned by:')`));
    const titleBox = await cardBox(row, title);
    assert.ok(Math.abs(titleBox[0] - leadingBox[0]) <= 2);
  }
  const candidateCalls = (q, row = handoff) =>
    requests.filter(
      (call) =>
        call.path === `/api/tasks/${row.id}/forward-candidates` &&
        call.query.q === q && call.query.assignmentType !== 'TEMPORARY',
    );
  const writes = (row = handoff) =>
    requests.filter(
      (call) =>
        call.path === `/api/tasks/${row.id}/forward` && call.method === 'POST',
    );
  const progressWrites = (row) =>
    requests.filter(
      (call) =>
        call.path === `/api/tasks/${row.id}/progress` && call.method === 'POST',
    );
  const galleryInput = (row) => rowControl(row, 'input[type="file"]:not([capture])');
  const nativeCameraInput = (row) => rowControl(row, 'input[type="file"][capture="environment"]');
  const photoControl = (row) => rowControl(row, 'button[aria-label="Choose image"], button[aria-label="Change selected image"]');
  const selectedPhoto = (row) => rowControl(row, 'p[role="status"][title]');
  const selectProgressPhoto = (input, name, base64, type = 'image/png', size) => evaluate(`(() => {
    const files = new DataTransfer();
    const bytes = ${size === undefined
      ? `Uint8Array.from(atob(${json(base64)}), (value) => value.charCodeAt(0))`
      : `new Uint8Array(${size})`};
    files.items.add(new File([bytes], ${json(name)}, { type: ${json(type)} }));
    const input = ${input};
    input.files = files.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const photoPayload = (name, base64) => ({
    name,
    type: 'image/png',
    bytes: [...Buffer.from(base64, 'base64')],
  });
  const noStartAction = `!Array.from(document.querySelectorAll('button, a')).some(
    (control) => [control.textContent, control.title, control.getAttribute('aria-label')]
      .some((label) => /^start task$/i.test(label?.trim()))
  )`;
  const openDialog = select('dialog[open]');
  const search = select('dialog[open] input');
  const eligibleEmployees = select(
    'dialog[open] ul[aria-label="Eligible employees"]',
  );
  const employeePages = select('dialog[open] nav[aria-label="Employee pages"]');
  const alert = select('dialog[open] [role="alert"]');
  const hasCandidate = (person) =>
    `Array.from((${openDialog})?.querySelectorAll('button') ?? []).find((button) => (button.textContent || '').includes(${json(person.name)}))`;
  const pressKey = async (key, windowsVirtualKeyCode) => {
    const text = key === 'Enter' ? '\r' : undefined;
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code: key,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
      text,
      unmodifiedText: text,
    });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: key,
      windowsVirtualKeyCode,
    });
  };
  const closeDialog = async () => {
    await pressKey('Escape', 27);
    await wait(`!(${openDialog})`);
  };
  const clickPhoto = buttonText(openDialog, 'Click Photo');
  const observePhotoPickerClicks = () => evaluate(`(() => {
    window.tmsPhotoPickers = [];
    document.addEventListener('click', (event) => {
      if (!event.target.matches?.('input[type="file"]')) return;
      event.preventDefault();
      window.tmsPhotoPickers.push(event.target.hasAttribute('capture') ? 'native-camera' : 'gallery');
    }, true);
  })()`);
  async function openPhotoChooser(row) {
    await click(photoControl(row));
    await wait(`(${openDialog})?.innerText.includes('Choose a photo') &&
      !!(${clickPhoto}) && !!(${buttonText(openDialog, 'Upload from Gallery')})`);
  }
  async function openPhotoFilePicker(row, source) {
    const pickerCalls = await evaluate('window.tmsPhotoPickers.length');
    await openPhotoChooser(row);
    await click(source === 'gallery' ? buttonText(openDialog, 'Upload from Gallery') : clickPhoto);
    await wait(`!(${openDialog}) && window.tmsPhotoPickers.length === ${pickerCalls + 1} &&
      window.tmsPhotoPickers.at(-1) === ${json(source)}`);
  }

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: `if (location.origin === ${json(origin)}) {
      const role = sessionStorage.getItem('forwarding-test-role') || ${json(role)};
      localStorage.setItem('ems-session-v2', JSON.stringify({ revision: role, token: 'mock-' + role, user: ${json(users)}[role] }));
      // CDP omits file bytes from multipart request inspection. Observe what
      // fetch receives and separately check the actual intercepted header.
      window.tmsMultipartProgress = [];
      const originalFetch = window.fetch;
      window.fetch = async (input, init) => {
        if (init?.body instanceof FormData) {
          const fields = await Promise.all(Array.from(init.body, async ([name, value]) => [name,
            typeof value === 'string' ? value : {
              name: value.name,
              type: value.type,
              bytes: Array.from(new Uint8Array(await value.arrayBuffer())),
            },
          ]));
          window.tmsMultipartProgress.push({
            path: new URL(input, location.href).pathname,
            fields,
            manualContentType: new Headers(init.headers).has('content-type'),
          });
        }
        return originalFetch(input, init);
      };
    }`,
  });
  async function switchRole(next, path) {
    await evaluate(
      `sessionStorage.setItem('forwarding-test-role', ${json(next)})`,
    );
    if (reschedulesOnly || dashboardsOnly) {
      // Fully end the previous document even when both roles open the same queue URL.
      await send('Page.navigate', { url: 'about:blank' });
      await wait("location.href === 'about:blank'");
    }
    role = next;
    await navigate(path);
  }

  if (dashboardsOnly) {
    await dashboard.verify({ navigate, switchRole, viewport, evaluate, wait, until, select, click, enterValue, screenshot, requests, errors });
    break scenarios;
  }
  if (assignmentInboxOnly) {
    const bell = select('button[aria-label^="Notifications"]');
    const inbox = select('ul[aria-label="Unread task assignment notifications"]');
    const deletion = select('ul[aria-label="Unread task deletion notifications"]');
    const read = select('button[aria-label="Mark as read: New task assigned: Assigned stock count"]');
    const forwarded = `(${inbox})?.querySelector('a[href*="delete-forwarded"]')`;
    await navigate('/tasks');
    await viewport(1366);
    await wait(`(${bell})?.getAttribute('aria-label') === 'Notifications, 3 unread'`);
    await tap(bell);
    await wait(`(${inbox})?.innerText.includes('New task assigned: Assigned stock count') &&
      (${inbox})?.innerText.includes('Task forwarded: Forwarded stock count') &&
      (${deletion})?.querySelector('strong')?.textContent === ${json(supervisorDeletionNotice.message)}`);
    assert.ok(await evaluate(`(${inbox}).querySelector('li').className === (${deletion}).querySelector('li').className`));
    await screenshot('assignment-inbox-desktop');
    await viewport(375);
    await wait(`(${inbox})?.getBoundingClientRect().right <= innerWidth &&
      document.querySelector('#workspace-navigation')?.getBoundingClientRect().right <= 1`);
    await screenshot('assignment-inbox-mobile');
    await tap(read);
    await wait(`!(${read}) && (${bell})?.getAttribute('aria-label') === 'Notifications, 2 unread'`);
    await tap(forwarded);
    await wait(`new URL(location.href).searchParams.get('taskId') === ${json(deletableForwardedTask.id)} &&
      new URL(location.href).searchParams.get('company') === ${json(company.id)}`);
    assert.deepEqual(errors, []);
    console.log('PASS: assignment and forwarding cards, existing deletion card, desktop and mobile bell, mark read, and task navigation.');
    break scenarios;
  }
  if (reschedulesOnly) {
    await navigate('/tasks');
    await wait('!!(' + activeTab + ')');
    await reschedules.run({ requests, errors, switchRole, navigate, viewport, screenshot, wait, until,
      evaluate, select, click, buttonText, openDialog, field, enterValue, tap, pressKey, tab });
    break scenarios;
  }
  if (reportingOnly) {
    const fixture = reportingFixture;
    const row = fixture.row;
    const worker = temporaryForwardRecipient;
    const radio = (choice) => select(`dialog[open] input[type="radio"][value="${choice}"]`);
    const edit = rowControl(row, `button[aria-label="Change report collector for ${worker.name}"]`);
    const dialogButton = (text) => buttonText(openDialog, text);
    const group = (name) => rowControl(row, `[role="group"][aria-label="Report for ${name}"]`);
    const own = rowControl(row, `[role="group"][aria-label="Quick update for ${row.title}"]`);
    const workType = select('select[aria-label="Work type"]');
    const reportEmployee = select('select[aria-label="Report employee"]');
    const filterWidths = () => evaluate(`(() => {
      const toolbar = document.querySelector('section[aria-label="Task search and filters"]');
      const fields = [toolbar.querySelector('input[type="search"]'), ...['Work type', 'Report employee', 'Shop', 'Department']
        .map(label => toolbar.querySelector('select[aria-label="' + label + '"]'))];
      const boxes = fields.map(field => field.getBoundingClientRect());
      const aligned = boxes.every(box => box.width > 0 && box.top < boxes[0].bottom && box.bottom > boxes[0].top);
      return { aligned, widths: boxes.map(box => box.width) };
    })()`);
    const submit = buttonText(workspace, 'Submit');
    const dialogFits = `(() => {
      const rect = document.querySelector('dialog[open]').getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth + 1 && rect.top >= 0 && rect.bottom <= innerHeight + 1;
    })()`;
    await viewport(375);
    await navigate('/tasks');
    await wait(forwardAtTaskEdge(row));
    await viewport(1366);
    await wait(`innerWidth === 1366 && ${forwardAtTaskEdge(row)}`);
    await tap(forwardButton(row));
    await wait(`!!(${hasCandidate(worker)})`);
    await tap(hasCandidate(worker));
    await wait(`!!(${radio(priya.id)}) && (${dialogButton('Forward')}).disabled && ${dialogFits}`);
    assert.equal(writes(row).length, 0);
    await screenshot('report-collector-forward-desktop');
    await viewport(375);
    await wait(`${mobileWidthFits} && ${dialogFits}`);
    await wait("!document.getAnimations().some((animation) => animation.playState === 'running' && animation.effect?.getTiming().iterations === 1)");
    await screenshot('report-collector-forward-mobile');
    await tap(radio(priya.id));
    await tap(dialogButton('Forward'));
    await wait(`(${openDialog})?.innerText.includes(${json(`Task forwarded to ${worker.name}.`)}) && !!(${edit})`);
    assert.ok(await evaluate(`(${openDialog}).innerText.includes(${json(`Report collector: ${priya.name}`)})`));
    await screenshot('report-collector-confirmation-mobile');
    await viewport(1366);
    await wait(`innerWidth === 1366 && ${dialogFits} && (${openDialog}).innerText.includes(${json(`Report collector: ${priya.name}`)})`);
    await screenshot('report-collector-confirmation-desktop');
    assert.deepEqual(writes(row).map(({ body }) => body), [{ temporaryEmployeeId: worker.id, collectorEmployeeId: priya.id }]);
    await closeDialog();
    for (const [width, layout] of [[1366, 'desktop'], [375, 'mobile']]) {
      await viewport(width);
      await wait(`innerWidth === ${width} && ${forwardAtTaskEdge(row, edit)} && ${temporaryNameCentered(row, worker.name)}`);
      await wait("!document.getAnimations().some((animation) => animation.playState === 'running' && animation.effect?.getTiming().iterations === 1)");
      await screenshot('report-collector-task-row-' + layout);
    }
    await tap(edit);
    await wait(`(${radio(priya.id)})?.checked && !!(${radio(meera.id)})`);
    assert.ok(requests.some(({ path, query }) => path.endsWith('/report-collectors') && query.assignmentId === worker.assignmentId));
    await tap(radio(meera.id));
    await tap(dialogButton('Save'));
    await wait(`(${radio('self')})?.checked && !!(${radio(priya.id)})`);
    await screenshot('report-collector-reassignment-mobile');
    await tap(radio(priya.id));
    await tap(dialogButton('Save'));
    await wait(`(${openDialog})?.innerText.includes('Could not save the change. Try again.') && (${radio(priya.id)})?.checked`);
    await tap(dialogButton('Save'));
    await wait(`(${openDialog})?.innerText.includes('Report collector changed.')`);
    assert.ok(await evaluate(`(${openDialog}).innerText.includes(${json(`Report collector: ${priya.name}`)})`));
    const patches = requests.filter(({ method, path }) => method === 'PATCH' && path.endsWith('/report-collector'));
    assert.deepEqual(patches.map(({ body }) => body), [
      { revision: 1, collectorEmployeeId: meera.id }, { revision: 2, collectorEmployeeId: priya.id },
      { revision: 2, collectorEmployeeId: priya.id },
    ]);
    await closeDialog();
    await switchRole('employee', '/tasks');
    await wait(`!!(${group(worker.name)}) && !(${own}) && !!(${buttonText(group(worker.name), 'Working')})`);
    for (const [width, layout] of [[1366, 'desktop'], [375, 'mobile']]) {
      await viewport(width);
      await wait(`innerWidth === ${width} && ${mobileWidthFits} &&
        !document.getAnimations().some((animation) => animation.playState === 'running' && animation.effect?.getTiming().iterations === 1)`);
      assert.ok(await evaluate(`(() => {
        const task = ${listRow(row)};
        const date = task.querySelector('time[datetime]');
        const spans = Array.from(task.querySelectorAll('span'));
        const badge = spans.find((el) => el.textContent === 'Report');
        const name = spans.find((el) => el.textContent === ${json(worker.name)});
        if (!badge || !date || !name || task.querySelectorAll('[data-employee="true"]').length !== 1) return false;
        const boxes = [date, badge, name].map((el) => el.getBoundingClientRect());
        const style = getComputedStyle(badge);
        return parseFloat(style.borderRadius) > 0 && style.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
          Math.max(...boxes.map((rect) => rect.top)) < Math.min(...boxes.map((rect) => rect.bottom));
      })()`), 'The report-only task uses one row, with its Report badge and employee name on the date line at ' + width + 'px');
      assert.ok(await evaluate(`!!(${buttonText(group(worker.name), 'Done')}) && !(${own})`));
      await screenshot('employee-single-report-' + layout);
      if (layout === 'desktop') {
        await wait(`(${reportEmployee})?.options.length === 2`);
        assert.deepEqual(await evaluate(`Array.from((${reportEmployee}).options, option => option.text)`),
          ['All temporary employees', worker.name]);
        await enterValue(workType, 'tasks');
        await wait(`!(${listRow(row)}) && (${reportEmployee}).disabled && document.body.innerText.includes('No tasks match these filters')`);
        await enterValue(workType, 'all');
        await wait(`!!(${group(worker.name)})`);
      }
    }
    await tap(buttonText(group(worker.name), 'Working'));
    await wait(`!!(${group(worker.name)}).querySelector('textarea')`);
    await tap(`(${group(worker.name)}).querySelector('button[aria-label="Close update"]')`);
    fixture.addOwnAssignmentAndSecondReport();
    await navigate('/tasks');
    await wait(`!!(${own}) && !!(${group(worker.name)}) && !!(${group(fixture.extra.name)}) && ${mobileWidthFits}`);
    assert.equal(await evaluate(`document.querySelectorAll('ul[aria-label="Tasks"] > li').length`), 1);
    assert.ok(await evaluate(`(${submit})?.disabled`));
    await screenshot('employee-reporting-tasks-mobile');
    for (const [width, layout] of [[1366, 'desktop'], [375, 'mobile']]) {
      await viewport(width);
      await wait(`innerWidth === ${width} && ${mobileWidthFits}`);
      if (layout === 'mobile') await tap(buttonText('document', 'View filters'));
      await wait(`(${reportEmployee})?.options.length === 3 && (${workType})?.value === 'all'`);
      assert.ok(await evaluate(`!document.querySelector('button[title="Due today"]')`));
      assert.deepEqual(await evaluate(`Array.from((${workType}).options, option => option.text)`), ['All', 'Tasks', 'Reports']);
      assert.deepEqual(await evaluate(`Array.from((${reportEmployee}).options, option => option.text)`),
        ['All temporary employees', worker.name, fixture.extra.name]);
      const initialWidths = await filterWidths();
      assert.ok(initialWidths.widths[1] < initialWidths.widths[2], 'The short work-type control uses less space than the report employee control');
      if (layout === 'desktop') {
        assert.ok(initialWidths.aligned, 'Search and the four desktop filters share one row');
        await viewport(1024);
        await wait(`innerWidth === 1024 && ${mobileWidthFits}`);
        assert.ok((await filterWidths()).aligned, 'Search and the filters share a row at the desktop breakpoint');
        await viewport(width);
        await wait(`innerWidth === ${width}`);
      }
      await enterValue(reportEmployee, fixture.extra.id);
      await wait(`(${workType}).value === 'reports' && !(${own}) && !(${group(worker.name)}) && !!(${group(fixture.extra.name)})`);
      assert.ok(requests.some(({ path, query }) => path === '/api/tasks' && query.workType === 'reports' && query.reportPersonId === fixture.extra.id));
      if (layout === 'desktop') {
        const longer = await filterWidths();
        assert.ok(longer.aligned && longer.widths[2] > initialWidths.widths[2], 'A longer employee name expands its field on the search row');
        for (const index of [3, 4]) {
          assert.ok(longer.widths[index] >= initialWidths.widths[index] - 1, 'Selecting a long employee name keeps the shop and department labels readable');
        }
      }
      await screenshot('employee-work-type-and-report-employee-' + layout);
      await enterValue(reportEmployee, '');
      await wait(`!(${own}) && !!(${group(worker.name)}) && !!(${group(fixture.extra.name)})`);
      await enterValue(reportEmployee, worker.id);
      await wait(`(${reportEmployee}).value === ${json(worker.id)} && !(${group(fixture.extra.name)})`);
      await enterValue(workType, 'tasks');
      await wait(`(${reportEmployee}).value === '' && (${reportEmployee}).disabled &&
        !!(${own}) && !(${group(worker.name)}) && !(${group(fixture.extra.name)})`);
      assert.ok(requests.some(({ path, query }) => path === '/api/tasks' && query.workType === 'tasks' && !query.reportPersonId));
      await enterValue(workType, 'reports');
      await wait(`!(${reportEmployee}).disabled && !(${own}) && !!(${group(worker.name)}) && !!(${group(fixture.extra.name)})`);
      await tap(buttonText('document', 'Clear filters'));
      await wait(`(${workType}).value === 'all' && !!(${own}) && !!(${group(worker.name)}) && !!(${group(fixture.extra.name)})`);
      if (layout === 'mobile') await tap(buttonText('document', 'Close'));
    }
    const bell = select('button[aria-label^="Notifications"],button[aria-label^="Assistance notifications"]');
    const unread = select('ul[aria-label="Unread reporting notifications"]');
    await tap(bell);
    await wait(`(${unread})?.innerText.includes('Please collect the report for: Check the delivery boxes') &&
      (${unread})?.innerText.includes('Report collection responsibility removed: Check the delivery boxes') && ${mobileWidthFits}`);
    await screenshot('employee-reporting-notifications-mobile');
    const beforeMark = await evaluate(`(${unread}).querySelectorAll('li').length`);
    await tap(`(${unread}).querySelector('button[title="Mark as read"]')`);
    await wait(`(${unread})?.querySelectorAll('li').length === ${beforeMark - 1}`);
    await tap(bell);
    await viewport(1366);
    await wait(`innerWidth === 1366 && !!(${group(worker.name)})`);
    await screenshot('employee-reporting-tasks-desktop');
    await tap(bell);
    await wait(`(${unread})?.getClientRects().length`);
    await screenshot('employee-reporting-notifications-desktop');
    await tap(bell);

    // A notice received with My Tasks already open must revoke just that collector's actions.
    const target = fixture.reports.get(worker.assignmentId);
    fixture.move(target, meera);
    await evaluate("window.dispatchEvent(new Event('focus'))");
    await wait(`!(${group(worker.name)}) && !!(${own}) && !!(${group(fixture.extra.name)})`);
    fixture.move(target, priya);
    await evaluate("window.dispatchEvent(new Event('focus'))");
    await wait(`!!(${group(worker.name)})`);
    const data = [
      [own, 'own', 'Working', 'My own box count', 'owned.png', replacementPng],
      [group(worker.name), worker.assignmentId, 'Working', 'Checked the first delivery', 'collected.png', evidencePng],
      [group(fixture.extra.name), fixture.extra.assignmentId, 'Done', 'Checked the second delivery', null, null],
    ];
    for (const [control, key, label, note, filename, bytes] of data) {
      await wait(`(${buttonText(control, label)})?.disabled === false`);
      await tap(buttonText(control, label));
      const noteField = `(${control})?.querySelector('textarea')`;
      await wait(`!!(${noteField})`);
      await enterValue(noteField, note);
      if (filename) await selectProgressPhoto(`(${control}).querySelector('input[type=file]:not([capture])')`, filename, bytes);
      await tap(`(${control}).querySelector('button[aria-label="Save update"]')`);
      await until(() => fixture.evidence.get(key)?.note === note, 'Saved evidence on ' + key);
      const expectedPath = '/api/tasks/' + row.id + (key === 'own' ? '' : '/temporary-assignments/' + key) + '/progress';
      const saved = requests.find(({ path, body }) => path === expectedPath && body?.note === note);
      assert.equal(saved?.body.action, label === 'Working' ? 'PROGRESS' : 'COMPLETED');
      if (filename) assert.deepEqual(saved.body.photo, photoPayload(filename, bytes));
    }
    await wait(`(${submit})?.disabled === false`);
    await screenshot('employee-collected-report-before-submit');
    fixture.cacheSupervisorList();
    await tap(submit);
    await until(() => requests.some(({ path, method, finished }) => path === dailySubmitPath && method === 'POST' && finished),
      'The daily submission finished');
    await wait(`(${submit})?.disabled && ${bodyText('Your updates are auto saved. Thank you!')} && !!(${group(worker.name)}) && !(${buttonText(group(worker.name), 'Working')})`);
    await switchRole('supervisor', '/tasks');
    // A Supervisor may still have the pre-submission list on screen when the Employee submits.
    await wait(`!!(${edit})`);
    await tap(edit);
    await wait(`(${radio(priya.id)})?.checked`);
    fixture.resumeSupervisorList();
    await tap(radio('self'));
    await tap(dialogButton('Save'));
    await wait(`(${openDialog})?.innerText.includes('Report already submitted.') && !(${radio('self')})`);
    await closeDialog();
    await wait(`!!(${listRow(row)}) && !(${edit})`);
    assert.equal(requests.filter(({ method, path }) => method === 'POST' && path === dailySubmitPath).length, 1);
    assert.deepEqual(errors, []);
    console.log('PASS: reporting choice, revision conflicts, assignment-specific employee updates and photos, daily submission, and reporting notifications.');
    break scenarios;
  }

  if (temporaryForwardOnly) {
    const row = temporaryForwardTask;
    const recipient = temporaryForwardRecipient;
    const candidateButton = hasCandidate(recipient);
    const matchName = (person) => `(${hasCandidate(person)})?.disabled === false`;
    const temporaryBadge = (element) => `Array.from((${element})?.querySelectorAll('span') ?? [])
      .some((badge) => badge.textContent.trim() === 'Temporary' && badge.getClientRects().length > 0)`;
    const recipientName = rowControl(row, '[data-update-assignee]');
    const recipientActions = rowControl(row, `[role="group"][aria-label="Quick update for ${recipient.name}"]`);
    const preview = rowControl(row, `[class*="taskTitle"] [role="group"][aria-label="Latest update for ${recipient.name}"]`);
    const photo = `(${preview})?.querySelector('button[aria-label="Open update photo for ${recipient.name} in new tab"]')`;
    const containsUpdate = (label, note) => `(${preview})?.innerText.includes(${json(label)}) &&
      (${preview})?.innerText.includes(${json(note)})`;
    const temporaryLabel = `(${recipientName})?.innerText.replace(/\\s+/g, ' ').trim() === ${json(`${recipient.name} Temporary`)} &&
      ${temporaryBadge(recipientName)} && ${visibleForwardedBadgeCount(row)} === 1`;
    const readyToUpdate = `${temporaryLabel} && ${temporaryNameCentered(row, recipient.name)} && !!(${recipientActions}) &&
      (${buttonText(recipientActions, 'Done')})?.disabled === false &&
      (${buttonText(recipientActions, 'Working')})?.disabled === false &&
      !(${actionGroup(row)}) && !(${forwardButton(row)}) && ${mobileWidthFits}`;

    await viewport(1366);
    await navigate('/tasks');
    await wait(`!!(${forwardButton(row)}) && !!(${actionGroup(row)}) && !(${recipientActions})`);
    await tap(forwardButton(row));
    await wait(`${matchName(recipient)} && ${matchName(ordinary)} && ${temporaryBadge(candidateButton)}`);
    assert.ok(await evaluate(`(${candidateButton}).innerText.replace(/\\s+/g, ' ').trim() === ${json(`${recipient.name} Temporary`)}`),
      'The candidate button identifies the Temporary employee');
    await screenshot('supervisor-temporary-forward-picker-desktop');

    await viewport(375);
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await enterValue(search, '@Casey');
    await wait(`${matchName(recipient)} && !(${hasCandidate(ordinary)}) && ${temporaryBadge(candidateButton)} && ${mobileWidthFits}`);
    const temporaryCandidateReads = requests.filter(({ method, path, query }) =>
      method === 'GET' && path === `/api/tasks/${row.id}/forward-candidates` && query.assignmentType === 'TEMPORARY');
    assert.ok(temporaryCandidateReads.some(({ query, scope, finished }) => !query.q && scope === row.companyId && finished));
    assert.ok(temporaryCandidateReads.some(({ query, scope, finished }) => query.q === 'Casey' && scope === row.companyId && finished));
    await screenshot('supervisor-temporary-forward-picker-mobile');
    await tap(candidateButton);
    const selfChoice = select('dialog[open] input[type="radio"][value="self"]');
    const confirmForward = buttonText(openDialog, 'Forward');
    await wait(`!!(${selfChoice}) && (${confirmForward})?.disabled`);
    assert.equal(writes(row).length, 0);
    await tap(selfChoice);
    await tap(confirmForward);
    await wait(`(${openDialog})?.innerText.includes(${json(`Task forwarded to ${recipient.name}.`)}) && ${readyToUpdate}`);
    assert.ok(await evaluate(`(${openDialog}).innerText.includes(${json(`Report collector: ${supervisor.name}`)})`));
    await screenshot('self-report-collector-confirmation-mobile');
    assert.deepEqual(writes(row).map(({ body, scope }) => ({ body, scope })), [
      { body: { temporaryEmployeeId: recipient.id, collectorEmployeeId: null }, scope: row.companyId },
    ]);
    await closeDialog();
    assert.ok(await evaluate(`!(${preview})`), 'The task has no saved update after forwarding');
    await screenshot('supervisor-temporary-forward-row-mobile');
    await observePhotoPickerClicks();

    const changes = [
      ['working', 'Working', 'PROGRESS', 'Counted half of the cartons.'],
      ['done', 'Done', 'COMPLETED', 'Verified the full carton count.'],
    ];
    for (const [choice, label, action, note] of changes) {
      const noteField = updateNote(row, choice);
      await tap(buttonText(recipientActions, label));
      await wait(`(${noteField})?.required && (${saveUpdate(row)})?.disabled && !!(${photoControl(row)})`);
      await enterValue(noteField, note);
      if (choice === 'working') {
        await openPhotoFilePicker(row, 'gallery');
        await selectProgressPhoto(galleryInput(row), 'temporary-working.png', evidencePng);
      }
      await tap(saveUpdate(row));
      const temporaryProgressPath = `/api/tasks/${row.id}/temporary-assignments/${recipient.assignmentId}/progress`;
      await until(() => requests.some(({ method, path, body, scope, finished }) => method === 'POST' &&
        path === temporaryProgressPath && body.action === action && body.note === note && scope === row.companyId && finished),
      `Records ${label} using the Temporary assignment`);
      if (choice === 'working') {
        await wait(`${readyToUpdate} && ${containsUpdate(label, note)} && !!(${photo})`);
        await screenshot('supervisor-temporary-saved-working-mobile');
        await tap(photo, true);
        let photoTabId;
        await until(async () => {
          const { targetInfos } = await send('Target.getTargets');
          photoTabId = targetInfos.find(({ type, url }) => type === 'page' && url.startsWith(`blob:${origin}/`))?.targetId;
          return Boolean(photoTabId);
        }, 'The Temporary assignment photo opens in a new tab');
        await send('Target.closeTarget', { targetId: photoTabId });
        await navigate('/tasks');
        await wait(`${readyToUpdate} && ${containsUpdate(label, note)}`);
        await viewport(1366);
        await send('Emulation.setTouchEmulationEnabled', { enabled: false });
        await wait(`innerWidth === 1366 && ${readyToUpdate}`);
        await screenshot('supervisor-temporary-forward-row-desktop');
      }
    }
    await wait(`!(${listRow(row)})`);
    await click(doneTab);
    await wait(`(${doneTab})?.getAttribute('aria-selected') === 'true' && ${temporaryLabel} && !(${recipientActions}) &&
      ${containsUpdate(changes[1][1], changes[1][3])} && !(${photo}) &&
      !(${preview})?.innerText.includes(${json(changes[0][3])})`);
    await screenshot('supervisor-temporary-saved-done-desktop');
    assert.deepEqual(progressWrites(row), [], 'The regular-assignee interface receives no progress write');
    assert.deepEqual(errors, []);
    console.log('PASS: Temporary forwarding and latest saved Supervisor updates, including refresh and photo, on mobile and desktop.');
    break scenarios;
  }

  if (taskDeleteOnly) {
    const deleteButton = (row) => rowControl(row, `button[aria-label="Delete ${row.title}"][title="Delete task"]`);
    const deleteRequests = () => requests.filter(({ method }) => method === 'DELETE');
    const bell = select('button[aria-label^="Assistance notifications"], button[aria-label^="Notifications"]');
    const taskNotices = select('ul[aria-label="Unread task deletion notifications"]');
    async function checkDeletionNotice(notice, screenshotName) {
      await wait(`(${bell})?.getAttribute('aria-label') === 'Notifications, 1 unread'`);
      await tap(bell);
      await wait(`(${taskNotices})?.querySelector('strong')?.textContent === ${json(notice.message)}`);
      assert.ok(await evaluate(`(() => {
        const notices = ${taskNotices};
        const luminance = (color) => color.match(/[0-9]+/g).slice(0, 3).map((channel) => {
          const value = Number(channel) / 255;
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
        const title = luminance(getComputedStyle(notices.querySelector('strong')).color);
        const background = luminance(getComputedStyle(notices.parentElement).backgroundColor);
        return (Math.max(title, background) + 0.05) / (Math.min(title, background) + 0.05) >= 4.5;
      })()`), 'Notification titles are readable against the popover background');
      if (screenshotName) await screenshot(screenshotName);
      const markRead = select(`button[aria-label="Mark as read: ${notice.message}"]`);
      await tap(markRead);
      await wait(`!(${taskNotices}) && (${bell})?.getAttribute('aria-label') === 'Assistance notifications'`);
      assert.ok(requests.some(({ path, method, scope, finished }) =>
        path === `${deletionNotificationPath}/${notice.id}/read` && method === 'PATCH' && scope === notice.companyId && finished));
      await tap(bell);
    }
    const no = buttonText(openDialog, 'No');
    const yes = buttonText(openDialog, 'Yes');
    const setDeleteViewport = async (mobile) => {
      await viewport(mobile ? 375 : 1366);
      await send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
    };
    const buttonPlacement = (row, mobile) => `(() => {
      const button = ${deleteButton(row)};
      if (!button || !button.querySelector('svg') || button.innerText.trim()) return false;
      const group = button.closest(${json(mobile ? '[class*="taskSerial"]' : '[role="group"][aria-label="Actions"]')});
      const details = group?.querySelector('a[title="Open task"], a[title="Edit task"]');
      if (!details) return false;
      const box = button.getBoundingClientRect();
      const trashIcon = button.querySelector('svg').getBoundingClientRect();
      const detailsIcon = details.querySelector('svg').getBoundingClientRect();
      const iconDistance = ${mobile ? 'trashIcon.top - detailsIcon.top' : 'trashIcon.left - detailsIcon.left'};
      return ${mobile
        ? 'Math.abs(iconDistance - 32) <= 1 && box.width >= 44 && Math.abs(box.height - 32) <= 1 && trashIcon.width === 16 && detailsIcon.width === 16'
        : 'iconDistance > 0 && iconDistance <= 36 && box.width > 0 && box.height > 0'} && ${mobileWidthFits};
    })()`;
    const openDelete = async (row) => {
      await tap(deleteButton(row));
      await wait(`(${openDialog})?.querySelector('h2')?.textContent.trim() === 'Delete task' &&
        document.getElementById((${openDialog}).getAttribute('aria-describedby'))?.textContent.trim() ===
          ${json(`Do you really want to delete the task: ${row.title}?`)} &&
        document.activeElement === (${no}) && !(${yes}).disabled`);
    };
    const scopedDeletes = (row) => deleteRequests().filter(({ path }) => path === `/api/tasks/${row.id}`);
    const submitDelete = async (row) => {
      const start = requests.length;
      await tap(yes);
      await wait(`!(${openDialog}) && !(${listRow(row)}) && ${bodyText(`Deleted ${row.title}.`)}`);
      await until(() => requests.slice(start).some(({ path, method, scope, finished }) =>
        path === '/api/tasks' && method === 'GET' && scope === row.companyId && finished),
      'The relevant company task list reloads after deletion');
    };

    await setDeleteViewport(false);
    await navigate('/tasks');
    await wait(`${buttonPlacement(deletableAdminTask, false)} && !!(${listRow(assignedOnlyTask)}) && !(${deleteButton(assignedOnlyTask)})`);
    await setDeleteViewport(true);
    await wait(buttonPlacement(deletableAdminTask, true));
    await setDeleteViewport(false);
    await wait(buttonPlacement(deletableAdminTask, false));
    await openDelete(deletableAdminTask);
    await screenshot('admin-task-delete-desktop');
    await tap(no);
    await wait(`!(${openDialog}) && !!(${listRow(deletableAdminTask)}) && document.activeElement === (${deleteButton(deletableAdminTask)})`);
    assert.deepEqual(deleteRequests(), [], 'No makes no deletion request');

    await openDelete(deletableAdminTask);
    await tap(yes);
    await wait(`(${openDialog})?.querySelector('[role="alert"]')?.innerText.includes(${json(deleteTemporaryFailure)}) &&
      !!(${listRow(deletableAdminTask)}) && !(${no}).disabled && !(${yes}).disabled`);
    assert.equal(scopedDeletes(deletableAdminTask).length, 1);
    await submitDelete(deletableAdminTask);
    assert.equal(scopedDeletes(deletableAdminTask).length, 2, 'Retry deletes the same task in its company');
    assert.ok(await evaluate(`!!(${listRow(assignedOnlyTask)})`), 'Deletion leaves the other company task visible');

    const employeeInboxVisit = requests.length;
    await switchRole('employee', '/tasks');
    await wait(`!!(${listRow(deletableForwardedTask)}) && !(${deleteButton(deletableForwardedTask)})`);
    await until(() => requests.slice(employeeInboxVisit).some(({ path, method, finished }) =>
      path === deletionNotificationPath && method === 'GET' && finished), 'Employee checks the deletion inbox');
    assert.ok(await evaluate(`(${bell})?.getAttribute('aria-label') === 'Assistance notifications' && !(${taskNotices})`),
      'Employee cannot see a notice addressed to the Supervisor');

    await switchRole('supervisor', '/tasks');
    const undeletableRows = `!!(${listRow(assignedOnlyTask)}) && !(${deleteButton(assignedOnlyTask)}) &&
      !!(${listRow(forwardedByNonOwner)}) && !(${deleteButton(forwardedByNonOwner)})`;
    await wait(`${buttonPlacement(deletableSupervisorTask, false)} && ${buttonPlacement(deletableForwardedTask, false)} && ${undeletableRows}`);
    await checkDeletionNotice(priorAdminDeletionNotice);
    await setDeleteViewport(true);
    await wait(`${buttonPlacement(deletableForwardedTask, true)} && ${undeletableRows}`);
    await openDelete(deletableForwardedTask);
    await screenshot('supervisor-task-delete-mobile');
    await submitDelete(deletableForwardedTask);
    assert.equal(scopedDeletes(deletableForwardedTask).length, 1);
    assert.equal(deleteRequests().length, 3);
    assert.ok(await evaluate(`!!(${listRow(deletableSupervisorTask)}) && ${undeletableRows}`));
    await switchRole('employee', '/tasks');
    await checkDeletionNotice(supervisorDeletionNotice, 'employee-task-deletion-notification-mobile');
    assert.deepEqual(errors, []);
    console.log('PASS: scoped task deletion, desktop and mobile icons, cancel, failure retry, list refresh and recipient notifications.');
    break scenarios;
  }

  const progressHistoryList = select('ol[aria-label="Progress updates"]');
  async function verifyLegacyHistoryPhoto() {
    const photo = `(${progressHistoryList})?.querySelector('button[aria-label*="photo"]')`;
    await wait(`!!(${photo})?.querySelector('svg')`);
    await tap(photo, true);
    let photoTab;
    await until(async () => {
      const { targetInfos } = await send('Target.getTargets');
      photoTab = targetInfos.find(({ url }) => url.startsWith(`blob:${origin}/`))?.targetId;
      return Boolean(photoTab);
    }, 'The legacy progress photo opens in a new tab');
    await send('Target.closeTarget', { targetId: photoTab });
  }
  if (temporaryReviewOnly) {
    assert.ok(adminHierarchyOnly || hierarchyOnly, 'Choose the Supervisor or Admin hierarchy fixture');
    const original = adminHierarchyOnly ? adminForwardedReview : hierarchyPriya;
    const items = adminHierarchyOnly ? adminCompanyReviews.get(company.id) : hierarchyItems;
    const reports = addTemporaryReviewItems(items, original);
    await verifyTemporaryReview({ role, original, reports, companyId: company.id, requests, errors,
      viewport, navigate, evaluate, wait, tap, enterValue, until, send, screenshot });
    console.log(`PASS: ${role} reviews independent employee and temporary reports, opens the original photo, and returns the selected evidence on desktop and mobile.`);
    break scenarios;
  }
  if (adminHierarchyOnly) {
    const card = (id) => select('[data-admin-review-item="' + id + '"]');
    const employee = (item) => '(' + card(item.id) + ')?.querySelector("[data-admin-update=employee]")';
    const supervisorStrip = (item) => '(' + card(item.id) + ')?.querySelector("[data-admin-update=supervisor]")';
    const reject = (item) => '(' + card(item.id) + ')?.querySelector("button[aria-label=\'Not Approve\']")';
    const form = (item) => '(' + card(item.id) + ')?.querySelector("form")';
    const reason = (item) => '(' + form(item) + ')?.querySelector("textarea")';
    const decision = (item, stage) => '(' + card(item.id) + ')?.dataset.stage === ' + json(stage);
    const companyFilter = select('select[aria-label="Company"]');
    const sample = adminForwardedReview;
    const strip = (selector) => '(' + selector + ')?.innerText';
    await viewport(1366);
    await navigate('/tasks');
    await wait('(' + companyFilter + ')?.value === "all" && !!(' + employee(sample) + ') && !!(' + employee(adminSatelliteReview) + ')');
    assert.ok(await evaluate('!document.querySelector("#admin-reviews") && ' +
      'JSON.stringify(Array.from(document.querySelector("[class*=taskColumnHead]").children).map(el=>el.textContent.trim())) === ' +
      json(JSON.stringify(['S.No.', 'Task', 'Update', 'Actions']))));
    assert.ok(await evaluate(strip(employee(sample)) + '?.includes(' + json(sample.note) + ') && !' +
      strip(employee(sample)) + '?.includes(' + json(sample.employeeName) + ') && ' +
      strip(supervisorStrip(sample)) + '?.includes(' + json(adminForwardedSupervisorNote) + ') && ' +
      '!document.body.innerText.includes("A private Supervisor draft") && !(' + supervisorStrip(adminDirectReview) + ')'));
    const colors = await evaluate('[' + [employee(sample), employee(adminDirectReview), supervisorStrip(sample)]
      .map((s) => 'getComputedStyle(' + s + ').backgroundColor').join(', ') + ']');
    assert.equal(colors[0], colors[1]);
    assert.notEqual(colors[0], colors[2]);
    const companyReads = () => requests.filter(({ path, method }) => path === hierarchyPath && method === 'GET');
    assert.deepEqual(new Set(companyReads().map(({ scope }) => scope)), new Set([company.id, satelliteCompany.id]));
    const checkbox = (item) => '(' + card(item.id) + ')?.querySelector("input[type=checkbox]")';
    await click(checkbox(sample));
    await wait('!!(' + checkbox(adminSatelliteReview) + ')?.disabled');
    await enterValue(companyFilter, satelliteCompany.id);
    await wait('!!(' + card(adminSatelliteReview.id) + ') && !(' + card(sample.id) + ') && !(' + checkbox(adminSatelliteReview) + ')?.checked');
    await enterValue(companyFilter, 'all');
    await wait('!!(' + card(sample.id) + ') && !!(' + card(adminSatelliteReview.id) + ')');
    await navigate('/tasks?company=' + adminUnauthorizedCompanyId);
    await wait('(' + companyFilter + ')?.value === "all" && !!(' + card(sample.id) + ')');
    assert.ok(companyReads().every(({ scope }) => scope !== adminUnauthorizedCompanyId));
    await click(doneTab);
    await wait(decision(adminPreviouslyReturned, 'SUPERVISOR_REWORK') + ' && !(' + reject(adminPreviouslyReturned) + ')');
    assert.ok(await evaluate(bodyText('Retained Supervisor note from the submitted report.')));
    await click(activeTab);
    await wait('!!(' + employee(sample) + ')');
    await screenshot('admin-task-updates-desktop');
    await viewport(375);
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await navigate('/tasks');
    await wait(mobileWidthFits + ' && !!(' + employee(sample) + ')');
    await screenshot('admin-task-updates-mobile');
    const photo = '(' + card(sample.id) + ')?.querySelector("button[aria-label*=photo]")';
    await tap(photo, true);
    await until(() => requests.some(({ path, scope, finished }) =>
      path === hierarchyPath + '/items/' + sample.id + '/photo' && scope === company.id && finished), 'the scoped photo request was read');
    let photoId;
    await until(async () => {
      const { targetInfos } = await send('Target.getTargets');
      photoId = targetInfos.find(({ url }) => url.startsWith('blob:'))?.targetId;
      return Boolean(photoId);
    }, 'The photo opened in a new tab');
    await send('Target.closeTarget', { targetId: photoId });
    for (const [item, next] of [[sample, 'SUPERVISOR_REWORK'], [adminDirectReview, 'EMPLOYEE_REWORK']]) {
      await click(reject(item));
      await wait('!!(' + reason(item) + ') && document.activeElement === (' + reason(item) + ')');
      if (item === sample) await screenshot('admin-task-inline-rejection-mobile');
      await enterValue(reason(item), adminIndividualRemark);
      await click(buttonText(form(item), 'Not Approve'));
      if (item === adminDirectReview) {
        await wait(bodyText('Your permission for this review could not be verified.'));
        assert.equal(await evaluate('(' + reason(item) + ')?.value'), adminIndividualRemark);
        await click(buttonText(form(item), 'Not Approve'));
      }
      await wait(decision(item, next) + ' && !(' + reject(item) + ') && !(' + form(item) + ')');
    }
    assert.deepEqual(requests.filter(({ path, method }) => path === hierarchyPath + '/rejections' && method === 'POST')
      .map(({ body, scope }) => [body.itemId, scope]), [[sample.id, company.id], [adminDirectReview.id, company.id], [adminDirectReview.id, company.id]]);
    await click(checkbox(adminIndividualFirst));
    await click(checkbox(adminIndividualSecond));
    const actions = select('[aria-label="Review selection"]');
    await click(buttonText(actions, 'Bulk Not Approve'));
    const bulkSubmit = buttonText(openDialog, 'Bulk Not Approve');
    await wait('!!(' + bulkSubmit + ')');
    await click(field('Individual remarks', 'input'));
    for (const item of [adminIndividualFirst, adminIndividualSecond]) {
      await enterValue(select('dialog[open] textarea[name="' + item.id + '"]'), adminIndividualRemarks.get(item.id));
    }
    await click(bulkSubmit);
    const useLatest = buttonText(openDialog, 'Use latest review revisions');
    await wait('!!(' + useLatest + ') && !!(' + bulkSubmit + ')?.disabled');
    await click(useLatest);
    assert.equal(await evaluate('(' + select('dialog[open] textarea[name="' + adminIndividualSecond.id + '"]') + ')?.value'),
      adminIndividualRemarks.get(adminIndividualSecond.id));
    await click(bulkSubmit);
    await wait('!(' + openDialog + ') && ' + decision(adminIndividualFirst, 'SUPERVISOR_REWORK') + ' && ' +
      decision(adminIndividualSecond, 'EMPLOYEE_REWORK'));
    const bulkRequests = requests.filter(({ path, method }) => path === hierarchyPath + '/rejections/bulk' && method === 'POST');
    assert.equal(bulkRequests.length, 2);
    assert.notEqual(bulkRequests[0].body.requestKey, bulkRequests[1].body.requestKey);
    assert.ok(bulkRequests.every(({ scope, body }) => scope === company.id && body.items.length === 2));
    assert.deepEqual(errors, []);
    console.log('PASS: Admin desktop/mobile row layout, colors, scoped photo and both inline rejection routes, and revision-safe bulk rejection.');
    break scenarios;
  }
  if (hierarchyOnly) {
    await viewport(375);
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await navigate('/tasks');

    const reportControls = select('[role="group"][aria-label="Supervisor daily report"]');
    const reviewCard = (item, row = hierarchyReviewTask) =>
      rowControl(row, `ul[aria-label="Submitted employee updates"] > [data-review-evidence="${item.id}"]`);
    const employeeEvidence = (item, row) => `(${reviewCard(item, row)})?.querySelector('[data-message="employee"]')`;
    const approveAction = `Array.from(document.querySelectorAll('ul[aria-label="Tasks"] button'))
      .some((control) => (control.getAttribute('aria-label') || control.innerText).trim() === 'Approve')`;
    const submitReport = buttonText(reportControls, 'Submit Daily Report');
    const supervisorProgress = rowControl(hierarchyRetainedTask, '[data-message="supervisor-progress"]');
    const workingNote = 'Counted the outstanding stock in the retained assignment.';
    const doneNote = 'Finished the stock count after the report was submitted.';
    const progressText = (label, note) => `(${supervisorProgress})?.innerText.includes(${json(label)}) &&
      (${supervisorProgress})?.innerText.includes(${json(note)})`;
    const addNote = (container) => `(${container})?.querySelector('button[aria-label="Add Supervisor update"]')`;
    const retainedUpdate = addNote(listRow(hierarchyRetainedTask));
    const forwardedCard = reviewCard(hierarchyZoya, hierarchyForwardedTask);
    const evidencePhoto = (item, row) => `(${employeeEvidence(item, row)})?.querySelector('[aria-label^="Open update photo"]')`;
    const reviewPhoto = evidencePhoto(hierarchyZoya, hierarchyForwardedTask);
    const updateMeera = addNote(employeeEvidence(hierarchyMeera));
    const updateForwarded = addNote(employeeEvidence(hierarchyZoya, hierarchyForwardedTask));
    const rejectAction = (item, row) => `(${employeeEvidence(item, row)})?.querySelector('button[aria-label="Not Approve"]')`;
    const rejectPriya = rejectAction(hierarchyPriya);
    const rejectMeera = rejectAction(hierarchyMeera);
    const rejectForwarded = rejectAction(hierarchyZoya, hierarchyForwardedTask);
    const inlineEditor = (item, row) => `(${reviewCard(item, row)})?.querySelector('form')`;
    const messageForm = `(${forwardedCard})?.querySelector('form[aria-label="Supervisor update"]')`;
    const messageField = `(${messageForm})?.querySelector('textarea[aria-label="Supervisor message"]')`;
    const saveMessage = `(${messageForm})?.querySelector('button[aria-label="Save update"]')`;
    const closeMessage = `(${messageForm})?.querySelector('button[aria-label="Close update"]')`;
    const rejectionForm = inlineEditor(hierarchyPriya);
    const rejectionReason = `(${rejectionForm})?.querySelector('textarea')`;
    const rejectSubmit = buttonText(rejectionForm, 'Not Approve');
    const inlineEditorOpen = (form, field, label, action, evidence) => `(() => {
      const editor = ${form};
      const input = ${field};
      return editor && input && document.activeElement === input && !(${openDialog}) &&
        (${action})?.getAttribute('aria-expanded') === 'true' &&
        (input.getAttribute('aria-label') === ${json(label)} ||
          Array.from(input.labels ?? []).some((label) => label.innerText.trim() === ${json(label)})) &&
        editor.getBoundingClientRect().top >= (${evidence}).getBoundingClientRect().bottom - 1;
    })()`;
    const messageEditorOpen = inlineEditorOpen(messageForm, messageField, 'Supervisor message', updateForwarded,
      employeeEvidence(hierarchyZoya, hierarchyForwardedTask));
    const compactMessageEditor = `(() => {
      const field = ${messageField};
      const photo = ${photoControl(hierarchyForwardedTask)};
      const close = ${closeMessage};
      const save = ${saveMessage};
      if (!field || !photo || !close || !save) return false;
      const noteBounds = field.getBoundingClientRect();
      const [photoBounds, closeBounds, saveBounds] = [photo, close, save].map((control) => control.getBoundingClientRect());
      const { paddingInlineStart, paddingInlineEnd } = getComputedStyle(field);
      return field.rows === 1 && [photo, close, save].every((control) => control.innerText.trim() === '') &&
        [photoBounds, closeBounds, saveBounds].every((button) => button.top < noteBounds.bottom && noteBounds.top < button.bottom) &&
        photoBounds.right <= noteBounds.left + Number.parseFloat(paddingInlineStart) + 1 &&
        noteBounds.right - Number.parseFloat(paddingInlineEnd) <= closeBounds.left + 1 &&
        closeBounds.right <= saveBounds.left + 1 && ${mobileWidthFits};
    })()`;
    const writing = (suffix) => requests.filter(({ path, method }) => path === hierarchyPath + suffix && method === 'POST');
    const renderedStage = (item, stage, row) => `(${reviewCard(item, row)})?.querySelector('[data-stage="${stage}"]')`;
    const visibleTouchTarget = (control) => `(() => {
      const box = (${control})?.getBoundingClientRect();
      return box?.width >= 44 && box?.height >= 44;
    })()`;
    const dueWithBadge = (row, badge) => `(() => {
      const date = ${rowControl(row, '[class*="taskDue"] time')};
      const label = ${badge};
      if (!date || !label || date.getAttribute('datetime') !== ${json(row.dueDate)} ||
        date.closest('[class*="taskMeta"]') !== label.closest('[class*="taskMeta"]')) return false;
      const dateBox = date.getBoundingClientRect();
      const badgeBox = label.getBoundingClientRect();
      return dateBox.left >= badgeBox.right && dateBox.top < badgeBox.bottom && badgeBox.top < dateBox.bottom;
    })()`;
    const compactDueDates = `${dueWithBadge(hierarchyRetainedTask, importanceBadge(hierarchyRetainedTask))} &&
      ${dueWithBadge(hierarchyForwardedTask, rowControl(hierarchyForwardedTask, '[class*="forwardedBadge"]'))}`;
    const retainedAssistance = assistance(hierarchyRetainedTask);
    const assistanceBySerial = `!!(${retainedAssistance})?.closest('[class*="taskSerial"]') &&
      !(${assistance(hierarchyForwardedTask)}) && !(${assistance(hierarchyReviewTask)}) && !(${assistance(hierarchyTemporaryTask)})`;
    const temporaryGroup = rowControl(hierarchyTemporaryTask, `[role="group"][aria-label="Quick update for ${hierarchyTemporaryWorker.name}"]`);
    const mobileChoiceSizing = (group) => `(() => {
      const choices = Array.from((${group})?.querySelectorAll('button[data-option]') ?? []);
      return choices.length === 2 && choices.every((choice) => {
        const style = getComputedStyle(choice);
        return style.fontSize === '16px' && style.paddingInlineStart === '4px' && style.paddingInlineEnd === '4px' &&
          Math.abs(choice.getBoundingClientRect().height - 44) <= 1 && choice.scrollWidth <= choice.clientWidth + 1;
      });
    })()`;
    const assertForwardDialogCloses = async () => {
      const forward = forwardButton(hierarchyRetainedTask);
      await tap(forward);
      await wait(`(${openDialog})?.querySelector('h2')?.textContent.trim() === 'Forward task' &&
        (${openDialog}).innerText.includes(${json(hierarchyRetainedTask.title)})`);
      await click(buttonText(openDialog, 'Close'));
      await wait(`!(${openDialog}) && document.activeElement === (${forward})`);
      assert.deepEqual(writes(hierarchyRetainedTask), [], 'Closing the Forward dialog makes no write');
    };
    const compactAssigneeLabels = `(() => {
      const native = ${updateCell(hierarchyRetainedTask)};
      const temporary = (${updateCell(hierarchyTemporaryTask)})?.querySelector('[data-update-assignee]');
      const controls = ${temporaryGroup};
      return native && !native.querySelector('[data-update-assignee]') && !native.innerText.includes(${json(supervisor.name)}) &&
        temporary?.innerText.replace(/\\s+/g, ' ').trim() === ${json(`${hierarchyTemporaryWorker.name} Temporary`)} &&
        controls && temporary.getBoundingClientRect().bottom <= controls.getBoundingClientRect().top + 1;
    })()`;
    const supervisorHeader = select('[class*="taskColumnHead"]');
    const retainedTaskRow = rowControl(hierarchyRetainedTask, '[data-supervisor="true"]');
    const dividerCount = (row) => `Array.from((${row})?.children ?? []).slice(1).filter((cell) => {
      const line = getComputedStyle(cell, '::before');
      return line.content !== 'none' && Number.parseFloat(line.borderInlineStartWidth) === 1;
    }).length`;

    const forwardedUpdate = updateCell(hierarchyForwardedTask);
    const forwardedRecipient = forwardedRecipientLabel(hierarchyForwardedTask, zoya.name);
    const forwardedNameInEvidence = `(${forwardedUpdate})?.innerText.split(${json(zoya.name)}).length === 2 &&
      (${employeeEvidence(hierarchyZoya, hierarchyForwardedTask)})?.innerText.includes(${json(`${zoya.name}: ${hierarchyZoya.note}`)})`;
    const legacyUpdate = updateCell(hierarchyLegacyForwardedTask);
    const legacyRecipient = forwardedRecipientLabel(hierarchyLegacyForwardedTask, ordinary.name);
    const legacyEvidence = employeeEvidence(hierarchyLegacyEvidence, hierarchyLegacyForwardedTask);
    const legacyPublished = `(${legacyEvidence})?.innerText.includes(${json(`${ordinary.name}: ${hierarchyLegacyEvidence.note}`)}) &&
      (${legacyUpdate}).innerText.split(${json(ordinary.name)}).length === 2`;
    const authoritativeEmpty = `(${updateCell(hierarchyEmptyForwardedTask)})?.innerText.trim() === ''`;
    const forwardedRows = [hierarchyForwardedTask, hierarchyLegacyForwardedTask, hierarchyEmptyForwardedTask];
    const forwardedBadges = forwardedRows.map((row) => `${visibleForwardedBadgeCount(row)} === 1`).join(' && ');
    await wait(`${forwardedRecipient} && ${legacyRecipient} && !(${legacyEvidence}) && ${authoritativeEmpty} && ${forwardedBadges} &&
      !(${forwardedCard}) && !!(${rejectPriya}) &&
      !!(${updateButton(hierarchyRetainedTask, 'done')}) && !!(${updateButton(hierarchyRetainedTask, 'working')}) &&
      (${submitReport})?.disabled === true`);
    assert.ok(!requests.some(({ path }) => forwardedRows.some(({ id }) => path === `/api/tasks/${id}/assignment-history`)),
      'The recipient name is available from the task row before the Employee submits an update');
    await click(submitReport);
    assert.equal(writing('/report').length, 0, 'A missing retained-task update prevents report submission');
    assert.ok(await evaluate(`!(${reviewCard(hierarchyMeera)}) && !(${reviewCard(earlierHierarchyPriya)}) &&
      !(${supervisorProgress}) && !(${retainedUpdate}) && !(${approveAction}) &&
      !document.querySelector('#employee-reviews, section[aria-label="Retained tasks"]') &&
      !!(${reportControls})?.closest('section[aria-label="Task search and filters"]')`),
      'The table only shows published Employee evidence and hides retained note and approve controls');
    hierarchyMeeraPublished = true;
    hierarchyZoyaPublished = true;
    hierarchyLegacyPublished = true;
    await evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    await wait(`!!(${updateMeera}) && !!(${updateForwarded}) && ${forwardedNameInEvidence} && ${legacyPublished} &&
      ${authoritativeEmpty} && ${forwardedBadges} && (${submitReport})?.disabled === true`);
    const compactEvidence = `(() => {
      const original = ${employeeEvidence(hierarchyPriya)};
      const completed = ${employeeEvidence(hierarchyMeera)};
      const forwarded = ${employeeEvidence(hierarchyZoya, hierarchyForwardedTask)};
      const attachedPhoto = ${evidencePhoto(hierarchyPriya)};
      if (!original || !completed || !forwarded || original === completed) return false;
      const text = (strip) => strip.innerText.replace(/\\s+/g, ' ');
      return text(original).includes(${json(`${priya.name}: ${hierarchyPriya.note}`)}) &&
        original.querySelector('[data-update-age="old"]')?.textContent.trim() === 'Old' &&
        text(completed).includes(${json(`${meera.name}: ${hierarchyMeera.note}`)}) &&
        completed.querySelector('[data-update-age="today"]')?.textContent.trim() === 'Today' &&
        ${forwardedNameInEvidence} &&
        forwarded.querySelector('[data-update-age="today"]')?.textContent.trim() === 'Today' &&
        [original, completed, forwarded].every((strip) => !strip.querySelector('time, img, [data-update-status]') &&
          ['left', 'start'].includes(getComputedStyle(strip.querySelector('p')).textAlign) &&
          !['Updated', 'Published', 'Supervisor review'].some((label) => text(strip).includes(label))) &&
        !(${evidencePhoto(hierarchyMeera)}) &&
        attachedPhoto?.getAttribute('href') === ${json(hierarchyPriya.photoWebViewLink)} &&
        attachedPhoto.target === '_blank' && attachedPhoto.relList.contains('noopener') &&
        attachedPhoto.relList.contains('noreferrer') && !attachedPhoto.textContent.trim() &&
        (${reviewPhoto})?.textContent.trim() === '';
    })()`;
    const wrappedForwardedNote = `(() => {
      const note = (${employeeEvidence(hierarchyZoya, hierarchyForwardedTask)})?.querySelector('p');
      if (!note) return false;
      const { lineHeight, fontSize } = getComputedStyle(note);
      const singleLine = Number.parseFloat(lineHeight) || 1.2 * Number.parseFloat(fontSize);
      return note.clientHeight > singleLine + 1 && note.scrollWidth <= note.clientWidth + 1;
    })()`;
    assert.ok(await evaluate(`${compactEvidence} && !!(${updateForwarded}) &&
      (${updateForwarded}).innerText.trim() === '' && !(${updateButton(hierarchyForwardedTask, 'done')}) &&
      !(${updateButton(hierarchyForwardedTask, 'working')}) && !(${forwardButton(hierarchyForwardedTask)}) &&
      !!(${rejectMeera}) && !!(${rejectForwarded}) && (${rejectPriya}).innerText.trim() === '' &&
      (${rejectPriya}).getAttribute('title') === 'Not Approve' && (${rejectPriya}).getAttribute('aria-expanded') === 'false' &&
      !(${approveAction}) && ${mobileWidthFits}`),
    'Supervisor-assigned and forwarded rows show compact, separate Employee updates and their submission age');
    assert.ok(await evaluate(compactDueDates), 'Mobile dates align beside Important and Forwarded badges');
    assert.ok(await evaluate(`${forwardAtTaskEdge(hierarchyRetainedTask)} && ${mobileSupervisorStack(hierarchyRetainedTask, ['Assistance', 'Open task'])} &&
      ${mobileSupervisorStack(hierarchyForwardedTask, ['Open task'])} && ${mobileSupervisorStack(hierarchyTemporaryTask, ['Edit task'])}`),
    'Mobile Forward sits at the Task edge while the other icons stack below the row number');
    assert.ok(await evaluate(`${mobileChoiceSizing(actionGroup(hierarchyRetainedTask))} && ${mobileChoiceSizing(temporaryGroup)}`),
      'Mobile Done and Working use 16px labels without horizontal overflow');
    const retainedMeta = rowControl(hierarchyRetainedTask, '[class*="supervisorTaskMeta"]');
    assert.ok(await evaluate(`Math.abs((${actionGroup(hierarchyRetainedTask)}).getBoundingClientRect().top -
      (${retainedMeta}).getBoundingClientRect().bottom - 8) <= 1`),
    'The longer icon stack leaves the normal gap above the mobile update controls');
    assert.ok(await evaluate(`${compactAssigneeLabels} && ${forwardedNameInEvidence} && ${wrappedForwardedNote}`),
      'Mobile task rows label Temporary assignments and name the forwarded Employee once');
    assert.equal(await evaluate(dividerCount(retainedTaskRow)), 0, 'Mobile stacked rows omit desktop column dividers');
    await evaluate(`(${listRow(hierarchyRetainedTask)}).scrollIntoView({ block: 'center', behavior: 'instant' })`);
    await screenshot('supervisor-mobile-serial-actions');
    for (const control of [submitReport, updateButton(hierarchyRetainedTask, 'working')]) {
      assert.ok(await evaluate(visibleTouchTarget(control)), 'Update and report buttons provide a 44px mobile touch target');
    }
    assert.ok(await evaluate(assistanceBySerial), 'Only the Supervisor’s own assignment shows assistance beside its serial');
    await tap(retainedAssistance);
    await wait(`(${openDialog})?.querySelector('h2')?.textContent.trim() === 'Task assistance' &&
      (${openDialog}).innerText.includes(${json(hierarchyRetainedTask.title)}) &&
      (${openDialog}).innerText.includes(${json(users.admin.name)}) && !!(${openDialog}).querySelector('textarea')`);
    await click(buttonText(openDialog, 'Close'));
    await wait(`!(${openDialog})`);
    assert.ok(requests.some(({ path, method, scope }) => path === retainedAssistancePath && method === 'GET' && scope === company.id));
    assert.ok(!requests.some(({ path, method }) => path === retainedAssistancePath && method === 'POST'));
    await assertForwardDialogCloses();

    await tap(reviewPhoto, true);
    await wait(bodyText('Could not load the photo.'));
    await tap(reviewPhoto, true);
    let photoTabId;
    await until(async () => {
      const { targetInfos } = await send('Target.getTargets');
      photoTabId = targetInfos.find(({ type, url }) => type === 'page' && url.startsWith(`blob:${origin}/`))?.targetId;
      return Boolean(photoTabId);
    }, 'The authenticated Employee photo opens in a new tab');
    await send('Target.closeTarget', { targetId: photoTabId });
    assert.ok(await evaluate(`${compactEvidence} && ${mobileWidthFits}`));
    assert.equal(requests.filter(({ path, method, scope }) =>
      path === `${hierarchyPath}/items/${hierarchyZoya.id}/photo` && method === 'GET' && scope === company.id).length, 2);
    await screenshot('supervisor-hierarchy-photo-mobile');
    await viewport(1366);
    await send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await wait(`innerWidth === 1366 && ${compactEvidence} && ${compactDueDates} && ${assistanceBySerial} && ${mobileWidthFits}`);
    const desktopAssistanceSize = await evaluate(`(() => {
      const { width, height } = (${retainedAssistance}).getBoundingClientRect();
      return { width, height };
    })()`);
    assert.ok(desktopAssistanceSize.width >= 44 && Math.abs(desktopAssistanceSize.height - 28) <= 1,
      `Desktop Assistance keeps its width with a 28px height (${JSON.stringify(desktopAssistanceSize)})`);
    const desktopRowHeights = await evaluate(`(() => {
      const row = ${retainedTaskRow};
      const title = row.querySelector('[class*="taskTitle"]');
      const temporary = ${rowControl(hierarchyTemporaryTask, '[data-supervisor="true"]')};
      const style = getComputedStyle(row);
      const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
      const titleContent = Math.max(...Array.from(title.children, (child) => child.getBoundingClientRect().bottom)) - title.getBoundingClientRect().top;
      return {
        retained: row.getBoundingClientRect().height,
        expected: titleContent + padding,
        temporary: temporary.getBoundingClientRect().height,
      };
    })()`);
    assert.ok(Math.abs(desktopRowHeights.retained - desktopRowHeights.expected) <= 1 &&
      desktopRowHeights.temporary > desktopRowHeights.retained + 1,
    `The plain desktop row follows the Task content, and the Temporary label adds height (${JSON.stringify(desktopRowHeights)})`);
    assert.deepEqual(await evaluate(`Array.from(document.querySelector('[class*="taskColumnHead"]')?.children ?? [])
      .filter((column) => column.getBoundingClientRect().width > 0).map((column) => column.innerText.trim())`),
    ['S.No.', 'Task', 'Update', 'Actions']);
    const centeredUpdateContent = (row, content) => `(() => {
      const cell = (${updateCell(row)})?.getBoundingClientRect();
      const body = (${content})?.getBoundingClientRect();
      const maxWidth = 24 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
      return cell && body && body.width > 0 && body.width <= maxWidth + 1 &&
        Math.abs(cell.left + cell.width / 2 - body.left - body.width / 2) <= 2;
    })()`;
    assert.ok(await evaluate(`(() => {
      const update = (${supervisorHeader})?.children[2];
      if (!update) return false;
      const label = document.createRange();
      label.selectNodeContents(update);
      const center = ({ left, width }) => left + width / 2;
      return Math.abs(center(update.getBoundingClientRect()) - center(label.getBoundingClientRect())) <= 2;
    })() && ${dividerCount(supervisorHeader)} === 3 && ${dividerCount(retainedTaskRow)} === 3`),
    'Desktop headings and task rows have three vertical dividers and a centered Update heading');
    assert.ok(await evaluate(`${compactAssigneeLabels} && ${forwardedNameInEvidence} && ${wrappedForwardedNote} &&
      ${centeredUpdateContent(hierarchyRetainedTask, actionGroup(hierarchyRetainedTask))} &&
      ${centeredUpdateContent(hierarchyTemporaryTask, temporaryGroup)}`), 'Desktop Update controls are centered, compact, and labeled');
    await click(updateButton(hierarchyRetainedTask, 'working'));
    await wait(centeredUpdateContent(hierarchyRetainedTask, updateForm(hierarchyRetainedTask, 'working')));
    await closeInlineUpdate(hierarchyRetainedTask);
    assert.deepEqual(progressWrites(hierarchyRetainedTask), []);
    const forward = forwardButton(hierarchyRetainedTask);
    const open = openTask(hierarchyForwardedTask);
    const edit = rowControl(hierarchyTemporaryTask, 'a[title="Edit task"]');
    await assertWrappingForwardTitle(hierarchyRetainedTask);
    assert.ok(await evaluate(`(${supervisorActions(hierarchyForwardedTask)})?.contains(${open}) &&
      (${supervisorActions(hierarchyTemporaryTask)})?.contains(${edit})`));
    for (const icon of [forward, open, edit]) {
      assert.ok(await evaluate(`(${icon})?.getClientRects().length > 0 && (${icon}).innerText.trim() === '' &&
        !!(${icon}).getAttribute('aria-label')`), 'Task actions expose accessible names and render as icons');
    }
    await assertForwardDialogCloses();
    const assignmentDetails = select('section[aria-label="Assignment details"]');
    await click(open);
    await wait(`location.pathname === ${json(`/tasks/${hierarchyForwardedTask.id}/edit`)} &&
      (${assignmentDetails})?.innerText.includes(${json(hierarchyForwardedTask.title)}) && !document.querySelector('button[title="Save changes"]')`);
    await navigate('/tasks');
    await wait(`!!(${edit})`);
    await click(edit);
    await wait(`location.pathname === ${json(`/tasks/${hierarchyTemporaryTask.id}/edit`)} &&
      (${field('Task title')})?.value === ${json(hierarchyTemporaryTask.title)} && !!document.querySelector('button[title="Save changes"]')`);
    await navigate('/tasks');
    await wait(compactEvidence);
    await observePhotoPickerClicks();
    await evaluate('window.scrollTo({ top: 0, behavior: "instant" })');
    await screenshot('supervisor-hierarchy-desktop');
    await tap(updateForwarded);
    await wait(`${messageEditorOpen} && ${compactMessageEditor}`);
    await evaluate(`(${messageForm}).scrollIntoView({ block: 'center', behavior: 'instant' })`);
    await screenshot('supervisor-note-editor-desktop');
    await click(closeMessage);
    await wait(`!(${messageForm}) && document.activeElement === (${updateForwarded})`);
    assert.deepEqual(writing('/updates'), []);
    await viewport(375);
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });

    const supervisorNote = 'Verified the forwarded packing records.';
    const supervisorPhoto = 'forwarded-packing-verification.png';
    await tap(updateForwarded);
    await wait(`${messageEditorOpen} && ${compactMessageEditor} && !(${rejectionForm})`);
    await evaluate(`(${messageForm}).scrollIntoView({ block: 'center', behavior: 'instant' })`);
    await screenshot('supervisor-note-editor-mobile');
    await openPhotoFilePicker(hierarchyForwardedTask, 'gallery');
    await selectProgressPhoto(galleryInput(hierarchyForwardedTask), supervisorPhoto, evidencePng);
    await wait(`(${photoControl(hierarchyForwardedTask)})?.getAttribute('aria-label') === 'Change selected image'`);
    await enterValue(messageField, supervisorNote);
    const updateRevision = hierarchyZoya.revision;
    await click(saveMessage);
    const linkedNote = `(${forwardedCard})?.querySelector('[data-message="supervisor"]')`;
    const linkedNoteText = `(${linkedNote})?.querySelector('p')`;
    const linkedPhoto = `(${linkedNote})?.querySelector('button[aria-label="Open Supervisor update photo in new tab"]')`;
    await wait(`!(${messageForm}) && !(${openDialog}) && (${linkedNoteText})?.innerText.trim() === ${json(`${supervisor.name}: ${supervisorNote}`)} &&
      ['left', 'start'].includes(getComputedStyle(${linkedNoteText}).textAlign) && !(${linkedNote})?.querySelector('time, img') &&
      (${linkedPhoto})?.innerText.trim() === '' && !(${bodyText('Supervisor update saved.')})`);
    assert.ok(await evaluate(`(${employeeEvidence(hierarchyZoya, hierarchyForwardedTask)}).innerText.includes(${json(hierarchyZoya.note)}) &&
      !(${employeeEvidence(hierarchyZoya, hierarchyForwardedTask)}).innerText.includes(${json(supervisorNote)})`));
    const [savedSupervisorNote] = writing('/updates');
    assert.equal(writing('/updates').length, 1);
    assert.match(savedSupervisorNote.contentType, /^multipart\/form-data;/);
    assert.deepEqual(savedSupervisorNote.body, {
      itemId: hierarchyZoya.id, revision: String(updateRevision), message: supervisorNote,
      requestKey: savedSupervisorNote.body.requestKey, photo: photoPayload(supervisorPhoto, evidencePng),
    });
    const savedNoteEvent = hierarchyZoya.events.findLast(({ type }) => type === 'SUPERVISOR_UPDATE');
    photoTabId = undefined;
    await tap(linkedPhoto, true);
    await until(async () => {
      const { targetInfos } = await send('Target.getTargets');
      photoTabId = targetInfos.find(({ type, url }) => type === 'page' && url.startsWith(`blob:${origin}/`))?.targetId;
      return Boolean(photoTabId);
    }, 'The authenticated Supervisor note photo opens in a new tab');
    await send('Target.closeTarget', { targetId: photoTabId });
    assert.ok(requests.some(({ path, method, scope }) =>
      path === `${hierarchyPath}/events/${savedNoteEvent.id}/photo` && method === 'GET' && scope === company.id));

    const rejectionEditorOpen = inlineEditorOpen(rejectionForm, rejectionReason, 'Rejection reason', rejectPriya, employeeEvidence(hierarchyPriya));
    await tap(rejectPriya);
    await wait(`${rejectionEditorOpen} && (${rejectionReason}).required && !!(${rejectSubmit}) && !(${messageForm})`);
    await click(rejectSubmit);
    await enterValue(rejectionReason, '   ');
    await click(rejectSubmit);
    assert.deepEqual(writing('/rejections'), [], 'A blank or whitespace-only reason does not submit a rejection');
    await click(buttonText(rejectionForm, 'Cancel'));
    await wait(`!(${rejectionForm}) && (${rejectPriya})?.getAttribute('aria-expanded') === 'false' && document.activeElement === (${rejectPriya})`);
    assert.deepEqual(writing('/rejections'), [], 'Cancel leaves the review unchanged');
    await tap(rejectPriya);
    await wait(`${rejectionEditorOpen} && (${rejectionReason}).value === ''`);
    const rejectionRevision = hierarchyPriya.revision;
    await enterValue(rejectionReason, ` ${hierarchySupervisorRemark} `);
    await click(rejectSubmit);
    const rejectionCard = `(${reviewCard(hierarchyPriya)})?.querySelector('[data-message="rejection"]')`;
    await wait(`!!(${renderedStage(hierarchyPriya, 'EMPLOYEE_REWORK')}) &&
      (${rejectionCard})?.innerText.trim() === ${json(`Supervisor: ${hierarchySupervisorRemark}`)} &&
      !(${rejectionCard})?.querySelector('time') && !(${rejectionForm}) && !(${rejectPriya}) &&
      !!(${renderedStage(hierarchyMeera, 'SUPERVISOR_REVIEW')}) && ${compactEvidence}`);
    assert.deepEqual(writing('/rejections').map(({ body, scope }) => ({
      itemId: body.itemId, revision: body.revision, remark: body.remark, scope,
    })), [{ itemId: hierarchyPriya.id, revision: rejectionRevision, remark: hierarchySupervisorRemark, scope: company.id }]);

    const temporaryDone = buttonText(temporaryGroup, 'Done');
    const temporaryWorking = buttonText(temporaryGroup, 'Working');
    const temporaryNote = 'Casey checked the final courier manifest.';
    const temporaryCompletion = 'Casey confirmed the courier manifest is complete.';
    const temporaryPhoto = 'courier-manifest.png';
    await wait(`!!(${temporaryWorking}) && !!(${temporaryDone}) && (${listRow(hierarchyTemporaryTask)})?.innerText.includes(${json(hierarchyTemporaryWorker.name)}) &&
      (${listRow(hierarchyTemporaryTask)}).innerText.includes('Temporary')`);
    for (const [choice, button, note] of [['working', temporaryWorking, temporaryNote], ['done', temporaryDone, temporaryCompletion]]) {
      const noteField = updateNote(hierarchyTemporaryTask, choice);
      await click(button);
      await wait(`(${noteField})?.required && (${saveUpdate(hierarchyTemporaryTask)})?.disabled &&
        !!(${photoControl(hierarchyTemporaryTask)})`);
      if (choice === 'working') {
        await openPhotoFilePicker(hierarchyTemporaryTask, 'gallery');
        await selectProgressPhoto(galleryInput(hierarchyTemporaryTask), temporaryPhoto, evidencePng);
        await wait(`(${selectedPhoto(hierarchyTemporaryTask)})?.title === ${json(temporaryPhoto)} && (${saveUpdate(hierarchyTemporaryTask)})?.disabled`);
      }
      await enterValue(noteField, note);
      await click(saveUpdate(hierarchyTemporaryTask));
      await wait(choice === 'working' ? `!!(${temporaryWorking})` : `!(${listRow(hierarchyTemporaryTask)})`);
    }
    assert.ok(await evaluate(`(${submitReport})?.disabled === true`));
    const temporaryWrites = requests.filter(({ path, method }) =>
      path === `/api/tasks/${hierarchyTemporaryTask.id}/temporary-assignments/${hierarchyTemporaryWorker.assignmentId}/progress` && method === 'POST');
    assert.deepEqual(temporaryWrites.map(({ body }) => ({ action: body.action, note: body.note })), [
      { action: 'PROGRESS', note: temporaryNote }, { action: 'COMPLETED', note: temporaryCompletion },
    ]);
    assert.match(temporaryWrites[0].contentType, /^multipart\/form-data;/);
    assert.deepEqual(temporaryWrites[0].body.photo, photoPayload(temporaryPhoto, evidencePng));
    assert.equal(temporaryWrites[1].contentType, 'application/json');
    assert.ok(!Object.hasOwn(temporaryWrites[1].body, 'photo'));
    assert.deepEqual(progressWrites(hierarchyTemporaryTask), []);

    await click(updateButton(hierarchyRetainedTask, 'working'));
    await wait(`(${updateNote(hierarchyRetainedTask, 'working')})?.required && (${saveUpdate(hierarchyRetainedTask)})?.disabled &&
      !!(${photoControl(hierarchyRetainedTask)})`);
    await enterValue(updateNote(hierarchyRetainedTask, 'working'), workingNote);
    await click(saveUpdate(hierarchyRetainedTask));
    await wait(`${progressText('Working', workingNote)} && (${submitReport})?.disabled === false && !(${retainedUpdate})`);
    assert.ok(await evaluate(`!!(${supervisorProgress})?.querySelector('time[datetime="${progressHistory.get(hierarchyRetainedTask.id)[0].recordedAt}"]')`));
    assert.equal(writing('/updates').length, 1, 'The retained Working update uses standard progress and unlocks the report');
    assert.equal(writing('/report').length, 0);

    const beforeReport = requests.length;
    await tap(submitReport);
    const submitting = buttonText(reportControls, 'Submitting…');
    await wait(`(${submitting})?.disabled && !!(${renderedStage(hierarchyMeera, 'SUPERVISOR_REVIEW')})`);
    await until(() => writing('/report').length === 1, 'One report request is pending');
    await click(submitting);
    assert.equal(writing('/report').length, 1, 'A pending report prevents duplicate requests');
    hierarchyReportRequest.release();
    await wait(`${bodyText('Daily report submitted')} && !!(${renderedStage(hierarchyMeera, 'ADMIN_REVIEW')}) &&
      !!(${renderedStage(hierarchyZoya, 'ADMIN_REVIEW', hierarchyForwardedTask)}) &&
      !(${updateForwarded}) && ${progressText('Working', workingNote)} &&
      !(${retainedUpdate}) && !(${rejectMeera}) && !(${rejectForwarded}) && !(${approveAction}) && ${mobileWidthFits}`);
    await until(() => requests.slice(beforeReport).some(({ path, method, finished }) => path === hierarchyPath && method === 'GET' && finished) &&
      requests.slice(beforeReport).some(({ path, method, finished }) => path === '/api/tasks' && method === 'GET' && finished),
    'A successful report refreshes both reviews and the task list');
    assert.deepEqual(hierarchyReport.decisions.filter(({ itemId }) => itemId).map(({ itemId }) => itemId).sort(),
      [hierarchyMeera.id, hierarchyZoya.id].sort());
    assert.ok(!hierarchyReport.decisions.some(({ taskId }) => taskId === hierarchyRetainedTask.id));

    hierarchyLegacyForwardedTask.status = 'COMPLETED';
    await click(updateButton(hierarchyRetainedTask, 'done'));
    await wait(`(${updateNote(hierarchyRetainedTask, 'done')})?.required && (${saveUpdate(hierarchyRetainedTask)})?.disabled &&
      !!(${photoControl(hierarchyRetainedTask)})`);
    const retainedPhoto = 'stock-count.png';
    await openPhotoFilePicker(hierarchyRetainedTask, 'gallery');
    await selectProgressPhoto(galleryInput(hierarchyRetainedTask), retainedPhoto, evidencePng);
    await wait(`(${selectedPhoto(hierarchyRetainedTask)})?.title === ${json(retainedPhoto)} && (${saveUpdate(hierarchyRetainedTask)})?.disabled`);
    await enterValue(updateNote(hierarchyRetainedTask, 'done'), doneNote);
    await click(saveUpdate(hierarchyRetainedTask));
    await wait(`!(${listRow(hierarchyRetainedTask)})`);
    await click(doneTab);
    await wait(`${progressText('Done', doneNote)} &&
      !(${supervisorProgress})?.innerText.includes(${json(workingNote)}) &&
      ${legacyPublished} && ${visibleForwardedBadgeCount(hierarchyLegacyForwardedTask)} === 1 &&
      ${mobileWidthFits}`);
    assert.deepEqual(progressWrites(hierarchyRetainedTask).map(({ body }) => ({ action: body.action, note: body.note })), [
      { action: 'PROGRESS', note: workingNote }, { action: 'COMPLETED', note: doneNote },
    ]);
    const [workingWrite, doneWrite] = progressWrites(hierarchyRetainedTask);
    assert.equal(workingWrite.contentType, 'application/json');
    assert.ok(!Object.hasOwn(workingWrite.body, 'photo'));
    assert.match(doneWrite.contentType, /^multipart\/form-data;/);
    assert.deepEqual(doneWrite.body.photo, photoPayload(retainedPhoto, evidencePng));
    await viewport(1366);
    await send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await wait(`innerWidth === 1366 && ${progressText('Done', doneNote)} && ${mobileWidthFits}`);
    await screenshot('supervisor-latest-progress-desktop');
    assert.ok(await evaluate(`!(${submitReport})`), 'Updating an existing task does not reopen the submitted report');
    await click(activeTab);
    const refreshTasks = select('button[title="Refresh tasks"]');
    await wait(`(${activeTab})?.getAttribute('aria-selected') === 'true' &&
      (${refreshTasks})?.disabled === false && !(${listRow(hierarchyLateSupervisorTask)})`);
    hierarchyPendingFollowUp = true;
    await click(refreshTasks);
    await wait(`!!(${listRow(hierarchyLateSupervisorTask)}) && (${submitReport})?.disabled && !(${reportControls})?.querySelector('[role="status"]')`);
    await screenshot('supervisor-follow-up-report-desktop');
    await viewport(375);
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    const lateSupervisorNote = 'Checked the revised inventory counts.';
    await click(updateButton(hierarchyLateSupervisorTask, 'working'));
    await enterValue(updateNote(hierarchyLateSupervisorTask, 'working'), lateSupervisorNote);
    await click(saveUpdate(hierarchyLateSupervisorTask));
    await wait(`(${submitReport})?.disabled === false && ${mobileWidthFits}`);
    await screenshot('supervisor-follow-up-report-mobile');
    await tap(submitReport);
    await wait(`${bodyText('Daily report submitted')} && !(${submitReport}) &&
      (${reportControls})?.querySelector('time')?.getAttribute('datetime') === ${json(`${hierarchyToday}T07:00:00.000Z`)}`);
    assert.equal(writing('/report').length, 2);
    assert.notEqual(writing('/report')[0].body.requestKey, writing('/report')[1].body.requestKey);
    assert.deepEqual(progressWrites(hierarchyLateSupervisorTask).map(({ body }) => ({ action: body.action, note: body.note })),
      [{ action: 'PROGRESS', note: lateSupervisorNote }]);

    await switchRole('employee', '/tasks');
    const employeeRemark = (row) => rowControl(row, '[aria-label="Task returned for update"]');
    const latestReworkUpdate = rowControl(hierarchyReviewTask, '[aria-label="Latest update"]');
    const latestAdminUpdate = rowControl(hierarchyAdminTask, '[aria-label="Latest update"]');
    const reworkSavedReminder = bodyText('Fresh update saved. Submit your Daily Update when ready.');
    const originalReceipt = structuredClone(hierarchyReceipt);
    await wait(`(${employeeRemark(hierarchyReviewTask)})?.innerText.includes(${json(hierarchySupervisorRemark)}) &&
      (${employeeRemark(hierarchyAdminTask)})?.innerText.includes(${json(hierarchyAdminRemark)}) &&
      (${latestAdminUpdate})?.innerText.includes(${json(hierarchyAdmin.note)}) && ${dailyCount('0/1')} &&
      ${activeEmployeeQuickChoices(hierarchyReviewTask)}`);
    assert.ok(await evaluate(`(${employeeRemark(hierarchyReviewTask)}).innerText.trim() === ${json(`Supervisor: ${hierarchySupervisorRemark}`)} &&
      (${employeeRemark(hierarchyAdminTask)}).innerText.includes('Not approved by Admin') &&
      (${employeeRemark(hierarchyAdminTask)}).innerText.includes('Fresh update required after the next Kolkata rollover.') &&
      !(${actionGroup(hierarchyAdminTask)}) && (${dailySubmit})?.disabled && ${mobileWidthFits}`));
    await screenshot('employee-same-day-rework-mobile');

    const workingRework = 'Recounted dispatch parcels with the Supervisor’s notes.';
    const doneRework = 'Rechecked all three labels and matched the dispatch count.';
    for (const [choice, note] of [['working', workingRework], ['done', doneRework]]) {
      await click(updateButton(hierarchyReviewTask, choice));
      await wait(`!!(${updateNote(hierarchyReviewTask, choice)})`);
      await enterValue(updateNote(hierarchyReviewTask, choice), note);
      await click(saveUpdate(hierarchyReviewTask));
      await wait(`${dailyCount('1/1')} && ${activeEmployeeQuickChoices(hierarchyReviewTask)} &&
        (${dailySubmit})?.disabled === false && !(${actionGroup(hierarchyAdminTask)}) &&
        (${latestReworkUpdate})?.innerText.includes(${json(note)}) &&
        (${latestReworkUpdate}).innerText.includes(${json(choice === 'working' ? 'Working' : 'Done')}) &&
        (${employeeRemark(hierarchyReviewTask)})?.innerText.trim() === ${json(`Supervisor: ${hierarchySupervisorRemark}`)} &&
        !(${reworkSavedReminder})`);
    }
    assert.deepEqual(progressWrites(hierarchyReviewTask).map(({ body }) => ({ action: body.action, note: body.note })), [
      { action: 'PROGRESS', note: workingRework }, { action: 'COMPLETED', note: doneRework },
    ]);
    assert.deepEqual(dailySubmitRequests(), [], 'Saving either replacement does not resubmit the Daily Update');
    await click(dailySubmit);
    await wait(`${bodyText('Rework could not be submitted. Try again.')} && (${dailySubmit})?.disabled === false`);
    assert.equal(await evaluate(bodyText('Your updates are auto saved. Thank you!')), false,
      'A frozen original receipt is not confirmation of same-day rework');
    assert.deepEqual(hierarchyEmployeeDailySummary().receipt, originalReceipt);

    const beforeResubmit = requests.length;
    await click(dailySubmit);
    await wait(`${bodyText('Your updates are auto saved. Thank you!')} && ${dailyCount('2/2')} &&
      (${dailySubmit})?.disabled && !(${listRow(hierarchyReviewTask)}) && !(${actionGroup(hierarchyAdminTask)})`);
    await until(() => requests.slice(beforeResubmit).some(({ path, method, finished }) =>
      path === hierarchyPath && method === 'GET' && finished), 'Same-day resubmission refreshes published reviews');
    assert.deepEqual(hierarchyEmployeeDailySummary().receipt, originalReceipt);
    assert.deepEqual(dailySubmitRequests().map(({ body }) => body), [{ localDate: hierarchyToday }, { localDate: hierarchyToday }]);

    await click(doneTab);
    await wait(`(${latestReworkUpdate})?.innerText.includes(${json(doneRework)}) &&
      (${latestReworkUpdate}).innerText.includes('Submitted') && !(${actionGroup(hierarchyReviewTask)})`);
    await click(activeTab);

    const lateUpdate = rowControl(hierarchyLateForwardedTask, '[aria-label="Latest update"]');
    const frozenAdminTask = `!!(${listRow(hierarchyAdminTask)}) && !(${actionGroup(hierarchyAdminTask)})`;
    await wait(`${frozenAdminTask} && !(${listRow(hierarchyLateForwardedTask)}) && (${refreshTasks})?.disabled === false`);
    hierarchyLateForwarded = true;
    await click(refreshTasks);
    await wait(`${dailyCount('0/1')} && (${dailySubmit})?.disabled && ${frozenAdminTask} &&
      ${activeEmployeeQuickChoices(hierarchyLateForwardedTask)} && !(${lateUpdate})`);
    const lateWorking = 'Started checking the newly forwarded courier confirmations.';
    const lateDone = 'Checked all newly forwarded courier confirmations.';
    for (const [choice, note] of [['working', lateWorking], ['done', lateDone]]) {
      const field = updateNote(hierarchyLateForwardedTask, choice);
      await click(updateButton(hierarchyLateForwardedTask, choice));
      await wait(`(${field})?.required && (${saveUpdate(hierarchyLateForwardedTask)})?.disabled`);
      await enterValue(field, note);
      await click(saveUpdate(hierarchyLateForwardedTask));
      await wait(`${dailyCount('1/1')} && (${dailySubmit})?.disabled === false && ${frozenAdminTask} &&
        ${activeEmployeeQuickChoices(hierarchyLateForwardedTask)} && (${lateUpdate})?.innerText.includes(${json(note)}) &&
        !(${lateUpdate}).innerText.includes('Submitted')`);
    }
    assert.deepEqual(progressWrites(hierarchyLateForwardedTask).map(({ body }) => ({ action: body.action, note: body.note })), [
      { action: 'PROGRESS', note: lateWorking }, { action: 'COMPLETED', note: lateDone },
    ]);
    assert.equal(dailySubmitRequests().length, 2, 'Saving the late update does not publish the Daily Update');
    assert.deepEqual(hierarchyEmployeeDailySummary().receipt, originalReceipt);
    await click(dailySubmit);
    await wait(`${dailyCount('2/2')} && (${dailySubmit})?.disabled && ${frozenAdminTask} && !(${listRow(hierarchyLateForwardedTask)})`);
    assert.deepEqual(dailySubmitRequests().at(-1)?.body, { localDate: hierarchyToday });
    assert.equal(dailySubmitRequests().length, 3);
    assert.deepEqual(hierarchyEmployeeDailySummary().receipt, originalReceipt);
    await click(doneTab);
    await wait(`(${lateUpdate})?.innerText.includes(${json(lateDone)}) && (${lateUpdate}).innerText.includes('Submitted') &&
      !(${actionGroup(hierarchyLateForwardedTask)})`);
    await click(activeTab);

    hierarchyEmployeeDay = 1;
    await evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    await wait(`${dailyCount('0/2')} && (${updateButton(hierarchyAdminTask, 'working')})?.disabled === false &&
      (${employeeRemark(hierarchyAdminTask)})?.innerText.includes('Fresh update required.')`);
    await click(updateButton(hierarchyAdminTask, 'working'));
    await wait(`!!(${updateNote(hierarchyAdminTask, 'working')})`);
    const freshNote = 'Recounted the parcels with the seal exceptions.';
    await enterValue(updateNote(hierarchyAdminTask, 'working'), freshNote);
    await click(saveUpdate(hierarchyAdminTask));
    await wait(`${dailyCount('1/2')} && (${dailySubmit})?.disabled &&
      (${latestAdminUpdate})?.innerText.includes(${json(freshNote)}) && (${latestAdminUpdate}).innerText.includes('Working') &&
      (${employeeRemark(hierarchyAdminTask)})?.innerText.includes(${json(hierarchyAdminRemark)}) &&
      !(${employeeRemark(hierarchyAdminTask)}).innerText.includes('Fresh update required.') && !(${reworkSavedReminder})`);
    assert.deepEqual(progressWrites(hierarchyAdminTask).map(({ body }) => ({ action: body.action, note: body.note })), [
      { action: 'PROGRESS', note: freshNote },
    ]);
    assert.equal(dailySubmitRequests().length, 3, 'Saving the next-day Admin replacement does not submit the Daily Update');

    await click(doneTab);
    await wait(`(${doneTab})?.getAttribute('aria-selected') === 'true' && !!(${listRow(employeeDone)})`);
    assert.ok(await evaluate(`!(${listRow(hierarchyFinishedTask)})`));
    await navigate('/tasks?taskId=' + hierarchyFinishedTask.id);
    await wait(`Array.from(document.querySelectorAll('a')).some((link) => link.textContent.trim() === 'View task history' &&
      link.getAttribute('href') === '/tasks/${hierarchyFinishedTask.id}/edit') && !(${listRow(hierarchyFinishedTask)})`);
    assert.deepEqual(errors, []);
    console.log('PASS: Supervisor task columns, forwarded Employee evidence, native and Temporary progress, same-day Supervisor report follow-up, Employee rework and late forwards, and next-day Admin rework.');
    break scenarios;
  }
  if (photosOnly) {
    await viewport(375);
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await navigate('/tasks');
    await runPhotoScenarios();
    await viewport(1366);
    await switchRole('supervisor', '/tasks/' + progressTask.id + '/edit');
    await verifyLegacyHistoryPhoto();
    await screenshot('supervisor-progress-photo-history-desktop');
    assert.deepEqual(errors, []);
    console.log('PASS: gallery, desktop camera, native picker simulation, photo validation, multipart retry and saved photo history.');
    break scenarios;
  }

  await viewport(1366);
  await navigate('/tasks');
  await wait(`!!(${forwardButton(handoff)}) && !!(${listRow(legacy)})`);
  await wait(`(${activeTab})?.getAttribute('aria-selected') === 'true' && !(${listRow(supervisorDone)})`);
  await click(doneTab);
  await wait(`(${doneTab})?.getAttribute('aria-selected') === 'true' &&
    (${taskStatusBadge(supervisorDone)})?.innerText.includes('Completed') && !(${listRow(handoff)})`);
  await click(activeTab);
  await wait(`!!(${listRow(handoff)})`);
  assert.ok(await evaluate(`!(${taskLocationLine(handoff, `${dispatchShop.name} · ${dispatch.name}`)}) &&
    !(${taskLocationLine(denied, dispatchShop.name)}) && !(${taskLocationLine(legacy, packing.name)}) &&
    !document.querySelector('ul[aria-label="Tasks"]').innerText.includes('Reference ID:')`));
  await assertSupervisorControls(handoff, denied);
  await assertDetailActionLayout(denied, 'Open task');
  await assertDetailActionLayout(undatedTeamTask, 'Edit task');
  await screenshot('supervisor-detail-actions-desktop');
  await viewport(375);
  await wait(`document.querySelector('.dashboard-sidebar')?.getBoundingClientRect().right <= 1`);
  await assertDetailActionLayout(denied, 'Open task', true);
  await assertDetailActionLayout(undatedTeamTask, 'Edit task', true);
  await evaluate(`(${listRow(denied)}).scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await screenshot('supervisor-detail-actions-mobile');
  await viewport(1366);
  await evaluate(`window.scrollTo({ top: 0, behavior: 'instant' })`);
  assert.ok(await evaluate(`!(${listRow(progressTask)}).innerText.includes('Assigned by:') &&
    !(${listRow(handoff)}).innerText.includes('Assigned by:')`), 'Supervisor cards omit the assigner line');
  assert.ok(
    await evaluate(
      `${noStartAction} && ${noInProgressBadge(legacy)} && ${noInProgressBadge(handoff)}`,
    ),
  );
  assert.ok(
    await evaluate(
      `!(${forwardButton(denied)}) && !(${forwardButton(legacy)})`,
    ),
  );
  assert.ok(
    await evaluate(
      `!(${containsForwarding(listRow(progressTask))}) && !(${forwardButton(progressTask)})`,
    ),
  );
  assert.ok(
    await evaluate(`!(${containsForwarding(listRow(handoff))})`),
  );
  await assertTaskCardLayout(progressTask);
  await openInlineUpdate(progressTask, 'done');
  await enterValue(updateNote(progressTask, 'done'), 'Discard this supervisor draft.');
  await closeInlineUpdate(progressTask);
  await openInlineUpdate(progressTask, 'done');
  assert.equal(await evaluate(`(${updateNote(progressTask, 'done')})?.value`), '');
  await closeInlineUpdate(progressTask);
  assert.deepEqual(progressWrites(progressTask), []);
  const listSearch = select(
    'input[placeholder="Search tasks or reference ID"]',
  );
  const pageSize = select('nav[aria-label="Tasks pagination"] select');
  await enterValue(listSearch, 'Dispatch');
  await enterValue(pageSize, '10');
  await wait(
    `document.querySelectorAll('ul[aria-label="Tasks"] > li').length === 10 && !!(${forwardButton(handoff)})`,
  );
  await click(forwardButton(handoff));
  await wait(`!!(${search}) && document.activeElement === (${search})`);
  await wait(
    `!!(${eligibleEmployees}) && (${hasCandidate(priya)})?.disabled === false`,
  );
  assert.equal(candidateCalls(undefined)[0].scope, company.id);
  assert.ok(
    await evaluate(
      `(${search}).value === '' && !(${hasCandidate(packer)}) && !(${hasCandidate(supervisor)})`,
    ),
  );
  assert.ok(
    await evaluate(`!(${openDialog}).innerText.includes(${json(priya.id)})`),
  );
  await screenshot('supervisor-forward-desktop');
  await closeDialog();
  await wait(`document.activeElement === (${forwardButton(handoff)})`);
  await click(forwardButton(handoff));
  await wait(`(${hasCandidate(priya)})?.disabled === false`);

  await click(buttonText(employeePages, 'Next'));
  await wait(`!!(${hasCandidate(zoya)}) && !(${hasCandidate(priya)})`);
  assert.ok(candidateCalls(undefined).some(({ query }) => query.page === '2'));
  await click(buttonText(employeePages, 'Previous'));
  await wait(
    `(${hasCandidate(priya)})?.disabled === false && !(${hasCandidate(zoya)})`,
  );

  await enterValue(search, '@slow');
  await until(
    () => candidateCalls('slow').length === 1,
    'slow search reaches the candidate endpoint',
  );
  await enterValue(search, '@mee');
  await wait(`(${hasCandidate(meera)})?.disabled === false`);
  slowSearch.release();
  await until(
    () => candidateCalls('slow')[0]?.finished,
    'obsolete search settles',
  );
  assert.ok(
    await evaluate(`!!(${hasCandidate(meera)}) && !(${hasCandidate(stale)})`),
  );
  assert.equal(candidateCalls('mee')[0].scope, company.id);
  await enterValue(search, '@nad');
  await wait(`!!(${hasCandidate(stale)})`);
  await evaluate(`(${hasCandidate(stale)}).focus()`);
  await pressKey('Enter', 13);
  await wait(`/already assigned/i.test((${openDialog})?.innerText || '')`);
  assert.deepEqual(writes()[0].body, { employeeId: stale.id });
  await enterValue(search, '@missing');
  await wait(
    `/no (eligible|matching) employees|no employees match/i.test((${openDialog})?.innerText || '')`,
  );
  await enterValue(search, '@' + retryQuery);
  await wait(
    `(${alert})?.textContent.includes('Temporary candidate lookup failure')`,
  );
  const retry = buttonText(openDialog, 'Try search again');
  await click(retry);
  await wait(`!!(${hasCandidate(zoya)})`);
  await click(hasCandidate(zoya));
  await wait(
    `(${alert})?.textContent.includes('Completed tasks cannot be forwarded')`,
  );
  await enterValue(search, '');
  await wait(`(${hasCandidate(priya)})?.disabled === false`);
  await evaluate(
    `(() => { const button = ${hasCandidate(priya)}; button.scrollIntoView({ block: 'nearest' }); button.click(); button.click(); })()`,
  );
  await until(() => writes().length === 3, 'one forward POST while the candidate is pending');
  assert.deepEqual(writes()[2].body, { employeeId: priya.id });
  assert.equal(writes()[2].scope, company.id);
  assert.ok(await evaluate(`!!(${forwardButton(handoff)}) && !(${containsForwarding(listRow(handoff))})`));
  firstWrite.release();
  await wait(
    `${containsForwarding(listRow(handoff))} && !(${forwardButton(handoff)}) && !(${search}) && (${openDialog})?.innerText.includes('Task forwarded to')`,
  );
  assert.equal(writes().length, 3);
  await closeDialog();
  await wait(
    `document.activeElement === (${listRow(handoff)}).querySelector('h2 a') ||
      document.activeElement === (${listSearch})`,
  );
  await wait(forwardedRecipientLabel(handoff, priya.name));
  assert.ok(!requests.some(({ path }) => path === `/api/tasks/${handoff.id}/assignment-history`),
    'Supervisor rows show the stored forward recipient without loading assignment history');
  assert.ok(await evaluate(`${visibleForwardedBadgeCount(handoff)} === 1 && !(${supervisorStatusIsVisible(handoff)}) &&
    (${activeTab})?.getAttribute('aria-selected') === 'true' && !!(${openTask(handoff)}) &&
    !(${updateButton(handoff, 'done')}) && !(${updateButton(handoff, 'working')})`),
  'Desktop active handoff shows one Forwarded badge with neither a progress status nor progress actions');
  await evaluate(`window.scrollTo({ top: 0, behavior: 'instant' })`);
  await screenshot('supervisor-task-layout-desktop');
  const supervisorScope = select('select[aria-label="Task scope"]');
  await enterValue(supervisorScope, 'mine');
  await until(
    () => requests.some(({ path, query, finished }) => path === '/api/tasks' && query.work === 'mine' && finished),
    'Supervisor own-task filter request',
  );
  await wait(`${containsForwarding(listRow(handoff))}`);
  await enterValue(supervisorScope, 'all');
  assert.ok(
    await evaluate(
      `(${listSearch}).value === 'Dispatch' && (${pageSize}).value === '10'`,
    ),
  );

  const nextPage = select('button[aria-label="Next page"]');
  await wait(
    `(${nextPage})?.disabled === false && document.querySelectorAll('ul[aria-label="Tasks"] > li').length === 10`,
  );
  await click(nextPage);
  await wait(bodyText('Dispatch archive 8'));
  await click(select('button[aria-label="Previous page"]'));
  await wait(
    `!!(${forwardButton(mobileTask)}) && (${listSearch}).value === 'Dispatch'`,
  );

  await viewport(360);
  await send('Emulation.setTouchEmulationEnabled', {
    enabled: true,
    maxTouchPoints: 1,
  });
  await wait(`document.querySelector('.dashboard-sidebar')?.getBoundingClientRect().right <= 1`);
  await wait(forwardedRecipientLabel(handoff, priya.name));
  assert.ok(await evaluate(`${visibleForwardedBadgeCount(handoff)} === 1 && !(${supervisorStatusIsVisible(handoff)}) &&
    (${activeTab})?.getAttribute('aria-selected') === 'true'`), 'Mobile active handoff shows just one Forwarded badge');
  await assertMobileUpdatePlacement(progressTask);
  await evaluate(`(${listRow(handoff)}).scrollIntoView({ block: 'nearest', behavior: 'instant' })`);
  await screenshot('supervisor-forwarded-status-mobile');
  await assertTaskCardLayout(progressTask);
  await openInlineUpdate(progressTask, 'working');
  assert.ok(await evaluate(`(${saveUpdate(progressTask)})?.disabled`));
  await closeInlineUpdate(progressTask);
  await viewport(375);
  await assertMobileUpdatePlacement(mobileTask);
  await assertSupervisorControls(mobileTask, handoff, true);
  await evaluate(`(${listRow(mobileTask)}).scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await screenshot('supervisor-task-layout-mobile');
  assert.ok(
    await evaluate(`(() => {
    const rect = (${forwardButton(mobileTask)}).getBoundingClientRect();
    return rect.width >= 44 && rect.height >= 44 && ${mobileWidthFits};
  })()`),
  );
  await tap(forwardButton(mobileTask));
  await wait(`!!(${search}) && document.activeElement === (${search})`);
  await wait(
    `!!(${eligibleEmployees}) && (${hasCandidate(ordinary)})?.disabled === false`,
  );
  assert.ok(
    await evaluate(`(() => {
      const rect = (${hasCandidate(ordinary)}).getBoundingClientRect();
      return (${search}).value === '' && rect.width >= 44 && rect.height >= 44 && ${mobileWidthFits};
    })()`),
  );
  await screenshot('supervisor-forward-mobile');
  await tap(hasCandidate(ordinary));
  await wait(
    `(${listRow(mobileTask)}).innerText.includes(${json(ordinary.name)}) && !(${forwardButton(mobileTask)})`,
  );
  assert.deepEqual(writes(mobileTask)[0].body, { employeeId: ordinary.id });
  await wait(`!(${search}) && (${openDialog})?.innerText.includes('Task forwarded to')`);
  assert.ok(await evaluate(mobileWidthFits));
  await closeDialog();

  requireCandidateSearch = true;
  await tap(forwardButton(legacyForwardTask));
  await wait(
    `!!(${eligibleEmployees}) && (${hasCandidate(protectedEmployee)})?.disabled === false`,
  );
  assert.ok(
    await evaluate(
      `(${search}).value === '' && !(${alert}) && !(${retry}) && !(${hasCandidate(inactiveLogin)}) && !(${hasCandidate(packer)}) && !(${hasCandidate(ordinary)}) && !(${hasCandidate(supervisor)})`,
    ),
  );
  const rosterRequest = requests.find(
    ({ path }) => path === '/api/tasks/assignees',
  );
  assert.deepEqual(rosterRequest.query, { departmentId: dispatch.id });
  assert.equal(rosterRequest.scope, company.id);
  assert.equal(
    candidateCalls(inactiveLogin.name, legacyForwardTask)[0].scope,
    company.id,
  );
  await enterValue(search, '@zo');
  await wait(`(${hasCandidate(zoya)})?.disabled === false`);
  assert.equal(candidateCalls('zo', legacyForwardTask)[0].scope, company.id);
  await enterValue(search, '');
  await wait(
    `!!(${eligibleEmployees}) && !!(${hasCandidate(protectedEmployee)})`,
  );
  await tap(hasCandidate(protectedEmployee));
  await wait(
    `(${listRow(legacyForwardTask)}).innerText.includes(${json(protectedEmployee.name)}) && !(${forwardButton(legacyForwardTask)}) && !(${search})`,
  );
  assert.deepEqual(writes(legacyForwardTask)[0].body, {
    employeeId: protectedEmployee.id,
  });
  assert.equal(writes(legacyForwardTask)[0].scope, company.id);
  await closeDialog();
  requireCandidateSearch = false;

  assert.ok(await evaluate(`!(${updateButton(handoff, 'done')}) && !(${updateButton(handoff, 'working')})`));
  await tap(`(${listRow(handoff)}).querySelector('h2 a')`);
  const conversation = select('section[aria-label="Task conversation"]');
  const forwardedDetail = select('section[aria-label="Assignment details"]');
  await wait(
    `location.pathname === '/tasks/handoff/edit' && ${containsForwarding(forwardedDetail)} && !(${conversation})`,
  );
  assert.ok(await evaluate(`!(${buttonText(workspace, 'Working')}) && !(${buttonText(workspace, 'Done')})`));
  assert.deepEqual(progressWrites(handoff), []);
  const assignmentHistory = select('ol[aria-label="Assignment events"]');
  await wait(`(${assignmentHistory})?.innerText.includes(${json(priya.name)}) && (${assignmentHistory})?.innerText.includes(${json(supervisor.name)})`);
  assert.ok(await evaluate(`${noComments} && ${mobileWidthFits}`));

  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await viewport(1440);
  await navigate('/tasks?taskId=progress');
  await wait(
    `location.search.includes('taskId=progress') && !!(${listRow(progressTask)})`,
  );
  assert.ok(
    await evaluate(
      `${noStartAction} && !(${rowControl(progressTask, 'a[title="Update task"]')}) &&
        (${rowControl(progressTask, 'h2 a')})?.getAttribute('href') === '/tasks/progress/edit' && !!(${updateButton(progressTask, 'working')})`,
    ),
  );
  await click(`(${listRow(progressTask)}).querySelector('h2 a')`);
  const detailsHaveNoUpdateForm = `!(${field('Write an update', 'textarea')}) &&
    !(${field('Working reason', 'select')}) &&
    !(${conversation})?.querySelector('input[type="file"]') &&
    !(${buttonText(conversation, 'Add photo')}) && !(${buttonText(conversation, 'Working')}) &&
    !(${buttonText(conversation, 'Report incomplete')}) && !(${buttonText(conversation, 'Done')})`;
  await wait(
    `!(${containsForwarding(conversation)}) &&
      !!(${conversation})?.querySelector('[data-status="IN_PROGRESS"]') &&
      ${detailsHaveNoUpdateForm}`,
  );
  assert.ok(await evaluate(noStartAction));
  await wait(
    `(${progressHistoryList})?.innerText.includes('Initial dispatch count.') &&
      (${progressHistoryList})?.innerText.includes('Awaiting the last approved dispatch label.') &&
      !!(${progressHistoryList})?.querySelector('time[datetime="${recordedAt}"]') &&
      (${assignmentHistory})?.innerText.includes('Initial assignment')`,
  );
  await verifyLegacyHistoryPhoto();
  assert.deepEqual(progressWrites(progressTask), []);
  await screenshot('supervisor-progress-desktop');

  const backToTasks = select('a[title="Back to Tasks"]');
  await click(backToTasks);
  const supervisorWorking = updateButton(progressTask, 'working');
  await wait(`!!(${supervisorWorking})`);
  await click(supervisorWorking);
  await wait(`!!(${updateNote(progressTask, 'working')})`);
  await enterValue(updateNote(progressTask, 'working'), 'Counted dispatch stock.');
  await click(saveUpdate(progressTask));
  await until(() => progressWrites(progressTask).at(-1)?.finished, 'Supervisor Working from Tasks');
  const [progressSubmission] = progressWrites(progressTask);
  assert.equal(progressSubmission.body.action, 'PROGRESS');
  assert.equal(progressSubmission.body.note, 'Counted dispatch stock.');
  assert.equal(progressSubmission.scope, company.id);
  await navigate('/tasks/' + progressTask.id + '/edit');
  await wait(
    `(${progressHistoryList})?.innerText.includes('Counted dispatch stock.') &&
      !!(${conversation})?.querySelector('[data-status="IN_PROGRESS"]')`,
  );

  await viewport(375);
  await send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await switchRole('employee', '/tasks');
  await wait(`!!(${updateButton(employeeTask, 'working')}) && !!(${listRow(handoff)}) && !(${listRow(employeeDone)})`);
  await wait(`${dailyCount('25/28')} && (${dailySubmit})?.disabled`);
  await assertDailyControlsNearFilters(true);
  assert.ok(
    await evaluate(
      `!document.querySelector('button[title="Forward task"]') && !(${containsForwarding(listRow(handoff))}) && ${noStartAction} &&
      ${noInProgressBadge(employeeTask)} && ${noInProgressBadge(handoff)} &&
      (${listRow(employeeTask)}).innerText.includes('No deadline')`,
    ),
  );
  await click(nextPage);
  await wait(`!!(${listRow(previouslyUpdatedTasks.at(-1))}) && !(${listRow(employeeTask)})`);
  assert.ok(await evaluate(dailyCount('25/28')));
  await click(select('button[aria-label="Previous page"]'));
  await wait(`!!(${listRow(employeeTask)}) && !!(${listRow(handoff)})`);
  await enterValue(listSearch, employeeTask.title);
  await wait(`!!(${listRow(employeeTask)}) && !(${listRow(handoff)})`);
  assert.ok(await evaluate(dailyCount('25/28')));
  await enterValue(listSearch, '');
  await click(buttonText('document', 'View filters'));
  await wait(`!!(${openDialog}) && !document.querySelector('button[title="Due today"]')`);
  await click(buttonText(openDialog, 'Close'));
  await enterValue(listSearch, 'No matching employee task');
  await wait(bodyText('No tasks match these filters'));
  assert.ok(await evaluate(dailyCount('25/28')));
  await navigate('/tasks?taskId=' + employeeDone.id);
  const employeeDoneBadge = taskStatusBadge(employeeDone);
  await wait(`(${doneTab})?.getAttribute('aria-selected') === 'true' &&
    (${employeeDoneBadge})?.innerText.includes('Done') && (${employeeDoneBadge}).getClientRects().length > 0 &&
    !(${listRow(employeeTask)}) && ${dailyCount('25/28')} && (${dailySubmit})?.disabled`);
  await viewport(1366);
  assert.ok(await evaluate(`(${employeeDoneBadge}).getClientRects().length > 0`));
  await click(activeTab);
  await wait(`!!(${listRow(employeeTask)}) && !(${listRow(employeeDone)})`);

  await wait(`(${actionsHeading})?.getClientRects().length > 0 && document.querySelector('.dashboard-sidebar')?.getBoundingClientRect().left >= 0`);
  await assertTaskCardLayout(employeeTask, 'desktop');
  await assertDailyControlsNearFilters(false);
  await screenshot('employee-task-layout-desktop');
  await viewport(360);
  await assertTaskCardLayout(employeeTask, 'mobile');
  await screenshot('employee-task-layout-mobile');
  await viewport(375);
  await assertTaskCardLayout(employeeTask, 'mobile');
  await tap(assistance(employeeTask));
  await wait(`(${openDialog})?.innerText.includes('Task assistance')`);
  await click(buttonText(openDialog, 'Close'));
  await wait(`!(${openDialog})`);

  await openInlineUpdate(employeeTask, 'working');
  const saveEmployeeUpdate = saveUpdate(employeeTask);
  const workerNote = updateNote(employeeTask, 'working');
  assert.ok(await evaluate(`(${saveEmployeeUpdate})?.disabled`));
  assert.equal(await evaluate(`(${workerNote})?.maxLength`), 2000);
  await enterValue(workerNote, '   ');
  assert.ok(await evaluate(`(${saveEmployeeUpdate})?.disabled`));
  await enterValue(workerNote, 'x'.repeat(2000));
  await evaluate(`(${workerNote}).setSelectionRange(2000, 2000)`);
  await send('Input.insertText', { text: 'x' });
  assert.equal(await evaluate(`(${workerNote}).value.length`), 2000);
  const workingNote = '  Packing station checked.  ';
  await enterValue(workerNote, workingNote);
  assert.ok(await evaluate(`${noStartAction} && ${mobileWidthFits}`));
  assert.deepEqual(progressWrites(employeeTask), []);
  await screenshot('employee-progress-mobile');
  await tap(saveEmployeeUpdate);
  const savingEmployeeUpdate = saveUpdate(employeeTask, 'Saving update');
  await wait(`(${savingEmployeeUpdate})?.disabled && (${closeUpdate(employeeTask)})?.disabled`);
  await click(savingEmployeeUpdate);
  firstEmployeeProgress.release();
  await wait(`(${listRow(employeeTask)})?.innerText.includes('Temporary progress submission failure.')`);
  assert.equal(await evaluate(`(${workerNote}).value`), workingNote);
  assert.equal(progressWrites(employeeTask).length, 1);

  await tap(saveEmployeeUpdate);
  await until(() => progressWrites(employeeTask).length === 2 && progressWrites(employeeTask).at(-1)?.finished, 'Employee Working retry');
  await wait(`!!(${listRow(employeeTask)}) && ${noInProgressBadge(employeeTask)} && !(${saveEmployeeUpdate})`);
  await assertLatestEmployeeUpdate(employeeTask, true);
  assert.equal(await evaluate(bodyText(`Working update saved for ${employeeTask.title}.`)), false);
  await screenshot('employee-latest-update-mobile');
  await wait(`${dailyCount('26/28')} && (${dailySubmit})?.disabled`);
  assert.equal(employeeTask.status, 'IN_PROGRESS');
  const [, workingSubmission] = progressWrites(employeeTask);
  assert.equal(workingSubmission.body.action, 'PROGRESS');
  assert.equal(workingSubmission.body.note, 'Packing station checked.');
  assert.equal(workingSubmission.scope, company.id);
  assert.equal(workingSubmission.contentType, 'application/json');
  assert.ok(!Object.hasOwn(workingSubmission.body, 'photo'));

  await openInlineUpdate(employeeTask, 'done');
  const employeeDoneNote = updateNote(employeeTask, 'done');
  assert.equal(await evaluate(`(${employeeDoneNote})?.value`), '');
  assert.equal(await evaluate(`(${employeeDoneNote})?.maxLength`), 2000);
  assert.ok(await evaluate(`(${saveEmployeeUpdate})?.disabled`));
  await enterValue(employeeDoneNote, '   ');
  assert.ok(await evaluate(`(${saveEmployeeUpdate})?.disabled`));
  await enterValue(employeeDoneNote, '  Packing station is ready.  ');
  await wait(`(${saveEmployeeUpdate})?.disabled === false`);
  await tap(saveEmployeeUpdate);
  await until(() => progressWrites(employeeTask).length === 3 && progressWrites(employeeTask).at(-1)?.finished, 'Employee Done POST with a trimmed note');
  await wait(`(${activeTab})?.getAttribute('aria-selected') === 'true' && ${activeEmployeeQuickChoices(employeeTask)}`);
  await assertLatestEmployeeUpdate(employeeTask, true);
  assert.ok(await evaluate(dailyCount('26/28')));
  await screenshot('employee-repeatable-done-mobile');
  assert.equal(await evaluate(bodyText(`Marked done: ${employeeTask.title}`)), false);
  const completionSubmission = progressWrites(employeeTask).at(-1);
  assert.equal(completionSubmission.body.action, 'COMPLETED');
  assert.equal(completionSubmission.body.note, 'Packing station is ready.');
  assert.equal(completionSubmission.scope, company.id);
  assert.equal(completionSubmission.contentType, 'application/json');
  assert.ok(!Object.hasOwn(completionSubmission.body, 'photo'));

  await navigate('/tasks/' + employeeTask.id + '/edit');
  await wait(`document.querySelector('a[title="Back to Tasks"]')?.getAttribute('href') === '/tasks' &&
    !!(${conversation})?.querySelector('[data-status="COMPLETED"]')`);
  const beforeEmployeeReload = requests.length;
  await navigate('/tasks?taskId=' + employeeTask.id);
  await until(() => requests.slice(beforeEmployeeReload).some(({ path, query, finished }) =>
    path === '/api/tasks' && query.employeeTab === 'active' && finished), 'Employee Active list reload');
  await wait(`(${activeTab})?.getAttribute('aria-selected') === 'true' && ${activeEmployeeQuickChoices(employeeTask)}`);
  await assertLatestEmployeeUpdate(employeeTask, true);
  await click(doneTab);
  await wait(`(${doneTab})?.getAttribute('aria-selected') === 'true' && ${completedWithoutActions(employeeDone)} &&
    !document.getElementById(${json('employee-task-' + employeeTask.id)}) && !(${listRow(handoff)})`);

  await click(activeTab);
  await wait(activeEmployeeQuickChoices(employeeTask));
  const reopenedNote = 'Packing station needs another check.';
  await repeatEmployeeUpdate(employeeTask, 'working', reopenedNote, true);
  assert.ok(await evaluate(dailyCount('26/28')));
  await navigate('/tasks/' + employeeTask.id + '/edit');
  await wait(`!!(${conversation})?.querySelector('[data-status="IN_PROGRESS"]')`);
  await navigate('/tasks?taskId=' + employeeTask.id);
  await wait(activeEmployeeQuickChoices(employeeTask));

  const finishedAgainNote = 'Packing station is ready after the extra check.';
  await repeatEmployeeUpdate(employeeTask, 'done', finishedAgainNote, true);
  assert.ok(await evaluate(dailyCount('26/28')));
  const successfulEmployeeWrites = progressWrites(employeeTask).slice(1);
  assert.equal(new Set(successfulEmployeeWrites.map(({ body }) => body.requestKey)).size, 4);
  await navigate('/tasks/' + employeeTask.id + '/edit');
  await wait(`!!(${conversation})?.querySelector('[data-status="COMPLETED"]') &&
    (${progressHistoryList})?.children.length === 4`);
  const repeatedHistory = await evaluate(`Array.from((${progressHistoryList}).children, (entry) => {
    const paragraphs = Array.from(entry.querySelectorAll('p'));
    return [paragraphs[0].textContent, paragraphs.at(-1).textContent];
  })`);
  assert.deepEqual(repeatedHistory, [
    ['Task completed', finishedAgainNote],
    ['Progress sent', reopenedNote],
    ['Task completed', 'Packing station is ready.'],
    ['Progress sent', 'Packing station checked.'],
  ]);
  await navigate('/tasks?taskId=' + employeeTask.id);
  await runPhotoScenarios();

  async function runPhotoScenarios() {
    await wait(`!!(${updateButton(employeePhotoTask, 'working')})`);
    await openInlineUpdate(employeePhotoTask, 'working');
    const photoName = 'packing-evidence.png';
    const workingPhotoNote = 'Packing records verified. The first delivery was checked against the dispatch sheet. The second shipment still needs labels and will be ready after the afternoon count.';
    const photoNote = updateNote(employeePhotoTask, 'working');
    const savePhotoUpdate = saveUpdate(employeePhotoTask);
    await wait(`document.activeElement === (${photoNote})`);
    await observePhotoPickerClicks();
    await openPhotoFilePicker(employeePhotoTask, 'gallery');
    await selectProgressPhoto(galleryInput(employeePhotoTask), photoName, evidencePng);
    await wait(`(${selectedPhoto(employeePhotoTask)})?.title === ${json(photoName)}`);
    await openPhotoFilePicker(employeePhotoTask, 'gallery');
    await evaluate(`(${galleryInput(employeePhotoTask)}).dispatchEvent(new Event('cancel', { bubbles: true }))`);
    assert.equal(await evaluate(`(${selectedPhoto(employeePhotoTask)})?.title`), photoName);
    await openPhotoFilePicker(employeePhotoTask, 'gallery');
    await selectProgressPhoto(galleryInput(employeePhotoTask), 'wrong-format.gif', evidencePng, 'image/gif');
    await wait(`(${listRow(employeePhotoTask)})?.innerText.includes('Choose a JPEG, PNG or WebP photo.')`);
    assert.equal(await evaluate(`(${selectedPhoto(employeePhotoTask)})?.title`), photoName);
    await openPhotoFilePicker(employeePhotoTask, 'gallery');
    await selectProgressPhoto(galleryInput(employeePhotoTask), 'too-large.png', '', 'image/png', 2 * 1024 * 1024 + 1);
    await wait(`(${listRow(employeePhotoTask)})?.innerText.includes('Choose a photo no larger than 2 MB.')`);
    assert.equal(await evaluate(`(${selectedPhoto(employeePhotoTask)})?.title`), photoName);
    assert.ok(await evaluate(`(${savePhotoUpdate}).disabled`), 'Working still requires a note with a photo selected');
    await enterValue(photoNote, workingPhotoNote);
    await screenshot('employee-photo-picker-mobile');

    for (const count of [1, 2]) {
      await tap(savePhotoUpdate);
      await until(() => progressWrites(employeePhotoTask).length === count && progressWrites(employeePhotoTask).at(-1)?.finished,
        'Failed Working photo submission ' + count);
      await wait(`(${listRow(employeePhotoTask)})?.innerText.includes('Photo upload unavailable. Try again.')`);
      assert.equal(await evaluate(`(${photoNote}).value`), workingPhotoNote);
      assert.equal(await evaluate(`(${selectedPhoto(employeePhotoTask)}).title`), photoName);
    }
    const [firstPhotoAttempt, samePhotoRetry] = progressWrites(employeePhotoTask);
    assert.equal(firstPhotoAttempt.scope, company.id);
    assert.deepEqual(firstPhotoAttempt.body, {
      action: 'PROGRESS',
      note: workingPhotoNote,
      requestKey: firstPhotoAttempt.body.requestKey,
      photo: photoPayload(photoName, evidencePng),
    });
    assert.match(firstPhotoAttempt.body.requestKey, /^[0-9a-f-]{36}$/i);
    assert.deepEqual(firstPhotoAttempt.body, samePhotoRetry.body);

    await openPhotoFilePicker(employeePhotoTask, 'gallery');
    await selectProgressPhoto(galleryInput(employeePhotoTask), photoName, replacementPng);
    await tap(savePhotoUpdate);
    await wait(`!!(${updateButton(employeePhotoTask, 'working')})`);
    const replacementSubmission = progressWrites(employeePhotoTask).at(-1);
    assert.equal(progressWrites(employeePhotoTask).length, 3);
    assert.equal(replacementSubmission.body.action, 'PROGRESS');
    assert.equal(replacementSubmission.body.note, workingPhotoNote);
    assert.deepEqual(replacementSubmission.body.photo, photoPayload(photoName, replacementPng));
    assert.notEqual(replacementSubmission.body.requestKey, firstPhotoAttempt.body.requestKey);
    await assertLatestEmployeeUpdate(employeePhotoTask, true);
    const workingPhotoUpdate = employeeLatestUpdates.get(employeePhotoTask.id);
    const latestUpdate = rowControl(employeePhotoTask, '[aria-label="Latest update"]');
    const updateText = `(${latestUpdate}).querySelector('p')`;
    const updateToggle = `(${latestUpdate}).querySelector('button[aria-expanded]')`;
    await wait(`(${updateToggle})?.getAttribute('aria-expanded') === 'false' && (${updateText}).scrollHeight > (${updateText}).clientHeight`);
    await screenshot('employee-latest-update-collapsed-mobile');
    await tap(updateToggle);
    await wait(`(${updateToggle})?.getAttribute('aria-expanded') === 'true' && (${updateText}).scrollHeight === (${updateText}).clientHeight && ${mobileWidthFits}`);
    await screenshot('employee-latest-update-expanded-mobile');
    await tap(updateToggle);
    await wait(`(${updateToggle})?.getAttribute('aria-expanded') === 'false' && (${updateText}).scrollHeight > (${updateText}).clientHeight`);

    await viewport(1366);
    await send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await assertLatestEmployeeUpdate(employeePhotoTask);
    await wait(`!(${updateToggle})`);
    await screenshot('employee-latest-update-desktop');
    await click(updateButton(employeePhotoTask, 'working'));
    await evaluate(`(() => {
      const devices = navigator.mediaDevices;
      const getUserMedia = devices.getUserMedia.bind(devices);
      const camera = window.tmsPhotoCamera = { requests: [], streams: [], mode: 'ready' };
      camera.request = devices.getUserMedia = async (constraints) => {
        camera.requests.push(constraints);
        const mode = camera.mode;
        if (mode.endsWith('Error')) throw new DOMException('Mock camera failure', mode);
        const stream = await getUserMedia(constraints);
        camera.streams.push(stream);
        if (mode === 'late') await new Promise((resolve) => { camera.release = resolve; });
        return stream;
      };
    })()`);
    await openPhotoFilePicker(employeePhotoTask, 'gallery');
    await selectProgressPhoto(galleryInput(employeePhotoTask), 'desktop-gallery.png', evidencePng);
    await wait(`(${selectedPhoto(employeePhotoTask)})?.title === 'desktop-gallery.png'`);
    await openPhotoChooser(employeePhotoTask);
    assert.equal(await evaluate('window.tmsPhotoCamera.requests.length'), 0, 'Choosing a source has not requested the camera');
    const capturePhoto = buttonText(openDialog, 'Capture Photo');
    await click(clickPhoto);
    await wait(`(${openDialog})?.innerText.includes('Take a photo') && (${capturePhoto})?.disabled === false`);
    assert.ok(await evaluate(`(() => {
      const camera = window.tmsPhotoCamera;
      return camera.requests.length === 1 && camera.requests[0].video && !camera.requests[0].audio &&
        (${openDialog})?.querySelector('video')?.videoWidth > 0;
    })()`), 'Desktop capture displays a video frame and requests video only');
    await screenshot('employee-camera-preview-desktop');
    await closeDialog();
    const cameraStopped = `window.tmsPhotoCamera.streams.at(-1)?.getTracks().every((track) => track.readyState === 'ended')`;
    await wait(cameraStopped);
    assert.equal(await evaluate(`(${selectedPhoto(employeePhotoTask)})?.title`), 'desktop-gallery.png');

    for (const [mode, message] of [
      ['NotAllowedError', 'Camera permission was denied'],
      ['NotFoundError', 'No camera was found'],
      ['NotReadableError', 'The camera is busy or unavailable'],
      ['unsupported', 'This browser does not support camera capture'],
    ]) {
      await evaluate(`window.tmsPhotoCamera.mode = ${json(mode)}`);
      if (mode === 'unsupported') await evaluate('navigator.mediaDevices.getUserMedia = undefined');
      await openPhotoChooser(employeePhotoTask);
      await click(clickPhoto);
      await wait(`(${alert})?.innerText.includes(${json(message)})`);
      assert.ok(await evaluate(`(${buttonText(openDialog, 'Upload from Gallery')})?.disabled === false`));
      await closeDialog();
    }
    await evaluate(`(() => {
      navigator.mediaDevices.getUserMedia = window.tmsPhotoCamera.request;
      window.tmsPhotoCamera.mode = 'late';
    })()`);
    await openPhotoChooser(employeePhotoTask);
    await click(clickPhoto);
    await wait(`!!window.tmsPhotoCamera.release && (${capturePhoto})?.disabled === true`);
    await closeDialog();
    await evaluate('window.tmsPhotoCamera.release()');
    await wait(cameraStopped);

    await evaluate(`window.tmsPhotoCamera.mode = 'ready'`);
    await openPhotoChooser(employeePhotoTask);
    await click(clickPhoto);
    await wait(`(${capturePhoto})?.disabled === false`);
    await click(capturePhoto);
    await wait(`!(${openDialog}) && /\\.jpe?g$/i.test((${selectedPhoto(employeePhotoTask)})?.title ?? '')`);
    await wait(cameraStopped);
    assert.equal(progressWrites(employeePhotoTask).length, 3, 'Capturing a photo does not submit an update');
    await enterValue(photoNote, 'Desktop camera evidence.');
    await click(savePhotoUpdate);
    await wait(`!!(${updateButton(employeePhotoTask, 'working')})`);
    const cameraSubmission = progressWrites(employeePhotoTask).at(-1);
    assert.equal(progressWrites(employeePhotoTask).length, 4);
    assert.equal(cameraSubmission.scope, company.id);
    assert.equal(cameraSubmission.body.action, 'PROGRESS');
    assert.equal(cameraSubmission.body.note, 'Desktop camera evidence.');
    assert.equal(cameraSubmission.body.photo.type, 'image/jpeg');
    assert.deepEqual(cameraSubmission.body.photo.bytes.slice(0, 3), [0xff, 0xd8, 0xff]);
    assert.ok(cameraSubmission.body.photo.bytes.length <= 2 * 1024 * 1024);
    await assertLatestEmployeeUpdate(employeePhotoTask);
    assert.ok(await evaluate(`(() => {
      const note = ${updateText};
      const photo = (${latestUpdate}).querySelector('a');
      const noteRect = note.getBoundingClientRect();
      const iconRect = photo.querySelector('svg').getBoundingClientRect();
      const targetRect = photo.getBoundingClientRect();
      const noteCenter = noteRect.top + noteRect.height / 2;
      const iconCenter = iconRect.top + iconRect.height / 2;
      return Math.abs(noteRect.height - parseFloat(getComputedStyle(note).lineHeight)) <= 1 &&
        Math.abs(noteCenter - iconCenter) <= 1 &&
        Math.abs(targetRect.width - 24) <= 1 && Math.abs(targetRect.height - 24) <= 1;
    })()`), 'The one-line desktop update is centered with its 24px photo control');

    await viewport(375);
    await assertLatestEmployeeUpdate(employeePhotoTask, true);
    assert.equal(await evaluate(`Boolean(${updateToggle})`), false);
    await send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await evaluate(`(() => {
      Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 15) Mobile', configurable: true });
      if (!('capture' in HTMLInputElement.prototype)) {
        Object.defineProperty(HTMLInputElement.prototype, 'capture', { value: '', configurable: true });
      }
    })()`);
    await openInlineUpdate(employeePhotoTask, 'done');
    const donePhotoNote = updateNote(employeePhotoTask, 'done');
    await wait(`document.activeElement === (${donePhotoNote})`);
    assert.equal(await evaluate(`(${donePhotoNote}).value`), '');
    assert.equal(await evaluate(`(${galleryInput(employeePhotoTask)}).files.length`), 0);
    assert.ok(await evaluate(`!(${selectedPhoto(employeePhotoTask)})`));
    await enterValue(donePhotoNote, 'Packing complete.');
    const cameraRequests = await evaluate('window.tmsPhotoCamera.requests.length');
    await openPhotoChooser(employeePhotoTask);
    await screenshot('employee-photo-chooser-mobile');
    await closeDialog();
    await openPhotoFilePicker(employeePhotoTask, 'native-camera');
    assert.equal(await evaluate(`(${nativeCameraInput(employeePhotoTask)}).accept`), 'image/*');
    await selectProgressPhoto(nativeCameraInput(employeePhotoTask), 'unsupported.heic', evidencePng, 'image/heic');
    await wait(`(${listRow(employeePhotoTask)})?.innerText.includes('HEIC and HEIF photos are unsupported')`);
    await openPhotoFilePicker(employeePhotoTask, 'native-camera');
    await selectProgressPhoto(nativeCameraInput(employeePhotoTask), 'done.png', evidencePng);
    await wait(`(${selectedPhoto(employeePhotoTask)})?.title === 'done.png'`);
    assert.equal(await evaluate('window.tmsPhotoCamera.requests.length'), cameraRequests, 'Native capture bypasses browser media requests');
    await tap(savePhotoUpdate);
    await wait(`(${activeTab})?.getAttribute('aria-selected') === 'true' && ${activeEmployeeQuickChoices(employeePhotoTask)}`);
    const donePhotoSubmission = progressWrites(employeePhotoTask).at(-1);
    assert.equal(progressWrites(employeePhotoTask).length, 5);
    assert.equal(donePhotoSubmission.scope, company.id);
    assert.equal(donePhotoSubmission.body.action, 'COMPLETED');
    assert.equal(donePhotoSubmission.body.note, 'Packing complete.');
    assert.deepEqual(donePhotoSubmission.body.photo, photoPayload('done.png', evidencePng));
    await assertLatestEmployeeUpdate(employeePhotoTask, true);
    const completedPhotoUpdate = employeeLatestUpdates.get(employeePhotoTask.id);
    await viewport(1366);
    await assertLatestEmployeeUpdate(employeePhotoTask);
    await repeatEmployeeUpdate(employeePhotoTask, 'done', 'Packing completion rechecked.', false);
    await click(doneTab);
    await wait(`(${doneTab})?.getAttribute('aria-selected') === 'true' && ${completedWithoutActions(employeeDone)} &&
      !(${listRow(employeePhotoTask)})`);
    await viewport(375);
    await navigate('/tasks/' + employeePhotoTask.id + '/edit');
    await wait(`(${progressHistoryList})?.innerText.includes(${json(workingPhotoNote)}) &&
      (${progressHistoryList})?.innerText.includes('Packing complete.') &&
      (${progressHistoryList})?.innerText.includes('Packing completion rechecked.')`);
    for (const update of [workingPhotoUpdate, completedPhotoUpdate]) {
      const entry = `Array.from((${progressHistoryList}).children).find((row) => row.innerText.includes(${json(update.note)}))`;
      const link = `(${entry})?.querySelector('a[aria-label*="photo"]')`;
      assert.ok(await evaluate(`(${link})?.href === ${json(update.photoWebViewLink)} && (${link}).target === '_blank' &&
        (${link}).relList.contains('noopener') && !!(${link}).querySelector('svg') && !(${link}).textContent.trim()`));
    }
    const textOnly = `Array.from((${progressHistoryList}).children).find((row) => row.innerText.includes('Packing completion rechecked.'))`;
    assert.ok(await evaluate(`!!(${textOnly}) && !(${textOnly}).querySelector('[aria-label*="photo"]')`));
    await evaluate(`(${progressHistoryList}).querySelector('a[aria-label*="photo"]').scrollIntoView({ block: 'center' })`);
    await screenshot('employee-progress-photo-history-mobile');
  }

  await navigate('/tasks/' + handoff.id + '/edit');
  await wait(`!!(${conversation}) && ${detailsHaveNoUpdateForm}`);
  assert.ok(await evaluate(`${noComments} && ${mobileWidthFits}`));
  await screenshot('employee-task-details-mobile');
  await click(backToTasks);
  const handoffDone = updateButton(handoff, 'done');
  await wait(`!!(${handoffDone})`);
  await click(handoffDone);
  await enterValue(updateNote(handoff, 'done'), 'Dispatch count verified.');
  await wait(`(${saveUpdate(handoff)})?.disabled === false`);
  await click(saveUpdate(handoff));
  await until(() => progressWrites(handoff).at(-1)?.finished, 'Handed-off Employee completion');
  assert.equal(progressWrites(handoff).at(-1).body.action, 'COMPLETED');

  await wait(`${dailyCount('28/28')} && (${dailySubmit})?.disabled === false &&
    ${activeEmployeeQuickChoices(employeeTask)} && ${activeEmployeeQuickChoices(employeePhotoTask)} && ${activeEmployeeQuickChoices(handoff)}`);
  assert.deepEqual(dailySubmitRequests(), [], 'A complete checklist waits for a manual submission');
  await click(dailySubmit);
  await wait(`(${dailySubmit})?.disabled && (${dailySubmit}).getAttribute('aria-busy') === 'true'`);
  await until(() => dailySubmitRequests().length === 1, 'Manual checklist submission began');
  await click(dailySubmit);
  assert.equal(dailySubmitRequests().length, 1);
  firstDailySubmit.release();
  hierarchyReportRequest.release();
  adminCompanyRead.release();
  await wait(`(${dailySubmit})?.disabled === false && ${bodyText('Could not submit today’s updates. Try again.')}`);

  const beforeConflictReload = dailyRequests().length;
  await click(dailySubmit);
  await wait(`${dailyCount('28/29')} && (${dailySubmit})?.disabled &&
    ${bodyText('Update every eligible task before submitting.')}`);
  assert.ok(dailyRequests().length > beforeConflictReload, 'A conflict loads the checklist again');
  assert.equal(dailySubmitRequests().length, 2);

  await wait(`!!(${updateButton(newlyEligibleTask, 'working')})`);
  await openInlineUpdate(newlyEligibleTask, 'working');
  await enterValue(updateNote(newlyEligibleTask, 'working'), 'Additional assignment checked.');
  await click(saveUpdate(newlyEligibleTask));
  await wait(`${dailyCount('29/29')} && (${dailySubmit})?.disabled === false`);
  assert.equal(dailySubmitRequests().length, 2, 'Reaching the refreshed count does not submit');
  const beforeSuccessfulReload = dailyRequests().length;
  await click(dailySubmit);
  await wait(`Array.from(document.querySelectorAll('p[role="status"]'))
    .some((status) => status.innerText.trim() === 'Your updates are auto saved. Thank you!') &&
    (${dailySubmit})?.disabled && !(${updateButton(newlyEligibleTask, 'working')}) &&
    !(${updateButton(newlyEligibleTask, 'done')}) && ${dailyCount('29/29')} &&
    !(${listRow(employeeTask)}) && !(${listRow(employeePhotoTask)}) && !(${listRow(handoff)})`);
  await until(() => dailyRequests().slice(beforeSuccessfulReload).some(({ finished }) => finished),
    'The checklist reloads after submission');
  assert.deepEqual(dailySubmitRequests().map(({ body, scope }) => ({ body, scope })),
    Array.from({ length: 3 }, () => ({ body: { localDate }, scope: company.id })));
  await navigate('/tasks');
  await wait(`${dailyCount('29/29')} && ${bodyText('Submitted')} &&
    !!(${listRow(newlyEligibleTask)}) && !!(${listRow(postSubmitTask)}) && (${dailySubmit})?.disabled &&
    !(${actionGroup(newlyEligibleTask)}) && !(${actionGroup(postSubmitTask)}) &&
    !(${listRow(employeeTask)}) && !(${listRow(employeePhotoTask)}) && !(${listRow(handoff)})`);
  await click(doneTab);
  await wait(`(${doneTab})?.getAttribute('aria-selected') === 'true' &&
    !!(${listRow(employeeDone)}) && !!(${taskStatusBadge(employeeTask, 'COMPLETED')}) &&
    !!(${taskStatusBadge(employeePhotoTask, 'COMPLETED')}) && !!(${taskStatusBadge(handoff, 'COMPLETED')}) &&
    !(${listRow(newlyEligibleTask)}) && !(${listRow(postSubmitTask)})`);
  assert.ok(!dailyReceipt.eligibleTaskIds.includes(postSubmitTask.id));
  await navigate('/tasks?taskId=' + employeeTask.id);
  await wait(`(${doneTab})?.getAttribute('aria-selected') === 'true' && ${completedWithoutActions(employeeTask)}`);

  const beforeSupervisorLists = requests.length;
  await switchRole('supervisor', '/tasks?view=done');
  await wait(`(${doneTab})?.getAttribute('aria-selected') === 'true' && ${visibleForwardedBadgeCount(handoff)} === 1 &&
    ${supervisorStatusIsVisible(handoff, 'COMPLETED')} && ${forwardedRecipientLabel(handoff, priya.name)}`);
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await viewport(1440);
  assert.ok(await evaluate(`${visibleForwardedBadgeCount(handoff)} === 1 && ${supervisorStatusIsVisible(handoff, 'COMPLETED')}`),
    'Completed handoff shows both completion and forwarding information on desktop');
  await click(activeTab);
  await wait(`!!(${listRow(progressTask)}) && !(${listRow(handoff)})`);
  const supervisorLists = requests.slice(beforeSupervisorLists).filter(({ method, path, finished }) =>
    method === 'GET' && path === '/api/tasks' && finished);
  assert.ok(supervisorLists.some(({ query }) => query.status === 'COMPLETED' && !query.employeeTab));
  assert.ok(supervisorLists.some(({ query }) => query.openOnly === 'true' && !query.employeeTab));

  const adminCompanyFilter = select('select[aria-label="Company"]');
  const adminEdit = rowControl(adminTask, 'a[title="Edit task"]');
  const adminCompanyIds = [company.id, satelliteCompany.id];
  const adminTab = (view) => view === 'active' ? activeTab : doneTab;
  const adminRows = {
    active: [adminTask, satelliteActive],
    done: [adminDone, satelliteDone],
  };
  async function waitForAdminView(view, allCompanies = true) {
    const [local, satellite] = adminRows[view];
    const [otherLocal, otherSatellite] = adminRows[view === 'active' ? 'done' : 'active'];
    await wait(`(${adminTab(view)})?.getAttribute('aria-selected') === 'true' && !!(${listRow(local)}) &&
      Boolean(${listRow(satellite)}) === ${allCompanies} && !(${listRow(otherLocal)}) && !(${listRow(otherSatellite)})`);
  }
  async function waitForAdminListRequests(since, view, scoped = false, additionalFilters = {}) {
    const companyIds = scoped ? [company.id] : adminCompanyIds;
    await until(() => companyIds.every((id) => requests.slice(since).some(({ method, path, query, scope, finished }) =>
      method === 'GET' && path === '/api/tasks' && scope === id && finished && Boolean(query.page) === scoped &&
      (view === 'active' ? query.openOnly === 'true' && !query.status : query.status === 'COMPLETED' && !query.openOnly) &&
      Object.entries(additionalFilters).every(([key, value]) => query[key] === value))),
    `Admin ${view} queries for ${scoped ? company.name : 'all companies'}`);
  }

  const beforeAdmin = requests.length;
  await switchRole('admin', '/tasks');
  await waitForAdminView('active');
  await waitForAdminListRequests(beforeAdmin, 'active');
  assert.equal(await evaluate(`(${adminCompanyFilter})?.value`), 'all');

  const adminDateFilters = select('button[title="Date filters"]');
  const adminDate = select('input[aria-label="Date"]');
  await click(adminDateFilters);
  assert.ok(await evaluate(`!!(${adminDate}) && !document.querySelector('select[aria-label="Status"]')`),
    'Admin date controls remain available without a status dropdown');
  const beforeAdminSearch = requests.length;
  await enterValue(listSearch, adminTask.title);
  await enterValue(adminDate, '2031-01-01');
  await waitForAdminListRequests(beforeAdminSearch, 'active', false, { search: adminTask.title, datePeriod: '2031-01-01' });
  await wait(`!!(${adminEdit}) && !(${listRow(satelliteActive)}) && !(${listRow(adminShopWithoutCode)})`);
  await enterValue(listSearch, '');
  await enterValue(adminDate, '');
  await click(adminDateFilters);

  const beforeAdminDone = requests.length;
  await click(doneTab);
  await waitForAdminView('done');
  await waitForAdminListRequests(beforeAdminDone, 'done');
  const beforeAdminCompanyFilter = requests.length;
  await enterValue(adminCompanyFilter, company.id);
  await waitForAdminView('done', false);
  await waitForAdminListRequests(beforeAdminCompanyFilter, 'done', true);
  assert.ok(await evaluate(`new URLSearchParams(location.search).get('company') === ${json(company.id)} &&
    new URLSearchParams(location.search).get('view') === 'done' && (${openTask(adminDone)})?.getAttribute('href').includes('list=company')`));

  await navigate(`/tasks?company=${company.id}&taskId=${adminDone.id}`);
  await waitForAdminView('done', false);
  await tap(openTask(adminDone));
  await wait(`location.pathname === '/tasks/admin-done/edit' && (${forwardedDetail})?.innerText.includes(${json(adminDone.title)})`);
  const assignmentInformation = `Array.from((${forwardedDetail}).querySelectorAll('summary'))
    .find((summary) => summary.innerText.trim() === 'Assignment information')`;
  await tap(assignmentInformation);
  await wait(`(${forwardedDetail})?.innerText.includes('Original assigner') &&
    (${forwardedDetail})?.innerText.includes(${json(adminDone.originalAssignerName)})`);
  assert.ok(await evaluate(`!document.querySelector('button[title="Save changes"]') && !(${conversation})`),
    'Open task retains read-only behavior for completed Admin assignments');
  await click(select('a[title="Back to Tasks"]'));
  await waitForAdminView('done', false);
  assert.ok(await evaluate(`location.pathname === '/tasks' && (${adminCompanyFilter})?.value === ${json(company.id)} &&
    new URLSearchParams(location.search).get('company') === ${json(company.id)} && new URLSearchParams(location.search).get('view') === 'done'`),
  'Back to Tasks returns to the selected company and the Done tab');

  const beforeScopedActive = requests.length;
  await click(activeTab);
  await waitForAdminView('active', false);
  await waitForAdminListRequests(beforeScopedActive, 'active', true);
  assert.equal(await evaluate(`(${adminCompanyFilter})?.value`), company.id);
  await navigate(`/tasks?taskId=${satelliteDone.id}`);
  await waitForAdminView('done');
  assert.equal(await evaluate(`(${adminCompanyFilter})?.value`), 'all');

  for (const view of ['active', 'done']) {
    await click(adminTab(view));
    await waitForAdminView(view);
    for (const width of [1440, 1366, 360, 375]) {
      const mobile = width < 768;
      await viewport(width);
      if (mobile) {
        await wait(`document.querySelector('.dashboard-sidebar')?.getBoundingClientRect().right <= 1`);
      } else {
        const adminHeader = select('[class*="taskColumnHead"]');
        assert.deepEqual(await evaluate(`Array.from((${adminHeader}).children, (cell) => cell.innerText.trim())`),
          ['S.No.', 'Task', 'Update', 'Actions']);
      }
      if (view === 'active') {
        await assertAdminTaskCard(adminTask, 'Edit task', mobile, supervisor.name);
        await assertAdminTaskCard(adminShopWithoutCode, 'Edit task', mobile);
      } else {
        await assertAdminTaskCard(adminDone, 'Open task', mobile, archivedForwarderName);
      }
      await screenshot(`admin-task-layout-${view}-${width}`);
    }
  }
  for (const row of [adminTask, adminDone]) {
    assert.ok(requests.some(({ method, path, scope, finished }) => method === 'GET' &&
      path === `/api/tasks/${row.id}` && scope === row.companyId && finished),
    'Admin list uses company-scoped task details for forwarded recipient identities');
    assert.ok(requests.some(({ method, path, query, scope, finished }) => method === 'GET' &&
      path === `/api/tasks/${row.id}/assignment-history` && query.page === '1' && query.perPage === '100' &&
      scope === row.companyId && finished), 'Admin list uses company-scoped assignment history for the forwarding source');
  }

  await viewport(1440);
  await navigate('/tasks');
  await waitForAdminView('active');
  await click(adminEdit);
  const forwardedRegion = select(
    'section[aria-labelledby="forwarded-assignees"]',
  );
  const remove = select('button[aria-label="Remove Neha Roy"]');
  const undo = select('button[aria-label="Undo removal of Neha Roy"]');
  const submit = select('button[title="Save changes"]');
  const title = field('Task title');
  const description = field('Description', 'textarea');
  const departmentField = field('Department', 'select');
  const dueDateField = field('Due date');
  const importanceField = (index = 0) =>
    `Array.from(document.querySelectorAll('label')).filter((label) => label.textContent.trim() === 'Important')[${index}]?.querySelector('input[type="checkbox"]')`;
  const assigneeCheckbox = (person) =>
    `Array.from(document.querySelectorAll('label')).find((label) => label.textContent.trim().startsWith(${json(person.name)}))?.querySelector('input[type="checkbox"]')`;
  const patches = () =>
    requests.filter(
      (call) =>
        call.path === '/api/tasks/admin-work' && call.method === 'PATCH',
    );
  await wait(`!!(${remove}) && !!(${assigneeCheckbox(ordinary)})`);
  assert.ok(
    await evaluate(
      `(${forwardedRegion})?.innerText.includes('Neha Roy') && (${assigneeCheckbox(ordinary)}).checked && !(${assigneeCheckbox(protectedEmployee)}) && !(${conversation}) && ${noStartAction}`,
    ),
  );
  assert.ok(await evaluate(noComments));
  assert.deepEqual(patches(), []);
  await click(remove);
  await wait(`!!(${undo})`);
  await click(undo);
  await wait(`!!(${remove}) && !(${undo})`);
  assert.equal(await evaluate(`(${importanceField()}).checked`), true);
  await click(importanceField());
  await click(submit);
  await wait('location.pathname === "/tasks"');
  const [normalEdit] = patches();
  assert.deepEqual(normalEdit.body.assignedEmployeeIds, [ordinary.id]);
  assert.equal(normalEdit.body.isImportant, false);
  assert.ok(!Object.hasOwn(normalEdit.body, 'priority'));
  assert.ok(!Object.hasOwn(normalEdit.body, 'removeForwardedAssignmentIds'));
  assert.deepEqual(adminTask.forwardedAssignments, [forwardedAssignment]);
  await navigate('/tasks/admin-work/edit');
  await wait(`!!(${remove}) && !!(${assigneeCheckbox(ordinary)})`);
  assert.equal(await evaluate(`(${importanceField()}).checked`), false);

  await enterValue(title, 'Unsaved Admin title');
  await enterValue(description, 'Unsaved Admin description');
  await enterValue(departmentField, packing.id);
  await wait(`!!(${assigneeCheckbox(packer)})`);
  await click(assigneeCheckbox(packer));
  await click(submit);
  await until(
    () => patches().length === 2 && patches()[1].finished,
    'conflicting department edit',
  );
  assert.deepEqual(patches()[1].body.assignedEmployeeIds, [packer.id]);
  assert.deepEqual(patches()[1].body.removeForwardedAssignmentIds ?? [], []);
  await wait(
    `(${forwardedRegion})?.innerText.includes('Department conflict') && (${forwardedRegion})?.innerText.includes('Neha Roy')`,
  );
  assert.equal(await evaluate(`(${title}).value`), 'Unsaved Admin title');
  assert.equal(
    await evaluate(`(${description}).value`),
    'Unsaved Admin description',
  );
  assert.equal(await evaluate(`(${departmentField}).value`), packing.id);
  await wait(`(${dueDateField})?.value === '2031-01-02'`);
  await click(remove);
  await wait(`!!(${undo})`);
  await click(submit);
  await wait('location.pathname === "/tasks"');
  assert.deepEqual(patches()[2].body.removeForwardedAssignmentIds, [
    forwardedAssignment.assignmentId,
  ]);
  assert.deepEqual(patches()[2].body.assignedEmployeeIds, [packer.id]);
  assert.equal(patches()[2].body.title, 'Unsaved Admin title');
  assert.ok(!Object.hasOwn(patches()[2].body, 'dueDate'));
  assert.equal(adminTask.dueDate, refreshedDeadline);

  await navigate('/tasks/admin-work/edit');
  await wait(
    `(${departmentField})?.value === ${json(packing.id)} && !!(${assigneeCheckbox(packer)})`,
  );
  await enterValue(departmentField, dispatch.id);
  await wait(`!!(${assigneeCheckbox(protectedEmployee)})`);
  await click(assigneeCheckbox(protectedEmployee));
  await click(submit);
  await wait('location.pathname === "/tasks"');
  assert.deepEqual(patches()[3].body.assignedEmployeeIds, [
    protectedEmployee.id,
  ]);
  assert.deepEqual(patches()[3].body.reassignEmployeeIds, [
    protectedEmployee.id,
  ]);
  assert.ok(!Object.hasOwn(patches()[3].body, 'removeForwardedAssignmentIds'));

  await navigate('/tasks/direct-work/edit');
  await wait(`!!(${assigneeCheckbox(ordinary)})`);
  assert.ok(
    await evaluate(
      `!(${forwardedRegion}) && (${assigneeCheckbox(ordinary)}).checked`,
    ),
  );
  assert.equal(await evaluate(`(${importanceField()}).checked`), false, 'A legacy priority value cannot mark a task Important');
  await click(importanceField());
  await click(submit);
  await wait('location.pathname === "/tasks"');
  const legacyPatch = requests.find(
    (call) => call.path === '/api/tasks/direct-work' && call.method === 'PATCH',
  );
  assert.deepEqual(legacyPatch.body.assignedEmployeeIds, [ordinary.id]);
  assert.equal(legacyPatch.body.isImportant, true);
  assert.ok(!Object.hasOwn(legacyPatch.body, 'priority'));
  assert.ok(!Object.hasOwn(legacyPatch.body, 'removeForwardedAssignmentIds'));

  const createTitle = field('Task title');
  const createDepartment = field('Task department', 'select');
  const assignTask = select('button[title="Assign task"]');
  const creations = () => requests.filter((call) => call.path === '/api/tasks' && call.method === 'POST');
  async function prepareTaskCreation(taskTitle) {
    await navigate('/tasks/new');
    await wait(`!!(${createTitle}) && !!(${createDepartment})`);
    assert.equal(await evaluate(`(${importanceField()}).checked`), false);
    await enterValue(createTitle, taskTitle);
    await enterValue(field('Due date'), '2031-01-02');
    await enterValue(createDepartment, dispatch.id);
    await wait(`!!(${assigneeCheckbox(ordinary)})`);
    await click(assigneeCheckbox(ordinary));
  }

  await prepareTaskCreation('Ordinary task creation');
  await click(assignTask);
  await wait('location.pathname === "/tasks"');
  const [creation] = creations();
  assert.deepEqual(creation.body.assignedEmployeeIds, [ordinary.id]);
  assert.equal(creation.body.isImportant, false);
  assert.ok(
    !Object.hasOwn(creation.body, 'removeForwardedAssignmentIds') &&
      !Object.hasOwn(creation.body, 'reassignEmployeeIds'),
  );

  await prepareTaskCreation('Important task creation');
  await click(importanceField());
  await screenshot('desktop-task-importance');
  await click(assignTask);
  await wait('location.pathname === "/tasks"');
  assert.equal(creations()[1].body.isImportant, true);

  await viewport(375);
  await prepareTaskCreation('First task in batch');
  await click(importanceField());
  const addTask = buttonText('document', 'Add another task');
  await click(addTask);
  await enterValue(select('fieldset input[required]'), 'Second task in batch');
  assert.equal(await evaluate(`(${importanceField(1)}).checked`), false);
  assert.equal(await evaluate(`(${importanceField()}).checked`), true);
  assert.ok(await evaluate(mobileWidthFits));
  await screenshot('mobile-task-importance');
  await click(assignTask);
  await wait('location.pathname === "/tasks"');
  const batch = creations()[2].body.items;
  assert.deepEqual(batch.map(({ isImportant }) => isImportant), [true, false]);
  assert.ok([creations()[0].body, creations()[1].body, ...batch].every((item) => !Object.hasOwn(item, 'priority')));

  const taskDetails = select('form section[aria-label="Task details"]');
  const taskDetailsHeading = select('form section[aria-label="Task details"] header');
  const supervisorDepartmentField = select('form section[aria-label="Task details"] header select[aria-label="Department"]');
  const taskDetailsBodyText = `Array.from((${taskDetails}).children)
    .filter((element) => element.tagName !== 'HEADER')
    .map((element) => element.innerText).join('\\n')`;
  const noDepartmentRows = `!/(^|\\n)(Department|Shop(?: for this department)?)(\\n|$)/.test(${taskDetailsBodyText})`;
  const visibleBackLinks = `Array.from(document.querySelectorAll('a[title="Back to Tasks"], a[aria-label="Back to Tasks"]'))
    .filter((link) => link.getClientRects().length > 0)`;
  const dispatchPlacement = `${dispatchShop.code} · ${dispatch.name}`;
  const assigneePanel = select('form section[aria-labelledby="task-assignees"]');
  const assigneeSearch = field('Find a person');
  singleSupervisorDepartment = true;
  const beforeSingleDepartment = requests.length;
  await viewport(1366);
  await switchRole('supervisor', '/tasks/new');
  await wait(`!!(${assigneeCheckbox(priya)})`);
  assert.ok(await evaluate(`(${taskDetailsHeading}).innerText.includes(${json(dispatchPlacement)}) &&
    !(${taskDetailsHeading}).innerText.includes(${json(company.name)}) && ${noDepartmentRows} &&
    !(${taskDetails}).querySelector('select') && !(${assigneePanel}).querySelector('select')`));
  assert.ok(await evaluate(`(${visibleBackLinks}).length === 1 &&
    !(${taskDetails}).contains((${visibleBackLinks})[0])`));
  assert.ok(requests.slice(beforeSingleDepartment).some(({ path, query, scope }) =>
    path === '/api/tasks/assignees' && query.departmentId === dispatch.id && scope === company.id,
  ));
  assert.ok(await evaluate(`(${assigneePanel}).innerText.includes('0 selected') &&
    !(${assigneeCheckbox(packer)})`));
  assert.ok(await evaluate(`(${assigneePanel}).getBoundingClientRect().left >= (${taskDetails}).getBoundingClientRect().right`));
  await screenshot('supervisor-assign-single-department-desktop');

  await enterValue(createTitle, 'Single department assignment');
  await enterValue(dueDateField, '2031-01-02');
  assert.equal(await evaluate(`(${assignTask}).disabled`), true);
  await enterValue(assigneeSearch, priya.name);
  await wait(`!!(${assigneeCheckbox(priya)}) && !(${assigneeCheckbox(ordinary)})`);
  assert.equal(await evaluate(`(${assigneeCheckbox(priya)}).checked`), false);
  await click(assigneeCheckbox(priya));
  await click(assignTask);
  await wait('location.pathname === "/tasks"');
  assert.equal(creations().at(-1).body.departmentId, dispatch.id);
  assert.deepEqual(creations().at(-1).body.assignedEmployeeIds, [priya.id]);

  singleSupervisorDepartment = false;
  await viewport(375);
  await navigate('/tasks/new');
  await wait(`Array.from((${supervisorDepartmentField})?.options ?? [], (option) => option.value).includes(${json(packing.id)})`);
  assert.deepEqual(
    await evaluate(`Array.from((${supervisorDepartmentField}).options, ({ value, text }) => [value, text])`),
    [['', 'Select a department'], [dispatch.id, dispatchPlacement], [packing.id, packing.name]],
  );
  assert.ok(await evaluate(`!(${taskDetailsHeading}).innerText.includes(${json(company.name)}) &&
    (${supervisorDepartmentField}).value === '' && ${mobileWidthFits} &&
    !(${assigneePanel}).querySelector('select, input[type="checkbox"]') &&
    (${assigneePanel}).getBoundingClientRect().top >= (${taskDetails}).getBoundingClientRect().bottom`));
  assert.ok(await evaluate(`(${visibleBackLinks}).length === 1 &&
    (${taskDetails}).contains((${visibleBackLinks})[0]) && !!(${visibleBackLinks})[0].querySelector('svg')`));
  await enterValue(supervisorDepartmentField, dispatch.id);
  await wait(`!!(${assigneeCheckbox(ordinary)}) && !(${assigneeCheckbox(packer)})`);
  await click(assigneeCheckbox(ordinary));
  await enterValue(supervisorDepartmentField, packing.id);
  await wait(`!!(${assigneeCheckbox(packer)}) && !(${assigneeCheckbox(ordinary)})`);
  assert.ok(await evaluate(`(${assigneePanel}).innerText.includes('0 selected') &&
    !(${assigneeCheckbox(packer)}).checked && (${assignTask}).innerText.includes('Assign task') &&
    (${assignTask}).querySelector('span').getBoundingClientRect().width > 10 && ${noDepartmentRows} &&
    (${taskDetails}).querySelectorAll('select').length === 1`));
  await screenshot('supervisor-assign-multiple-departments-mobile');

  assert.deepEqual(
    requests.filter(
      ({ method, path, body }) =>
        method === 'POST' &&
        path.endsWith('/progress') &&
        body?.action === 'STARTED',
    ),
    [],
  );
  assert.deepEqual(commentRequests(), []);
  assert.deepEqual(errors, []);
  console.log(
    'PASS: employee daily checklist, submission and latest updates, desktop and mobile inline task updates, gallery, browser camera, native picker simulation, multipart photos and retry, read-only task progress and assignment history, saved evidence, handoff, employee pages, legacy rosters, search, stale requests, automatic-start controls, completion, exact Admin removal, conflict recovery, ordinary task workflows, and Supervisor assignment with one or multiple departments.',
  );
} catch (error) {
  console.error('Browser diagnostics:', diagnostics.slice(-1500));
  throw error;
} finally {
  firstWrite.release();
  slowSearch.release();
  firstEmployeeProgress.release();
  firstDailySubmit.release();
  socket?.close();
  browser.kill();
  console.log('Browser artifacts: ' + profile);
}
