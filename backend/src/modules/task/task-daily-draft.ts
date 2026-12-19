import type { EntityManager } from 'typeorm';

// Used by readers that also support databases predating daily drafts.
export const dailyDraftsAvailable = `EXISTS (
  SELECT 1 FROM pg_catalog.pg_attribute
  WHERE attrelid = 'public.task_progress_updates'::regclass
    AND attname = 'daily_draft' AND attnum > 0 AND NOT attisdropped
)`;

export async function hasDailyDrafts(manager: EntityManager) {
  const [schema] = await manager.query(
    `SELECT ${dailyDraftsAvailable} AS available`,
  );
  return schema?.available === true;
}

export function publishedProgressTable(dailyDrafts: boolean) {
  return dailyDrafts
    ? '(SELECT * FROM public.task_progress_updates WHERE NOT daily_draft)'
    : 'public.task_progress_updates';
}
