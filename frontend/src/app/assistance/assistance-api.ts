import { api } from '../lib/api';
import type { PaginatedResponse } from '../dashboard/types';

export type AssistancePagination = Omit<PaginatedResponse<never>, 'items'>;

export type Recipient = { id: string; name: string };
export type AssistanceConversation = {
  id: string;
  companyId: string;
  taskId: string;
  taskReferenceId: string;
  taskTitle: string;
  taskDescription: string;
  companyName: string;
  departmentName: string | null;
  subcategoryName: string | null;
  requesterName: string;
  recipientName: string;
  initialMessage: string;
  sent: boolean;
  replied: boolean;
  updatedAt: string;
};
export type AssistanceMessage = {
  id: string;
  sender: string;
  own: boolean;
  fromRequester: boolean;
  content: string;
  createdAt: string;
};
export type AssistanceNotifications = {
  unread: number;
  previews: {
    id: string;
    companyId: string;
    conversationId: string;
    message: string;
  }[];
};
export type ConversationLink = { id: string; companyId: string };

export const assistanceNotificationsChanged = 'tms-assistance-notifications-changed';

export function assistanceHref({ id, companyId }: ConversationLink) {
  return '/assistance?' + new URLSearchParams({ conversation: id, company: companyId });
}

export function assistanceApi<T>(path: string, companyId?: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  if (companyId) headers.set('x-company-id', companyId);
  return api<T>('/assistance' + path, { ...init, headers });
}
