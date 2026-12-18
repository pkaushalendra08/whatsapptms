import {
  formatNotificationMessage,
  notificationMessageLimit,
  type NotificationKind,
} from './notification-message';

test.each<[NotificationKind, string, string?]>([
  ['ASSIGNED', 'New task assigned: Count boxes'],
  ['FORWARDED', 'Task forwarded: Count boxes'],
  ['DELETED', 'Task deleted: Count boxes'],
  ['ADDED', 'Please collect the report for: Count boxes'],
  ['REMOVED', 'Report collection responsibility removed: Count boxes'],
  ['ADMIN_RETURN', 'Request returned by Admin: Count boxes', 'REJECT'],
  ['SUPERVISOR_MESSAGE', 'Freeze request rejected: Count boxes', 'REJECT'],
  ['SUPERVISOR_MESSAGE', 'New response: Count boxes', 'REPLY'],
  ['ADMIN_REVIEW', 'Freeze request requires your review: Count boxes'],
  ['ASSISTANCE', 'Count boxes'],
])(
  '%s formats only meaningful content',
  (kind, expected, action = undefined) => {
    expect(
      formatNotificationMessage(
        kind,
        'TSK-AB1234 Count\nboxes 00000000-0000-4000-8000-000000000000',
        action,
      ),
    ).toBe(expected);
    expect(formatNotificationMessage(kind, null, action)).toMatch(/^[^:]+$/);
    expect(formatNotificationMessage(kind, '  TSK-123ABC  ', action)).toBe(
      formatNotificationMessage(kind, '', action),
    );
  },
);

test('uses one inclusive length limit, retains whole words and handles an unbroken Unicode word', () => {
  const exact = 'x'.repeat(notificationMessageLimit);
  expect(formatNotificationMessage('ASSISTANCE', exact)).toBe(exact);
  const long = formatNotificationMessage('ASSIGNED', 'stock '.repeat(45));
  expect(long).toMatch(/^New task assigned:( stock)+\.\.\.$/);
  expect(long.length).toBeLessThanOrEqual(notificationMessageLimit);
  expect(formatNotificationMessage('ASSISTANCE', '📦'.repeat(150))).toBe(
    '📦'.repeat(notificationMessageLimit - 3) + '...',
  );
  expect(formatNotificationMessage('ASSIGNED', 'x'.repeat(150))).toMatch(
    /^New task assigned: x+\.\.\.$/,
  );
});
