import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assignmentNoticeHref, readTaskInbox, rescheduleNoticeHref } from '../src/components/task-notification-inbox.ts';

const notice = { id: 'added', companyId: 'shop', taskId: 'task', assignmentId: 'assignment', taskTitle: 'Check boxes' };

test('uses the server message verbatim and keeps the company-scoped task link', () => {
  const assignment = { ...notice, kind: 'ASSIGNED', message: 'New task assigned: Check boxes', referenceId: 'TSK-ABC123' };
  const forward = { ...assignment, id: 'forwarded', kind: 'FORWARDED', message: 'Task forwarded: Check boxes' };
  const inbox = readTaskInbox('assignment', { unread: 2, previews: [assignment, forward, forward] }, 'EMPLOYEE');
  assert.equal(inbox.unread, 2);
  assert.deepEqual(inbox.previews.map(({ message }) => message), [
    assignment.message, forward.message,
  ]);
  assert.equal(assignmentNoticeHref(inbox.previews[1]), '/tasks?taskId=task&company=shop');
  assert.equal(readTaskInbox('assignment', { unread: 1, previews: [assignment] }, 'SUPERVISOR').previews.length, 1);
  assert.equal(readTaskInbox('assignment', { unread: 1, previews: [forward] }, 'SUPERVISOR'), undefined);
  assert.deepEqual(readTaskInbox('assignment', { unread: 0, previews: [] }, 'EMPLOYEE'), { unread: 0, previews: [] });
});

test('shows both reporting changes once and keeps the server unread count', () => {
  const added = { ...notice, kind: 'ADDED', message: 'Server-provided added message' };
  const removed = { ...notice, id: 'removed', kind: 'REMOVED', message: 'Server-provided removed message' };
  const inbox = readTaskInbox('reporting', { unread: 7, latestChangeId: removed.id, previews: [removed, added, added] });
  assert.equal(inbox.unread, 7);
  assert.equal(inbox.latestChangeId, removed.id);
  assert.deepEqual(inbox.previews.map(({ id, message }) => [id, message]), [
    [removed.id, removed.message],
    [added.id, added.message],
  ]);
  assert.ok(inbox.previews.every(({ companyId }) => companyId === notice.companyId));
});

test('the latest reporting change survives marking the final notification read', () => {
  assert.deepEqual(readTaskInbox('reporting', { unread: 0, latestChangeId: 'seen', previews: [] }),
    { unread: 0, latestChangeId: 'seen', previews: [] });
  assert.deepEqual(readTaskInbox('reporting', { unread: 0, latestChangeId: null, previews: [] }),
    { unread: 0, latestChangeId: null, previews: [] });
});

test('rejects incomplete or unrecognized reporting notices', () => {
  const inbox = { unread: 1, latestChangeId: 'change', previews: [{ ...notice, kind: 'MOVED' }] };
  assert.equal(readTaskInbox('reporting', inbox), undefined);
  assert.equal(readTaskInbox('reporting', { ...inbox, latestChangeId: undefined, previews: [] }), undefined);
  assert.equal(readTaskInbox('reporting', { ...inbox, unread: -1, previews: [] }), undefined);
});

test('preserves the existing deletion inbox and its message', () => {
  const deletion = readTaskInbox('deletion', { unread: 1, previews: [{ ...notice, actorRole: 'SUPERVISOR', message: 'Task deleted: Check boxes' }] });
  assert.equal(deletion.previews[0].message, 'Task deleted: Check boxes');
  assert.equal(Object.hasOwn(deletion, 'latestChangeId'), false);
});

const reschedulePreview = {
  ...notice, id: 'notice-1', requestId: 'request-1', kind: 'ADMIN_RETURN',
  createdAt: '2026-12-16T07:00:00.000Z', message: 'Please confirm the closing count.',
};
const rescheduleInbox = (preview) => ({ unread: 3, latestChangeId: preview.id, previews: [preview, preview] });

test('shows the original Admin return only in the Supervisor inbox', () => {
  const body = rescheduleInbox(reschedulePreview);
  const inbox = readTaskInbox('reschedule', body, 'SUPERVISOR');
  assert.equal(inbox.unread, 3);
  assert.equal(inbox.latestChangeId, reschedulePreview.id);
  assert.equal(inbox.previews.length, 1);
  assert.equal(inbox.previews[0].message, reschedulePreview.message);
  assert.equal(inbox.previews[0].kind, 'ADMIN_RETURN');
  assert.equal(readTaskInbox('reschedule', body, 'EMPLOYEE'), undefined);
});

test('links the requester to the exact company and Freeze Tasks request for their Supervisor message', () => {
  const reply = { ...reschedulePreview, companyId: 'Company B', requestId: 'other&scope=all', kind: 'SUPERVISOR_MESSAGE',
    message: 'Please record the closing count today.', adminMessage: 'Management only' };
  for (const role of ['EMPLOYEE', 'SUPERVISOR']) {
    const [preview] = readTaskInbox('reschedule', rescheduleInbox(reply), role).previews;
    assert.equal(preview.message, reply.message);
    assert.equal(preview.kind, 'SUPERVISOR_MESSAGE');
    assert.ok(!Object.hasOwn(preview, 'adminMessage'));
    const link = new URL(rescheduleNoticeHref(preview), 'https://tms.example');
    assert.equal(link.pathname, '/tasks');
    assert.deepEqual(Object.fromEntries(link.searchParams), { view: 'freeze', requestId: reply.requestId, company: reply.companyId });
  }
});

test('rejects unknown or incomplete reschedule notices and preserves the empty acknowledged inbox', () => {
  for (const fields of [{ requestId: '' }, { message: ' ' }, { kind: 'APPROVAL' }]) {
    assert.equal(readTaskInbox('reschedule', rescheduleInbox({ ...reschedulePreview, ...fields }), 'SUPERVISOR'), undefined);
  }
  const empty = { unread: 0, latestChangeId: 'notice-1', previews: [] };
  assert.deepEqual(readTaskInbox('reschedule', empty, 'SUPERVISOR'), empty);
});
