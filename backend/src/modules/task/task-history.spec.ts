import type { EntityManager } from 'typeorm';
import type { WorkScope } from '../core/core.service';
import { taskHistoryPage, taskHistoryPhoto } from './task-history';

jest.mock('../../database/data-source', () => ({
  ensureDataSourceInitialized: jest.fn(() => {
    throw new Error('Unexpected database connection');
  }),
}));

const company = 'd6e9f6d7-8a61-4481-80db-6595a701d94e';
const task = 'd734dbbd-668d-4286-8bde-fc97ed8a4a86';
const update = '4e0d7567-92f6-46cb-8fda-a3d43e3125da';
const employee = 'cae61160-06e0-4a96-8d7b-5d94e1ce2194';
const department = '2b7aa2ef-3aa6-45cf-9b2e-05b786a2c3d1';
const scope: WorkScope = {
  companyId: company,
  companyName: 'Test company',
  employeeId: employee,
  supervisorDepartmentIds: [department],
};

describe('task history', () => {
  it('paginates scoped progress and completion updates', async () => {
    const completion = {
      id: 'e110bc61-6fdf-4d21-85b0-463887333455',
      action: 'COMPLETED',
      employeeName: 'Test Employee',
      recordedAt: '2026-12-04T04:30:00.000Z',
    };
    const progress = {
      id: '4e0d7567-92f6-46cb-8fda-a3d43e3125da',
      action: 'PROGRESS',
      employeeName: 'Test Employee',
      recordedAt: '2026-12-04T04:00:00.000Z',
      note: 'Stock counted',
    };
    const result = {
      items: [completion, progress],
      total: 5,
      page: 2,
      perPage: 2,
      hasMore: true,
    };
    const query = jest.fn().mockResolvedValue([result]);
    const manager = { query } as unknown as EntityManager;

    await expect(
      taskHistoryPage(manager, scope, task, 'progress', {
        page: '2',
        perPage: '2',
      }),
    ).resolves.toEqual(result);

    const [[sql, parameters]] = query.mock.calls;
    expect(parameters).toEqual([company, task, employee, [department], 2, 2]);
    expect(sql).toContain('FROM public.task_assignments a');
    expect(sql).toContain('JOIN public.task_progress_updates p');
    expect(sql).toContain('WHERE a.company_id = $1 AND a.task_id = $2');
    expect(sql).toContain('p.department_id = ANY($4)');
    expect(sql).toContain('ELSE $3::uuid IS NULL OR a.employee_id = $3 END');
    expect(sql).toContain('p.kind AS action');
    expect(sql).toContain('(p.photo_mime IS NOT NULL) AS "hasPhoto"');
    expect(sql).toContain('p.photo_drive_web_view_link AS "photoWebViewLink"');
    expect(sql).toContain('ORDER BY p.recorded_at DESC, p.id DESC LIMIT $5');
    expect(sql).not.toContain('public.whatsapp_messages');
  });

  it('continues to read assignment history and photos without WhatsApp ledger data', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([{ items: [] }])
      .mockResolvedValueOnce([]);
    const manager = { query } as unknown as EntityManager;

    await taskHistoryPage(manager, scope, task, 'assignment', {});
    await expect(
      taskHistoryPhoto(manager, scope, task, update),
    ).rejects.toThrow('Photo not found.');

    const [[assignmentSql], [photoSql]] = query.mock.calls;
    expect(assignmentSql).toContain('FROM public.task_assignment_history h');
    expect(photoSql).toContain('p.id = $5');
    expect(photoSql).toContain(
      'p.photo_bytes IS NOT NULL OR p.photo_drive_file_id IS NOT NULL',
    );
    expect(assignmentSql).not.toContain('public.whatsapp_messages');
    expect(photoSql).not.toContain('public.whatsapp_messages');
  });

  it('returns legacy binary photos with the same bytes and MIME type', async () => {
    const row = {
      bytes: Buffer.from('legacy image'),
      mime: 'image/jpeg',
      driveFileId: null,
      size: null,
      sha256: null,
    };
    const query = jest.fn().mockResolvedValue([row]);
    const manager = { query } as unknown as EntityManager;

    await expect(
      taskHistoryPhoto(manager, scope, task, update),
    ).resolves.toEqual(row);
  });

  it('loads only the metadata needed to read a Drive photo within the viewer scope', async () => {
    const row = {
      bytes: null,
      mime: 'image/png',
      driveFileId: 'photo-test-ID_1',
      size: 256,
      sha256: 'e'.repeat(64),
    };
    const query = jest.fn().mockResolvedValue([row]);
    const manager = { query } as unknown as EntityManager;

    await expect(
      taskHistoryPhoto(manager, scope, task, update),
    ).resolves.toEqual(row);

    const [[sql, parameters]] = query.mock.calls;
    expect(parameters).toEqual([company, task, employee, [department], update]);
    expect(sql).toContain(
      'p.company_id = a.company_id AND p.assignment_id = a.id',
    );
    expect(sql).toContain('WHERE a.company_id = $1 AND a.task_id = $2');
    expect(sql).toContain('p.department_id = ANY($4)');
    expect(sql).toContain('ELSE $3::uuid IS NULL OR a.employee_id = $3 END');
    expect(sql).toContain('p.photo_drive_file_id AS "driveFileId"');
    expect(sql).toContain('p.photo_sha256 AS sha256');
    expect(sql).not.toContain('photo_drive_web_view_link');
  });

  it.each([
    { size: null, sha256: 'e'.repeat(64) },
    { size: 2 * 1024 * 1024 + 1, sha256: 'e'.repeat(64) },
    { size: 256, sha256: null },
  ])(
    'rejects Drive metadata without a valid size and digest',
    async ({ size, sha256 }) => {
      const query = jest.fn().mockResolvedValue([
        {
          bytes: null,
          mime: 'image/png',
          driveFileId: 'photo-test-ID_1',
          size,
          sha256,
        },
      ]);
      const manager = { query } as unknown as EntityManager;

      await expect(
        taskHistoryPhoto(manager, scope, task, update),
      ).rejects.toThrow('Photo not found.');
    },
  );
});
