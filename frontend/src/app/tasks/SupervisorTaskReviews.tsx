import { PencilSquareIcon, PhotoIcon, XMarkIcon } from '@heroicons/react/24/outline';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import type { Task } from '../dashboard/types';
import { ApiError, apiBlob } from '../lib/api';
import { formatDateTimeInIndia } from '../lib/date';
import { openTaskReviewPhoto, TaskReviewPhoto } from './TaskReviewPhoto';
import { TaskUpdateNoteField, taskUpdatePhotoError } from './TaskQuickUpdate';
import { hierarchyMessageLimit, type useTaskHierarchy } from './task-hierarchy';
import { hierarchyRejectionRemarks, reviewEmployeeName, supervisorReviewRows } from './task-hierarchy-data';
import type {
  HierarchyEvent,
  HierarchyReviewItem,
} from './task-hierarchy-data';
import styles from './SupervisorTaskReviews.module.css';
import taskStyles from './tasks.module.css';

type Controls = ReturnType<typeof useTaskHierarchy>;
type ReviewAction = 'update' | 'reject';
const actionClass = `overview-outline-action ${styles.action}`;
const iconActionClass = `overview-text-action ${taskStyles.taskUpdatePhoto}`;
const reportControlId = 'supervisor-daily-report';

function canAddReviewUpdate(item: HierarchyReviewItem) {
  return item.active && (item.stage === 'SUPERVISOR_REVIEW' || item.stage === 'SUPERVISOR_REWORK');
}

function canRejectReview(item: HierarchyReviewItem) {
  return item.active && item.stage === 'SUPERVISOR_REVIEW';
}

function requestError(failure: unknown, fallback: string) {
  return failure instanceof ApiError ? failure.message : fallback;
}

function ReviewEvidence({ item, priorRemark, reviews }: {
  item: HierarchyReviewItem;
  priorRemark?: HierarchyEvent;
  reviews: SupervisorReviewControls;
}) {
  const editorId = useId();
  const editor = reviews.editor?.item.id === item.id ? reviews.editor : undefined;
  const remarks = hierarchyRejectionRemarks(item.events);
  const isToday = item.localDate === reviews.localDate;
  const supervisorUpdate = item.events.findLast(({ type, message }) => type === 'SUPERVISOR_UPDATE' && message);
  const name = reviewEmployeeName(item);
  const photoLabel = `Open update photo from ${name} in new tab`;
  const photoIcon = <PhotoIcon aria-hidden="true" className="size-4" />;

  return (
    <li className={styles.rowReview} data-review-evidence={item.id}>
      <div className={`${styles.strip} ${styles.employeeUpdate}`} data-message="employee" data-stage={item.stage}>
        <p className={styles.employeeUpdateText}>
          <strong>{name}:</strong>{' '}{item.note ?? 'No update note.'}
        </p>
        <div className={styles.employeeUpdateMeta}>
          <span className={styles.updateBadge} data-update-age={isToday ? 'today' : 'old'}>{isToday ? 'Today' : 'Old'}</span>
          {item.hasPhoto && item.photoWebViewLink ? (
            <a href={item.photoWebViewLink} target="_blank" rel="noopener noreferrer" className={iconActionClass} aria-label={photoLabel}>
              {photoIcon}
            </a>
          ) : item.hasPhoto ? (
            <button type="button" className={iconActionClass} aria-label={photoLabel}
              onClick={() => void openTaskReviewPhoto({ itemId: item.id, readPhoto: reviews.readPhoto })}>
              {photoIcon}
            </button>
          ) : null}
          {canAddReviewUpdate(item) ? (
            <div className="inline-flex gap-1">
              <button type="button" className={iconActionClass}
                aria-label="Add Supervisor update" title="Add Supervisor update" aria-expanded={editor?.action === 'update'}
                aria-controls={editor?.action === 'update' ? editorId : undefined} disabled={reviews.pending}
                onClick={(event) => reviews.openEditor(item, 'update', event)}>
                <PencilSquareIcon aria-hidden="true" className="size-4" />
              </button>
              {canRejectReview(item) ? (
                <button type="button" className={`${iconActionClass} ${styles.reject}`}
                  aria-label="Not Approve" title="Not Approve" aria-expanded={editor?.action === 'reject'}
                  aria-controls={editor?.action === 'reject' ? editorId : undefined} disabled={reviews.pending}
                  onClick={(event) => reviews.openEditor(item, 'reject', event)}>
                  <XMarkIcon aria-hidden="true" className="size-4" strokeWidth={2} />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      {editor ? (
        <ReviewEditor key={editor.action} id={editorId} action={editor.action}
          unavailableReason={reviews.editorUnavailable} pending={reviews.pending}
          onClose={reviews.closeEditor} onSave={reviews.saveEditor} onUseLatest={reviews.useLatestEditorItem} />
      ) : null}
      {supervisorUpdate ? <ReviewRemark remark={supervisorUpdate} readPhoto={reviews.readEventPhoto} /> : null}
      {(remarks.length ? remarks : priorRemark ? [priorRemark] : []).map((remark) => (
        <ReviewRemark key={remark.id} remark={remark} />
      ))}
    </li>
  );
}

function ReviewRemark({ remark, readPhoto }: { remark: HierarchyEvent; readPhoto?: Controls['readEventPhoto'] }) {
  const adminRemark = remark.type === 'ADMIN_REJECTED';
  const supervisorUpdate = remark.type === 'SUPERVISOR_UPDATE';
  return (
    <div className={supervisorUpdate ? `${styles.strip} ${styles.employeeUpdate}` : styles.strip}
      data-message={supervisorUpdate ? 'supervisor' : 'rejection'}>
      {adminRemark ? (
        <div className={styles.stripHeader}>
          <p className={styles.stripTitle}>Admin rejection remark</p>
          <time className={styles.time} dateTime={remark.occurredAt}>{formatDateTimeInIndia(remark.occurredAt)}</time>
        </div>
      ) : null}
      <p className={`${styles.message} min-w-0`}>
        {adminRemark ? null : <><strong>{supervisorUpdate ? remark.actorName ?? 'Supervisor' : 'Supervisor'}:</strong>{' '}</>}
        {remark.message}
      </p>
      {supervisorUpdate && remark.hasPhoto && readPhoto ? (
        <button type="button" className={iconActionClass} aria-label="Open Supervisor update photo in new tab"
          onClick={() => void openTaskReviewPhoto({ itemId: remark.id, readPhoto })}>
          <PhotoIcon aria-hidden="true" className="size-4" />
        </button>
      ) : null}
    </div>
  );
}

export function SupervisorProgress({ taskId, companyId, progress }: {
  taskId: string; companyId: string; progress: NonNullable<Task['latestSupervisorProgress']>;
}) {
  const readPhoto = useCallback((updateId: string, signal: AbortSignal) => apiBlob(
    `/tasks/${encodeURIComponent(taskId)}/updates/${encodeURIComponent(updateId)}/photo`,
    { headers: { 'x-company-id': companyId }, signal },
  ), [taskId, companyId]);

  return (
    <div className={styles.strip} data-message="supervisor-progress">
      <div className={styles.stripHeader}>
        <p className={styles.stripTitle}>Supervisor progress</p>
        <span className={styles.progress}>{progress.status === 'COMPLETED' ? 'Done' : 'Working'}</span>
      </div>
      {progress.note ? <p className={styles.message}>{progress.note}</p> : null}
      <time className={styles.time} dateTime={progress.recordedAt}>{formatDateTimeInIndia(progress.recordedAt)}</time>
      {progress.hasPhoto ? (
        <TaskReviewPhoto key={progress.updateId} itemId={progress.updateId} readPhoto={readPhoto} alt="Supervisor progress photo" />
      ) : null}
    </div>
  );
}

function ReviewEditor({ id, action, unavailableReason, pending, onClose, onSave, onUseLatest }: {
  id: string;
  action: ReviewAction;
  unavailableReason?: string;
  pending: boolean;
  onClose: () => void;
  onSave: (message: string, photo?: File) => Promise<boolean>;
  onUseLatest?: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const saving = useRef(false);
  const fieldId = useId();
  const errorId = useId();
  const [message, setMessage] = useState('');
  const [photo, setPhoto] = useState<File>();
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState(false);
  const rejecting = action === 'reject';
  const fieldLabel = rejecting ? 'Rejection reason' : 'Supervisor message';

  useEffect(() => {
    field.current?.focus();
  }, []);

  function changeMessage(value: string) {
    setMessage(value);
    setInvalid(false);
    setError('');
  }

  function selectPhoto(file: File) {
    const error = taskUpdatePhotoError(file);
    setError(error ?? '');
    if (!error) setPhoto(file);
  }

  function cancel() {
    if (!saving.current) onClose();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || saving.current || unavailableReason) return;
    const text = message.trim();
    if (!text || text.length > hierarchyMessageLimit) {
      setInvalid(true);
      setError(`${fieldLabel} must contain 1 to ${hierarchyMessageLimit.toLocaleString('en-IN')} characters.`);
      field.current?.focus();
      return;
    }
    saving.current = true;
    setError('');
    setInvalid(false);
    try {
      if (await onSave(text, photo)) onClose();
    } catch (failure) {
      setError(requestError(failure, rejecting ? 'Could not save the rejection. Try again.' : 'Could not save the update. Try again.'));
    } finally {
      saving.current = false;
    }
  }

  const description = error || unavailableReason ? errorId : undefined;
  const form = (
    <form id={id} className={rejecting ? `${styles.form} ${styles.inlineEditor}` : taskStyles.quickUpdateForm}
      aria-labelledby={rejecting ? `${fieldId}-label` : undefined} aria-label={rejecting ? undefined : 'Supervisor update'} aria-busy={pending}
      onSubmit={(event) => void submit(event)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || pending || saving.current) return;
        event.preventDefault();
        onClose();
      }}
    >
      {rejecting ? (
        <>
          <label id={`${fieldId}-label`} htmlFor={fieldId}>{fieldLabel}</label>
          <textarea id={fieldId} ref={field} className={`workspace-field ${styles.field}`} rows={3}
            maxLength={hierarchyMessageLimit} required value={message} disabled={pending}
            aria-invalid={invalid || undefined} aria-describedby={description} onChange={(event) => changeMessage(event.target.value)} />
        </>
      ) : (
        <TaskUpdateNoteField field={field} label={fieldLabel} placeholder="Note" note={message} required busy={pending}
          unavailable={Boolean(unavailableReason)} errorId={description} photo={photo}
          onChange={changeMessage} onSelectPhoto={selectPhoto} onClose={cancel} />
      )}
      {error || unavailableReason ? (
        <p id={errorId} className={styles.error} role="alert">{error || unavailableReason}</p>
      ) : null}
      {error && unavailableReason ? <p className={styles.context}>{unavailableReason}</p> : null}
      {onUseLatest ? (
        <div>
          <button type="button" className={actionClass} disabled={pending} onClick={() => {
            onUseLatest();
            setError('');
            field.current?.focus({ preventScroll: true });
          }}>Use latest review revision</button>
        </div>
      ) : null}
      {rejecting ? (
        <div className={styles.actions}>
          <button type="button" className={actionClass} disabled={pending} onClick={cancel}>Cancel</button>
          <button type="submit" className={`${actionClass} ${styles.reject}`} disabled={pending || Boolean(unavailableReason)}>
            {pending ? 'Saving…' : 'Not Approve'}
          </button>
        </div>
      ) : null}
    </form>
  );
  return rejecting ? form : <div className={`${taskStyles.quickUpdateOptions} ${styles.inlineEditor}`}>{form}</div>;
}

type ReviewUi = {
  scopeKey?: string;
  editor?: { action: ReviewAction; item: HierarchyReviewItem };
  notice?: { taskId: string; message: string };
  reportError?: string;
  submittingReport?: boolean;
};

export function useSupervisorTaskReviews(controls: Controls, onRefreshTasks: () => void, scopeKey?: string) {
  const { data, error, errorStatus, loading, localDate, pending, refresh } = controls;
  const editorTrigger = useRef<{ button: HTMLButtonElement; taskLink?: HTMLAnchorElement | null } | null>(null);
  const activeScope = useRef<string | undefined>(undefined);
  const submitting = useRef<{ scopeKey: string } | undefined>(undefined);
  const [ui, setUi] = useState<ReviewUi>({ scopeKey });
  const scopeDenied = errorStatus === 401 || errorStatus === 403;
  const scopedUi = ui.scopeKey === scopeKey ? ui : undefined;
  const editor = scopeDenied ? undefined : scopedUi?.editor;
  if (!scopedUi) setUi({ scopeKey });
  else if (scopeDenied && ui.editor) setUi({ ...ui, editor: undefined });

  useLayoutEffect(() => {
    activeScope.current = scopeKey;
    return () => { activeScope.current = undefined; };
  }, [scopeKey]);

  function updateUi(change: Partial<ReviewUi>) {
    setUi((previous) => ({ ...(previous.scopeKey === scopeKey ? previous : {}), scopeKey, ...change }));
  }

  const report = data?.report?.localDate === localDate ? data.report : null;
  const reportFollowUpPending = Boolean(report && data?.reportFollowUpPending);
  const canSubmitReport = Boolean(data && (!report || reportFollowUpPending) && !error && !loading && !pending && !scopedUi?.submittingReport &&
    data.retainedTasks.every(({ message, hasProgressToday }) => Boolean(message?.trim()) || hasProgressToday === true));
  const rowsByTask = useMemo(() => supervisorReviewRows(data?.items ?? []), [data?.items]);
  const currentEditorItem = editor && data?.items.find((item) => item.id === editor.item.id &&
    (editor.action === 'reject' ? canRejectReview(item) : canAddReviewUpdate(item)));
  const latestEditorItem = currentEditorItem && currentEditorItem.revision !== editor?.item.revision
    ? currentEditorItem : undefined;

  function editorUnavailable() {
    if (!editor || !data) return undefined;
    if (!currentEditorItem) return 'This review is no longer available for that action.';
    return latestEditorItem ? 'Confirm the latest review revision before trying again.' : undefined;
  }

  function openEditor(item: HierarchyReviewItem, action: ReviewAction, event: MouseEvent<HTMLButtonElement>) {
    const button = event.currentTarget;
    editorTrigger.current = { button, taskLink: button.closest('ul[aria-label="Tasks"] > li')?.querySelector<HTMLAnchorElement>('h2 a') };
    updateUi({ notice: undefined, editor: { action, item } });
  }

  function closeEditor() {
    updateUi({ editor: undefined });
    const origin = editorTrigger.current;
    requestAnimationFrame(() => {
      if (activeScope.current !== scopeKey) return;
      const focusTarget = origin?.button.isConnected && !origin.button.disabled ? origin.button
        : origin?.taskLink?.isConnected ? origin.taskLink : document.getElementById(reportControlId);
      focusTarget?.focus({ preventScroll: true });
    });
  }

  async function saveEditor(message: string, photo?: File) {
    if (!editor || editorUnavailable()) return false;
    const rejecting = editor.action === 'reject';
    const result = rejecting ? await controls.reject(editor.item, message) : await controls.addItemUpdate(editor.item, message, photo);
    if (!result || activeScope.current !== scopeKey) return false;
    if (rejecting) updateUi({ notice: {
      taskId: editor.item.taskId,
      message: 'Update returned to the employee.',
    } });
    onRefreshTasks();
    return true;
  }

  async function submitReport() {
    if (!scopeKey || !canSubmitReport || submitting.current?.scopeKey === scopeKey) return;
    const request = { scopeKey };
    submitting.current = request;
    updateUi({ submittingReport: true, notice: undefined, reportError: undefined });
    try {
      const result = await controls.submitReport(localDate, report?.latestSubmittedAt ?? report?.submittedAt);
      if (result?.report && activeScope.current === scopeKey) onRefreshTasks();
    } catch (failure) {
      if (activeScope.current === scopeKey)
        updateUi({ reportError: requestError(failure, 'Could not submit the daily report. Try again.') });
    } finally {
      if (submitting.current === request) submitting.current = undefined;
      if (activeScope.current === scopeKey) updateUi({ submittingReport: false });
    }
  }

  return {
    error, loading, pending, refresh, report, reportFollowUpPending, editor, canSubmitReport, localDate,
    notice: scopedUi?.notice, reportError: scopedUi?.reportError, submittingReport: scopedUi?.submittingReport === true,
    readPhoto: controls.readPhoto, readEventPhoto: controls.readEventPhoto, rowsByTask,
    openEditor, closeEditor, saveEditor, submitReport, editorUnavailable: editorUnavailable(),
    useLatestEditorItem: editor && latestEditorItem
      ? () => updateUi({ editor: { ...editor, item: latestEditorItem } })
      : undefined,
  };
}

type SupervisorReviewControls = ReturnType<typeof useSupervisorTaskReviews>;

export function SupervisorTaskReviewEvidence({ taskId, reviews }: {
  taskId: string;
  reviews: SupervisorReviewControls;
}) {
  const row = reviews.rowsByTask.get(taskId);
  if (!row) return null;
  const notice = reviews.notice?.taskId === taskId ? reviews.notice.message : undefined;
  return (
    <>
      <ul className={styles.rowEvidence} aria-label="Submitted employee updates">
        {row.evidence.map((item) => {
          const earlierRemarks = row.remarks.get(item.assignmentId)?.filter(({ occurredAt }) => Date.parse(occurredAt) < Date.parse(item.recordedAt));
          const priorRemark = earlierRemarks?.sort((first, second) => Date.parse(second.occurredAt) - Date.parse(first.occurredAt))[0];
          return <ReviewEvidence key={item.id} item={item} priorRemark={priorRemark} reviews={reviews} />;
        })}
      </ul>
      {notice ? <p role="status" className={styles.notice}>{notice}</p> : null}
    </>
  );
}

export function SupervisorDailyReport({ reviews }: { reviews: SupervisorReviewControls }) {
  const { canSubmitReport, error, loading, pending, report, reportError, reportFollowUpPending, submittingReport } = reviews;
  const submittedAt = report?.latestSubmittedAt ?? report?.submittedAt;
  return (
    <div id={reportControlId} className={styles.reportControls} role="group" aria-label="Supervisor daily report" tabIndex={-1}>
      {submittedAt && !reportFollowUpPending ? (
        <p className={styles.reportStatus} role="status">Submitted</p>
      ) : (
        <button type="button" className={'workspace-primary ' + styles.action} aria-busy={submittingReport}
          disabled={!canSubmitReport} onClick={() => void reviews.submitReport()}>
          {submittingReport ? 'Submitting…' : 'Submit Daily Report'}
        </button>
      )}
      {reportError ? <p role="alert" className={styles.error}>{reportError}</p> : null}
      {error ? (
        <div className={styles.loadError}>
          <p role="alert" className={styles.error}>{error}</p>
          <button type="button" className={actionClass} disabled={loading || pending} onClick={() => void reviews.refresh()}>Retry reviews</button>
        </div>
      ) : null}
    </div>
  );
}

