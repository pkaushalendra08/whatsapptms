import type { MigrationInterface, QueryRunner } from 'typeorm';

export class SnapshotAssignmentNoticeTitles1795055400058 implements MigrationInterface {
  async up(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive)
      throw new Error('Snapshot titles in a transaction.');
    await runner.query(`
      ALTER TABLE public.task_assignment_notifications ADD COLUMN task_title text;
      UPDATE public.task_assignment_notifications n SET task_title = t.title
        FROM public.task_assignments a JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
        WHERE a.company_id = n.company_id AND a.id = n.assignment_id;
      ALTER TABLE public.task_assignment_notifications ALTER COLUMN task_title SET NOT NULL;

      CREATE FUNCTION public.snapshot_assignment_notice_title() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        SELECT t.title INTO STRICT NEW.task_title
          FROM public.task_assignments a JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
          WHERE a.company_id = NEW.company_id AND a.id = NEW.assignment_id;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER snapshot_assignment_notice_title BEFORE INSERT ON public.task_assignment_notifications
        FOR EACH ROW EXECUTE FUNCTION public.snapshot_assignment_notice_title();
      REVOKE ALL ON FUNCTION public.snapshot_assignment_notice_title() FROM PUBLIC;
    `);
  }

  async down(runner: QueryRunner): Promise<void> {
    if (!runner.isTransactionActive)
      throw new Error('Revert title snapshots in a transaction.');
    await runner.query(
      'LOCK TABLE public.task_assignment_notifications IN ACCESS EXCLUSIVE MODE',
    );
    const [state] = await runner.query(
      'SELECT EXISTS (SELECT 1 FROM public.task_assignment_notifications) AS used',
    );
    if (state?.used !== false)
      throw new Error(
        'Preserve assignment notification titles before reverting.',
      );
    await runner.query(`
      DROP TRIGGER snapshot_assignment_notice_title ON public.task_assignment_notifications;
      DROP FUNCTION public.snapshot_assignment_notice_title();
      ALTER TABLE public.task_assignment_notifications DROP COLUMN task_title;
    `);
  }
}
