export type NotificationKind =
  | 'ASSIGNED'
  | 'FORWARDED'
  | 'DELETED'
  | 'ADDED'
  | 'REMOVED'
  | 'ADMIN_RETURN'
  | 'SUPERVISOR_MESSAGE'
  | 'ADMIN_REVIEW'
  | 'ASSISTANCE';

export const notificationMessageLimit = 120;

// The bell fits a 20rem popover. Apply its preview budget once, including the ellipsis.
export function formatNotificationMessage(
  kind: NotificationKind,
  detail: string | null,
  action?: string,
): string {
  const labels: Record<NotificationKind, string> = {
    ASSIGNED: 'New task assigned',
    FORWARDED: 'Task forwarded',
    DELETED: 'Task deleted',
    ADDED: 'Please collect the report',
    REMOVED: 'Report collection responsibility removed',
    ADMIN_RETURN: 'Request returned by Admin',
    SUPERVISOR_MESSAGE:
      action === 'REPLY' ? 'New response' : 'Freeze request rejected',
    ADMIN_REVIEW: 'Freeze request requires your review',
    ASSISTANCE: 'New assistance message',
  };
  const label = labels[kind];
  const content = (detail ?? '')
    .replace(
      /\b(?:TSK-[A-Z0-9]{6}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/gi,
      '',
    )
    .replace(/\s+/gu, ' ')
    .trim();
  if (!content) return label;
  const message =
    kind === 'ASSISTANCE'
      ? content
      : `${label}${kind === 'ADDED' ? ' for' : ''}: ${content}`;
  const characters = Array.from(message);
  if (characters.length <= notificationMessageLimit) return message;
  const end = notificationMessageLimit - 3;
  const prefix = characters.slice(0, end).join('');
  const boundary = prefix.lastIndexOf(' ');
  // Keep part of a single oversized first word instead of leaving only the label.
  const contentStart = message.length - content.length;
  const wholeWords =
    characters[end] !== ' ' && boundary > contentStart
      ? prefix.slice(0, boundary)
      : prefix;
  return wholeWords.trimEnd() + '...';
}
