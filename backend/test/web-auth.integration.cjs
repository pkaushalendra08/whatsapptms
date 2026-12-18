'use strict';

// node -r ts-node/register/transpile-only test/web-auth.integration.cjs --disposable
// Always creates a fresh cluster. The application's configured database is never loaded.
const assert = require('node:assert/strict');
const { randomBytes, randomInt } = require('node:crypto');
const { mkdtemp, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { DataSource } = require('typeorm');
const { databaseOptions } = require('../src/database/connection-options.ts');
const { AddTaskShop1795055400037 } = require('../src/database/migration/1795055400037-AddTaskShop.ts');

async function assertPublicRlsCleared(source) {
  const [state] = await source.query(`SELECT
    (SELECT count(*)::int FROM pg_catalog.pg_policies WHERE schemaname = 'public') AS policies,
    (SELECT count(*)::int FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND (c.relrowsecurity OR c.relforcerowsecurity)) AS flagged`);
  assert.deepEqual(state, { policies: 0, flagged: 0 });
}

async function run() {
  assert.ok(
    process.argv.includes('--disposable'),
    'Explicitly approve use of a disposable cluster.',
  );
  const migrationRoot = path.resolve(__dirname, '../archive/migrations');
  const migrations = (await readdir(migrationRoot))
    .filter(
      (name) =>
        /^\d{13}-.+\.ts$/.test(name) && !name.startsWith('1795055400034-'),
    )
    .sort()
    .map((name) => path.join(migrationRoot, name));
  const priorityIndex = migrations.findIndex((file) =>
    file.endsWith('1795055400029-AddTaskPriority.ts'),
  );
  const referenceIndex = migrations.findIndex((file) =>
    file.endsWith('1795055400030-AddTaskReferenceId.ts'),
  );
  const subcategoryIndex = migrations.findIndex((file) =>
    file.includes('1795055400032-'),
  );
  assert.ok(priorityIndex > 23);
  assert.ok(referenceIndex > priorityIndex);
  assert.ok(subcategoryIndex > referenceIndex);
  for (const key of Object.keys(process.env)) {
    if (/^PG/i.test(key)) delete process.env[key];
  }
  delete process.env.DATABASE_URL;
  delete process.env.DATABASE_MIGRATION_URL;
  delete process.env.NEON_EXPECTED_HOST;
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const root = path.resolve(tmpdir());
  const directory = await mkdtemp(path.join(root, 'tms-web-auth-'));
  const port = randomInt(49152, 65536);
  const adminRole = 'tms_auth_admin';
  const password = randomBytes(24).toString('hex');
  const disposableOptions = (role, secret, database = 'postgres') =>
    databaseOptions({
      DATABASE_URL: `postgresql://${encodeURIComponent(role)}:${encodeURIComponent(secret)}@127.0.0.1:${port}/${database}`,
    });
  let postgresLog = '';
  const postgres = new EmbeddedPostgres({
    databaseDir: path.join(directory, 'cluster'),
    user: adminRole,
    password,
    port,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: [
      '-c',
      'listen_addresses=127.0.0.1',
      '-c',
      'unix_socket_directories=',
    ],
    onLog: (entry) => {
      postgresLog = (postgresLog + entry).slice(-4000);
    },
  });
  const options = disposableOptions(adminRole, password);
  const legacy = new DataSource({
    ...options,
    migrations: migrations.slice(0, 15),
  });
  const upgraded = new DataSource({
    ...options,
    migrations: [
      ...migrations.slice(0, priorityIndex),
      migrations[referenceIndex],
      migrations[subcategoryIndex],
      AddTaskShop1795055400037,
    ],
  });
  const preDynamic = new DataSource({
    ...options,
    migrations: migrations.slice(0, 23),
  });
  const runtimePassword = randomBytes(24).toString('hex');
  const runtime = new DataSource(
    disposableOptions('tms_auth_runtime', runtimePassword),
  );
  // Earlier schema compatibility checks need full visibility while their
  // historical policies are installed. Use the restricted role after 0035.
  let applicationDb = upgraded;
  let started = false;
  try {
    await postgres.initialise();
    try {
      await postgres.start();
      started = true;
    } catch {
      throw new Error(
        'Could not start the disposable PostgreSQL cluster.\n' + postgresLog,
      );
    }
    await legacy.initialize();
    await require('./staff-seed.integration.cjs')({
      admin: legacy,
      options: disposableOptions(adminRole, password, 'tms_staff_seed'),
    });
    assert.equal(
      (await legacy.runMigrations({ transaction: 'all' })).length,
      15,
    );
    const dataSourcePath = require.resolve('../src/database/data-source.ts');
    require.cache[dataSourcePath] = {
      id: dataSourcePath,
      filename: dataSourcePath,
      loaded: true,
      exports: { ensureDataSourceInitialized: async () => applicationDb },
    };
    const {
      hashPassword,
      issueSessionToken,
    } = require('../src/modules/auth/credentials.ts');
    const {
      AuthController,
    } = require('../src/modules/auth/auth.controller.ts');
    const { AuthService } = require('../src/modules/auth/auth.service.ts');
    const { CoreService } = require('../src/modules/core/core.service.ts');
    const {
      CompanyService,
    } = require('../src/modules/company/company.service.ts');
    const {
      OwnerController,
    } = require('../src/modules/company/company.controller.ts');
    const {
      DashboardService,
    } = require('../src/modules/dashboard/dashboard.service.ts');
    const {
      EmployeeService,
    } = require('../src/modules/employee/employee.service.ts');
    const {
      ReportService,
    } = require('../src/modules/report/report.service.ts');
    const {
      TaskController,
    } = require('../src/modules/task/task.controller.ts');
    const { TaskService } = require('../src/modules/task/task.service.ts');

    const loginPassword = 'fixture-password';
    const hash = await hashPassword(loginPassword);
    const [admin] = await legacy.query(
      "INSERT INTO public.users (email, display_name, password_hash, role) VALUES ('admin@tms.invalid', 'Admin', $1, 'ADMIN') RETURNING id",
      [hash],
    );
    const [company, otherCompany] = await legacy.query(
      "INSERT INTO public.companies (name, whatsapp_prefix, timezone) VALUES ('One', 'ONE', 'Asia/Kolkata'), ('Two', 'TWO', 'Asia/Kolkata') RETURNING id, name",
    );
    await legacy.query(
      "INSERT INTO public.company_memberships (company_id, user_id, role) VALUES ($1, $2, 'ADMIN')",
      [company.id, admin.id],
    );
    const [inside, outside] = await legacy.query(
      "INSERT INTO public.departments (company_id, name) VALUES ($1, 'Inside'), ($1, 'Outside') RETURNING id",
      [company.id],
    );
    const [existingEmployee] = await legacy.query(
      "INSERT INTO public.employees (company_id, department_id, name, whatsapp_number, whatsapp_verified_at) VALUES ($1, $2, 'Existing employee', '+919876540012', now()) RETURNING id",
      [company.id, inside.id],
    );
    const [existingUser] = await legacy.query(
      "INSERT INTO public.users (email, display_name, password_hash, role) VALUES ('employee@tms.invalid', 'Existing employee', $1, 'EMPLOYEE') RETURNING id",
      [hash],
    );
    await legacy.query(
      "INSERT INTO public.company_memberships (company_id, user_id, employee_id, role) VALUES ($1, $2, $3, 'EMPLOYEE')",
      [company.id, existingUser.id, existingEmployee.id],
    );
    const [legacyTask] = await legacy.query(
      `INSERT INTO public.tasks (company_id, created_by_user_id, origin, title, due_at)
       VALUES ($1, $2, 'WEB', 'Task saved before the organization migration', '2000-01-05') RETURNING id`,
      [company.id, admin.id],
    );
    const [legacyAssignment] = await legacy.query(
      `INSERT INTO public.task_assignments (company_id, task_id, employee_id, assigned_by_user_id)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [company.id, legacyTask.id, existingEmployee.id, admin.id],
    );
    await legacy.query(
      `UPDATE public.task_assignments a SET assigned_at = t.created_at FROM public.tasks t
       WHERE t.company_id = a.company_id AND t.id = a.task_id AND a.id = $1`,
      [legacyAssignment.id],
    );
    await legacy.query(
      `INSERT INTO public.task_progress_updates (company_id, assignment_id, kind, source, recorded_by_user_id, occurred_at, note)
       VALUES ($1, $2, 'PROGRESS', 'WEB', $3, now(), 'Legacy progress evidence')`,
      [company.id, legacyAssignment.id, existingUser.id],
    );
    await legacy.query(
      `INSERT INTO public.task_assignments (company_id, task_id, employee_id, assigned_by_user_id, assigned_at, unassigned_at)
       SELECT $1, $2, $3, $4, created_at + interval '1 second', created_at + interval '2 seconds'
       FROM public.tasks WHERE id = $2`,
      [company.id, legacyTask.id, existingEmployee.id, admin.id],
    );
    await legacy.destroy();
    await preDynamic.initialize();
    assert.equal(
      (await preDynamic.runMigrations({ transaction: 'all' })).length,
      8,
    );
    await preDynamic.query(
      "UPDATE public.companies SET business_type = 'GARMENT' WHERE id = $1",
      [company.id],
    );
    await preDynamic.query(
      "UPDATE public.companies SET business_type = 'REAL_ESTATE' WHERE id = $1",
      [otherCompany.id],
    );
    const [legacyDepartment] = await preDynamic.query(
      "INSERT INTO public.departments (company_id, name) VALUES ($1, 'Floor') RETURNING id",
      [company.id],
    );
    const {
      RemoveOrganizationLocations1795055400028,
    } = require('../archive/migrations/1795055400028-RemoveOrganizationLocations.ts');
    await assert.rejects(
      preDynamic.transaction(async (manager) => {
        await manager.query(
          "INSERT INTO public.organization_locations (company_id, business_type, name) VALUES ($1, 'GARMENT', 'Migration guard fixture')",
          [company.id],
        );
        await new RemoveOrganizationLocations1795055400028().up(
          manager.queryRunner,
        );
      }),
      /Move existing location data/,
    );
    await preDynamic.destroy();
    await upgraded.initialize();
    assert.equal(
      (await upgraded.runMigrations({ transaction: 'all' })).length,
      priorityIndex - 23 + 3,
    );
    assert.deepEqual(
      await upgraded.query(
        "SELECT to_regclass('public.organization_locations') IS NULL AS removed, to_regclass('public.employee_departments') IS NOT NULL AS assignments_preserved",
      ),
      [{ removed: true, assignments_preserved: true }],
    );
    await upgraded.query(
      `CREATE ROLE tms_auth_runtime LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${runtimePassword}'`,
    );
    await upgraded.query(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO tms_auth_runtime',
    );
    await upgraded.query(
      'GRANT EXECUTE ON FUNCTION public.provision_company(uuid, integer, text, text, text[], boolean, text) TO tms_auth_runtime',
    );
    await runtime.initialize();
    assert.deepEqual(
      await runtime.query('SELECT id FROM public.employees'),
      [],
    );
    const provisioningFunction = `SELECT p.proowner::regrole::text AS owner,
      p.proacl::text AS grants, p.prosecdef AS security_definer, p.proconfig AS config
      FROM pg_catalog.pg_proc p
      WHERE p.oid = 'public.provision_company(uuid,integer,text,text,text[],boolean,text)'::regprocedure`;
    const [previousFunction] = await upgraded.query(provisioningFunction);

    const core = new CoreService();
    const auth = new AuthController(new AuthService(core));
    const employees = new EmployeeService(core);
    const tasks = new TaskController(new TaskService(core));
    const dashboard = new DashboardService(core);
    const reports = new ReportService(core);
    const login = async (email) => {
      const { data } = await auth.login({ email, password: loginPassword });
      assert.ok(!('password_hash' in data) && !('auth_version' in data));
      return { bearer: 'Bearer ' + data.access_token, ...data };
    };
    const status = (code) => (error) => error.getStatus?.() === code;
    const upgradeSession = await login('employee@tms.invalid');
    const preserved = await tasks.get(
      upgradeSession.bearer,
      company.id,
      legacyTask.id,
    );
    assert.equal(
      preserved.title,
      'Task saved before the organization migration',
    );
    assert.equal(preserved.departmentId, null);
    assert.equal(preserved.isImportant, false);
    assert.match(preserved.referenceId, /^TSK-[A-Z0-9]{6}$/);
    await assert.rejects(
      upgraded.query(
        `INSERT INTO public.tasks
          (company_id, created_by_user_id, origin, title, due_at, reference_id)
         VALUES ($1, $2, 'WEB', 'Duplicate reference fixture', '2099-01-01', $3)`,
        [company.id, admin.id, preserved.referenceId],
      ),
      { code: '23505' },
    );
    const referenceSearch = await tasks.list(
      upgradeSession.bearer,
      company.id,
      { search: preserved.referenceId },
    );
    assert.ok(
      referenceSearch.some(
        ({ id, referenceId }) =>
          id === legacyTask.id && referenceId === preserved.referenceId,
      ),
    );
    assert.deepEqual(preserved.assignedEmployeeIds, [existingEmployee.id]);
    assert.equal(preserved.originalAssignerId, admin.id);
    assert.equal(preserved.currentAssignerId, null);
    const legacyHistory = (
      await tasks.assignmentHistory(
        upgradeSession.bearer,
        company.id,
        legacyTask.id,
        {},
      )
    ).items;
    assert.deepEqual(
      legacyHistory.map(({ action }) => action),
      ['LEGACY_ADDED', 'LEGACY_ADDED', 'LEGACY_REMOVED'],
    );
    assert.equal(legacyHistory[2].actorId, null);
    assert.equal(
      (
        await tasks.updates(
          upgradeSession.bearer,
          company.id,
          legacyTask.id,
          {},
        )
      ).items[0].note,
      'Legacy progress evidence',
    );
    await assert.rejects(
      auth.login({ email: 'admin@tms.invalid', password: 'wrong' }),
      status(401),
    );
    await assert.rejects(tasks.list(undefined, company.id, {}), status(401));
    await assert.rejects(
      tasks.list('Bearer invalid', company.id, {}),
      status(401),
    );
    const dateNow = Date.now;
    let expired;
    try {
      Date.now = () => dateNow() - 15 * 24 * 3600 * 1000;
      expired = 'Bearer ' + issueSessionToken(admin.id, 1);
    } finally {
      Date.now = dateNow;
    }
    await assert.rejects(auth.getSession(expired), status(401));
    const adminSession = await login('ADMIN@TMS.INVALID');
    const secondSession = await login('admin@tms.invalid');
    const employeeSession = await login('employee@tms.invalid');
    assert.deepEqual(adminSession.roles, ['ADMIN']);
    const companyDirectory = new CompanyService(core);
    const adminCompanies = await companyDirectory.list(
      await core.actor(adminSession.bearer),
    );
    assert.deepEqual(
      adminCompanies.map(({ id, departments }) => ({ id, departments })),
      [{ id: company.id, departments: ['Floor', 'Inside', 'Outside'] }],
    );
    assert.deepEqual(employeeSession.roles, ['EMPLOYEE']);
    assert.equal(employeeSession.id, existingEmployee.id);
    await auth.logout(secondSession.bearer);
    await auth.logout(secondSession.bearer);
    await assert.rejects(auth.getSession(secondSession.bearer), status(401));
    await assert.rejects(
      tasks.list(secondSession.bearer, company.id, {}),
      status(401),
    );
    assert.deepEqual((await auth.getSession(adminSession.bearer)).roles, [
      'ADMIN',
    ]);

    const save = (draft, id) =>
      employees.save(adminSession.bearer, company.id, draft, id);
    const supervisorDraft = {
      name: 'Supervisor',
      loginEnabled: true,
      loginEmail: 'supervisor@tms.invalid',
      password: loginPassword,
      roles: ['SUPERVISOR'],
      supervisorDepartments: ['Inside'],
    };
    await assert.rejects(
      save({ ...supervisorDraft, supervisorDepartments: ['Invalid'] }),
      status(400),
    );
    const supervisor = await save(supervisorDraft);
    const outsider = await save({
      name: 'Outsider',
      phone: '+919876540013',
      loginEnabled: false,
      department: 'Outside',
    });
    const unassigned = await save({
      name: 'No department',
      loginEnabled: false,
    });
    const supervisorSession = await login('supervisor@tms.invalid');
    assert.deepEqual(supervisorSession.roles, ['SUPERVISOR']);
    assert.deepEqual(supervisor.supervisorDepartments, ['Inside']);
    const employeeContact = await employees.list(
      adminSession.bearer,
      company.id,
      {},
      existingEmployee.id,
    );
    assert.equal(employeeContact.whatsappVerified, true);
    const outsiderContact = await employees.list(
      adminSession.bearer,
      company.id,
      {},
      outsider.id,
    );
    assert.equal(outsiderContact.whatsappVerified, false);
    const restrictedContact = await employees.list(
      supervisorSession.bearer,
      company.id,
      {},
      existingEmployee.id,
    );
    assert.equal(restrictedContact.phone, '');
    assert.equal(restrictedContact.whatsappVerified, null);
    assert.deepEqual(
      await runtime.query(
        'SELECT department_id FROM public.supervisor_departments',
      ),
      [],
    );
    assert.deepEqual(
      (await employees.list(supervisorSession.bearer, company.id, {})).map(
        ({ id }) => id,
      ),
      [existingEmployee.id],
    );
    await assert.rejects(
      employees.list(supervisorSession.bearer, company.id, {}, outsider.id),
      status(404),
    );
    await assert.rejects(
      employees.list(supervisorSession.bearer, otherCompany.id, {}),
      status(403),
    );
    await assert.rejects(
      employees.save(supervisorSession.bearer, company.id, supervisorDraft),
      status(403),
    );
    await assert.rejects(
      employees.list(employeeSession.bearer, company.id, {}),
      status(403),
    );
    await assert.rejects(
      dashboard.getDashboard(employeeSession.bearer, company.id),
      status(403),
    );
    await assert.rejects(
      reports.getNotificationLogs(supervisorSession.bearer, company.id, {}),
      status(403),
    );
    assert.deepEqual(
      (await dashboard.getDashboard(supervisorSession.bearer, company.id))
        .employee.roles,
      ['SUPERVISOR'],
    );

    const draft = (assignedEmployeeIds) => ({
      title: 'Check stock',
      dueDate: '2099-01-01',
      assignedEmployeeIds,
    });
    const create = (session, ids) =>
      tasks.create(session.bearer, company.id, draft(ids));
    const managed = await create(supervisorSession, [existingEmployee.id]);
    assert.match(managed.referenceId, /^TSK-[A-Z0-9]{6}$/);
    const managedReferenceId = managed.referenceId;
    const mixed = await create(adminSession, [
      existingEmployee.id,
      outsider.id,
    ]);
    const direct = await create(adminSession, [supervisor.id, outsider.id]);
    const normalDraft = {
      ...draft([existingEmployee.id]),
      isImportant: false,
    };
    assert.equal(managed.isImportant, false);
    const beforeImportancePage = await tasks.list(
      adminSession.bearer,
      company.id,
      { page: '1' },
    );
    assert.ok(
      beforeImportancePage.items.some(
        ({ id, isImportant }) => id === managed.id && isImportant === false,
      ),
    );
    await tasks.update(
      adminSession.bearer,
      company.id,
      managed.id,
      normalDraft,
    );
    assert.equal(
      (await tasks.get(adminSession.bearer, company.id, managed.id)).referenceId,
      managedReferenceId,
    );
    const reassigned = await tasks.update(
      adminSession.bearer,
      company.id,
      managed.id,
      { ...normalDraft, assignedEmployeeIds: [supervisor.id] },
    );
    assert.deepEqual(reassigned.assignedEmployeeIds, [supervisor.id]);
    assert.equal(reassigned.referenceId, managedReferenceId);
    await tasks.update(
      adminSession.bearer,
      company.id,
      managed.id,
      normalDraft,
    );
    assert.equal(
      (await tasks.get(adminSession.bearer, company.id, managed.id)).referenceId,
      managedReferenceId,
    );
    await assert.rejects(
      tasks.create(adminSession.bearer, company.id, {
        ...normalDraft,
        isImportant: true,
      }),
      status(503),
    );
    await assert.rejects(
      tasks.update(adminSession.bearer, company.id, managed.id, {
        ...normalDraft,
        isImportant: true,
      }),
      status(503),
    );
    const fullSchema = new DataSource({ ...options, migrations });
    await fullSchema.initialize();
    try {
      await require('./task-auto-start-migration.integration.cjs')({
        fullSchema,
        runtime,
        company,
        otherCompany,
        admin,
        legacyTask,
      });
      const applied = await fullSchema.runMigrations({ transaction: 'all' });
      assert.equal(applied.length, migrations.length - priorityIndex - 2);
      assert.ok(
        applied.some(
          ({ name }) => name === 'StartPendingTaskAssignments1795055400033',
        ),
      );
      assert.equal(applied.at(-1)?.name, 'RemoveRowLevelSecurity1795055400035');
      await assertPublicRlsCleared(fullSchema);
      assert.deepEqual(await fullSchema.query(provisioningFunction), [previousFunction]);
      assert.equal(previousFunction.security_definer, true);
      assert.deepEqual(previousFunction.config, ['search_path=pg_catalog']);
      await fullSchema.query(
        'GRANT SELECT, INSERT, UPDATE ON public.whatsapp_dashboard_sessions, public.whatsapp_dashboard_events TO tms_auth_runtime',
      );
      const [migrated] = await fullSchema.query(
        `SELECT a.status, a.started_at = a.assigned_at AS historically_started,
                t.status AS task_status, t.started_at = a.started_at AS task_started
         FROM public.task_assignments a
         JOIN public.tasks t ON t.company_id = a.company_id AND t.id = a.task_id
         WHERE a.id = $1`,
        [legacyAssignment.id],
      );
      assert.deepEqual(migrated, {
        status: 'IN_PROGRESS',
        historically_started: true,
        task_status: 'IN_PROGRESS',
        task_started: true,
      });
      await require('./baseline.integration.cjs')({
        populated: fullSchema,
        archivedMigrations: migrations,
        freshOptions: disposableOptions(
          adminRole,
          password,
          'tms_fresh_baseline',
        ),
        freshRuntimeOptions: disposableOptions(
          'tms_auth_runtime',
          runtimePassword,
          'tms_fresh_baseline',
        ),
        referenceOptions: disposableOptions(
          adminRole,
          password,
          'tms_schema_reference',
        ),
        testFreshApplication: async (fresh, freshRuntime) => {
          const {
            WhatsAppDashboardSessionStore,
          } = require('../src/modules/whatsapp/whatsapp-dashboard-session.store.ts');
          await assertPublicRlsCleared(fresh);
          await assert.rejects(
            freshRuntime.query(
              'UPDATE public.task_assignment_history SET actor_name = actor_name WHERE false',
            ),
            { code: '42501', message: 'Task assignment history is append-only.' },
          );
          const [freshOwner] = await fresh.query(
            "INSERT INTO public.users (email, display_name, password_hash, role) VALUES ('fresh-owner@tms.invalid', 'Fresh Owner', $1, 'ADMIN') RETURNING id",
            [hash],
          );
          const [otherUser] = await fresh.query(
            "INSERT INTO public.users (email, display_name, password_hash, role) VALUES ('other-owner@tms.invalid', 'Other Owner', $1, 'ADMIN') RETURNING id",
            [hash],
          );
          applicationDb = freshRuntime;
          try {
            const { OrganizationService } = require('../src/modules/company/organization.service.ts');
            const organization = new OrganizationService(core);
            const dev = await auth.login({ email: 'admin1@tms.com', password: 'seed-fixture-password' });
            const devBearer = 'Bearer ' + dev.data.access_token;
            const devActor = await core.actor(devBearer);
            const [an, saree] = await companyDirectory.list(devActor);
            assert.equal(an.whatsappPrefix, 'AN');
            assert.equal(saree.name, 'Paras Saree Art');
            const sareeOrg = await organization.read(devBearer, saree.id);
            const [pdc, psa] = sareeOrg.subcategories;
            assert.deepEqual([pdc.code, psa.code], ['PDC', 'PSA']);
            await assert.rejects(organization.saveSubcategory(devBearer, an.id, { name: 'Forbidden' }), status(403));
            const direct = await organization.saveDepartment(devBearer, an.id, { name: 'Legal' });
            const shared = await organization.saveDepartment(devBearer, saree.id, { name: 'Accounts' });
            const psaSales = await organization.saveDepartment(devBearer, saree.id, { name: 'Sales' }, undefined, psa.id);
            const pdcSales = await organization.saveDepartment(devBearer, saree.id, { name: 'Sales' }, undefined, pdc.id);
            const assigned = async (tenant, departmentId, shopId) => {
              const employee = await employees.save(devBearer, tenant.id, {
                name: 'Fixture staff', loginEnabled: false, roles: ['EMPLOYEE'], organizationDepartmentIds: [departmentId],
              });
              return tasks.create(devBearer, tenant.id, {
                title: 'Shop placement fixture', dueDate: '2099-01-01', departmentId, shopId,
                assignedEmployeeIds: [employee.id],
              });
            };
            const anTask = await assigned(an, direct.id);
            assert.equal(anTask.shopId, null);
            assert.equal((await assigned(saree, psaSales.id)).shopId, psa.id);
            assert.equal((await assigned(saree, pdcSales.id)).shopId, pdc.id);
            assert.equal((await assigned(saree, shared.id, psa.id)).shopId, psa.id);
            await assert.rejects(assigned(an, direct.id, pdc.id), status(400));
            await assert.rejects(assigned(saree, psaSales.id, pdc.id), status(400));
            await assert.rejects(fresh.query(
              'UPDATE public.tasks SET shop_id = $1 WHERE id = $2',
              [pdc.id, anTask.id],
            ), { code: '23503' });
            assert.equal((await tasks.list(devBearer, saree.id, { shopId: psa.id })).length, 2);
            const session = await login('fresh-owner@tms.invalid');
            const actor = await core.actor(session.bearer);
            const created = await companyDirectory.create(actor, {
              name: 'Fresh baseline',
              description: '',
              status: 'active',
              departments: ['Operations'],
            });
            assert.deepEqual(
              (await companyDirectory.get(actor, created.id)).departments,
              ['Operations'],
            );
            const otherSession = await login('other-owner@tms.invalid');
            const otherActor = await core.actor(otherSession.bearer);
            await assert.rejects(
              companyDirectory.get(otherActor, created.id),
              status(403),
            );

            const store = new WhatsAppDashboardSessionStore(core);
            assert.equal(await store.available(), true);
            const sender = {
              key: 'a'.repeat(64),
              userId: freshOwner.id,
              role: 'ADMIN',
              authVersion: 1,
            };
            const event = 'baseline-event';
            const claim = await store.claim(sender, event);
            assert.ok(claim);
            assert.equal(await store.claim(sender, event), undefined);
            const context = {
              level: 'COMPANIES',
              date: '2099-01-01',
              status: 'ALL',
              page: 1,
              choicePage: 1,
              trail: [],
            };
            assert.equal(
              await store.commit(sender, event, 0, context, [], true, claim),
              1,
            );
            assert.deepEqual((await store.load(sender)).context, context);
            assert.equal(
              await store.load({ ...sender, userId: otherUser.id }),
              undefined,
            );
          } finally {
            applicationDb = upgraded;
          }
        },
      });
    } finally {
      await fullSchema.destroy();
    }
    applicationDb = runtime;
    await assert.rejects(
      employees.list(supervisorSession.bearer, otherCompany.id, {}),
      status(403),
    );
    await assert.rejects(
      employees.list(supervisorSession.bearer, company.id, {}, outsider.id),
      status(404),
    );
    await assert.rejects(
      employees.list(employeeSession.bearer, company.id, {}),
      status(403),
    );
    const provision = `SELECT id FROM public.provision_company(
      $1, $2, 'Unauthorized fixture', NULL, ARRAY[]::text[], true, 'UNAUTHORIZED')`;
    await assert.rejects(runtime.query(provision, [admin.id, 1]), {
      code: '42501',
      message: 'Owner context is required',
    });
    await assert.rejects(
      runtime.transaction(async (manager) => {
        await manager.query("SELECT set_config('tms.user_id', $1, true)", [existingUser.id]);
        await manager.query(provision, [existingUser.id, 1]);
      }),
      { code: '42501', message: 'Active Owner is required' },
    );
    await assert.rejects(
      runtime.transaction(async (manager) => {
        await manager.query("SELECT set_config('tms.user_id', $1, true)", [admin.id]);
        await manager.query(provision, [admin.id, -1]);
      }),
      { code: '42501', message: 'Active Owner is required' },
    );
    const normalTask = await tasks.update(
      adminSession.bearer,
      company.id,
      managed.id,
      normalDraft,
    );
    assert.equal(normalTask.isImportant, false);
    await assert.rejects(create(supervisorSession, [outsider.id]), status(400));
    await assert.rejects(
      create(supervisorSession, [unassigned.id]),
      status(400),
    );
    await assert.rejects(
      create(supervisorSession, [supervisor.id]),
      status(400),
    );
    await assert.rejects(
      create(employeeSession, [existingEmployee.id]),
      status(403),
    );
    const visible = await tasks.list(supervisorSession.bearer, company.id, {});
    assert.deepEqual(
      visible.map(({ id }) => id).sort(),
      [managed.id, direct.id, legacyTask.id].sort(),
    );
    assert.deepEqual(
      (
        await tasks.list(supervisorSession.bearer, company.id, { work: 'mine' })
      ).map(({ id }) => id),
      [direct.id],
    );
    assert.deepEqual(
      (
        await tasks.list(supervisorSession.bearer, company.id, { work: 'team' })
      ).map(({ id }) => id),
      [managed.id, legacyTask.id],
    );
    const department = (
      await employees.list(
        adminSession.bearer,
        company.id,
        {},
        existingEmployee.id,
      )
    ).department;
    const filtered = await tasks.list(adminSession.bearer, company.id, {
      department,
      supervisor: supervisor.id,
      assignee: existingEmployee.id,
      datePeriod: '2099-01',
      page: '1',
      perPage: '1',
    });
    assert.equal(filtered.total, 2);
    assert.equal(filtered.items.length, 1);
    await assert.rejects(
      tasks.get(supervisorSession.bearer, company.id, mixed.id),
      status(404),
    );
    await assert.rejects(
      tasks.update(
        supervisorSession.bearer,
        company.id,
        mixed.id,
        draft([existingEmployee.id]),
      ),
      status(404),
    );
    await assert.rejects(
      tasks.update(
        supervisorSession.bearer,
        company.id,
        direct.id,
        draft([existingEmployee.id]),
      ),
      status(404),
    );
    await assert.rejects(
      tasks.update(
        supervisorSession.bearer,
        company.id,
        managed.id,
        draft([outsider.id]),
      ),
      status(400),
    );
    assert.equal(
      (
        await tasks.update(
          supervisorSession.bearer,
          company.id,
          managed.id,
          draft([existingEmployee.id]),
        )
      ).canManage,
      true,
    );
    const directVisible = await tasks.get(
      supervisorSession.bearer,
      company.id,
      direct.id,
    );
    assert.deepEqual(directVisible.assignedEmployeeIds, [supervisor.id]);
    assert.deepEqual(
      (await tasks.get(employeeSession.bearer, company.id, mixed.id))
        .assignedEmployeeIds,
      [existingEmployee.id],
    );
    await assert.rejects(
      tasks.get(employeeSession.bearer, company.id, direct.id),
      status(404),
    );
    await assert.rejects(
      tasks.progress(supervisorSession.bearer, company.id, managed.id, {
        action: 'PROGRESS', note: 'Verified active assignment access.',
      }),
      status(404),
    );
    assert.equal(
      (
        await tasks.progress(supervisorSession.bearer, company.id, direct.id, {
          action: 'PROGRESS', note: 'Verified active assignment access.',
        })
      ).status,
      'IN_PROGRESS',
    );
    assert.equal(
      (
        await tasks.progress(employeeSession.bearer, company.id, managed.id, {
          action: 'PROGRESS', note: 'Verified active assignment access.',
        })
      ).status,
      'IN_PROGRESS',
    );
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7ZcAAAAASUVORK5CYII=',
      'base64',
    );
    await assert.rejects(
      tasks.progress(
        employeeSession.bearer,
        company.id,
        managed.id,
        {
          action: 'COMPLETED',
        },
        { buffer: Buffer.from('<svg/>'), mimetype: 'image/jpeg' },
      ),
      status(400),
    );
    const { Test } = require('@nestjs/testing');
    const http = require('supertest');
    const module = await Test.createTestingModule({
      controllers: [TaskController],
      providers: [{ provide: TaskService, useValue: new TaskService(core) }],
    }).compile();
    const app = module.createNestApplication();
    await app.init();
    try {
      const upload = await http(app.getHttpServer())
        .post('/tasks/' + managed.id + '/progress')
        .set('Authorization', employeeSession.bearer)
        .set('X-Company-Id', company.id)
        .field('action', 'COMPLETED')
        .field('note', 'Stock checked.')
        .attach('photo', png, {
          filename: 'stock.png',
          contentType: 'image/png',
        })
        .expect(201);
      assert.equal(upload.body.status, 'COMPLETED');
    } finally {
      await app.close();
    }
    const [completed] = (
      await tasks.updates(supervisorSession.bearer, company.id, managed.id, {})
    ).items.filter(({ action }) => action === 'COMPLETED');
    assert.equal(completed.note, 'Stock checked.');
    assert.equal(completed.hasPhoto, true);
    const file = await tasks.photo(
      adminSession.bearer,
      company.id,
      managed.id,
      completed.id,
    );
    const chunks = [];
    for await (const chunk of file.getStream()) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), png);
    await assert.rejects(
      tasks.photo(
        supervisorSession.bearer,
        company.id,
        direct.id,
        completed.id,
      ),
      status(404),
    );
    await assert.rejects(
      tasks.photo(employeeSession.bearer, company.id, direct.id, completed.id),
      status(404),
    );

    const assistanceTask = await tasks.create(supervisorSession.bearer, company.id, {
      ...draft([existingEmployee.id]),
      title: 'Check stock with assistance',
    });
    await require('./assistance.integration.cjs')({
      core,
      upgraded,
      company,
      otherCompany,
      managed: assistanceTask,
      mixed,
      direct,
      adminSession,
      supervisorSession,
      employeeSession,
      login,
      addSupervisor: () =>
        save({
          ...supervisorDraft,
          name: 'Assistance Supervisor',
          loginEmail: 'assistance-supervisor@tms.invalid',
        }),
    });

    await save(
      {
        ...supervisorDraft,
        password: undefined,
        supervisorDepartments: ['Outside'],
      },
      supervisor.id,
    );
    await assert.rejects(
      auth.getSession(supervisorSession.bearer),
      status(401),
    );
    const changedScope = await login('supervisor@tms.invalid');
    assert.deepEqual(
      (await employees.list(changedScope.bearer, undefined, {})).map(
        ({ id }) => id,
      ),
      [outsider.id],
    );
    await save(
      {
        ...supervisorDraft,
        password: undefined,
        roles: ['EMPLOYEE'],
        supervisorDepartments: undefined,
      },
      supervisor.id,
    );
    await assert.rejects(auth.getSession(changedScope.bearer), status(401));
    assert.deepEqual((await login('supervisor@tms.invalid')).roles, [
      'EMPLOYEE',
    ]);
    await auth.changePassword(employeeSession.bearer, {
      currentPassword: loginPassword,
      newPassword: 'updated-fixture-password',
    });
    await assert.rejects(auth.getSession(employeeSession.bearer), status(401));

    const owners = new OwnerController(core, new CompanyService(core));
    const peerDraft = {
      name: 'Peer Admin',
      email: 'peer@tms.invalid',
      whatsappNumber: '+919876540001',
      companyIds: [company.id],
    };
    const peer = await owners.create(adminSession.bearer, {
      ...peerDraft,
      password: loginPassword,
    });
    const peerSession = await login(peer.email);
    assert.equal(
      (await owners.get(adminSession.bearer, peer.id)).whatsappVerified,
      true,
    );
    assert.equal(
      (await owners.get(adminSession.bearer, peer.id)).canEdit,
      true,
    );
    await assert.rejects(owners.get(changedScope.bearer, peer.id), status(401));
    const currentEmployeeSession = await login('supervisor@tms.invalid');
    await assert.rejects(
      owners.get(currentEmployeeSession.bearer, peer.id),
      status(403),
    );
    await assert.rejects(
      owners.update(currentEmployeeSession.bearer, peer.id, peerDraft),
      status(403),
    );
    await assert.rejects(
      owners.update(adminSession.bearer, peer.id, {
        ...peerDraft,
        companyIds: [otherCompany.id],
      }),
      status(403),
    );
    await upgraded.query(
      "INSERT INTO public.company_memberships (company_id, user_id, role) VALUES ($1, $2, 'ADMIN')",
      [otherCompany.id, peer.id],
    );
    const sharedPeer = await owners.get(adminSession.bearer, peer.id);
    assert.deepEqual(
      sharedPeer.companies.map(({ id }) => id),
      [company.id],
    );
    assert.equal(sharedPeer.canEdit, false);
    await assert.rejects(
      owners.update(adminSession.bearer, peer.id, peerDraft),
      status(403),
    );
    await upgraded.query(
      "INSERT INTO public.company_memberships (company_id, user_id, role) VALUES ($1, $2, 'ADMIN')",
      [otherCompany.id, admin.id],
    );
    await assert.rejects(
      owners.update(adminSession.bearer, admin.id, {
        ...peerDraft,
        email: 'admin@tms.invalid',
      }),
      status(403),
    );
    const updatedPeer = {
      ...peerDraft,
      name: 'Updated Admin',
      email: 'updated-admin@tms.invalid',
      whatsappNumber: '+919876540002',
    };
    assert.deepEqual(
      await owners.update(adminSession.bearer, peer.id, updatedPeer),
      { reauthenticate: false },
    );
    await assert.rejects(auth.getSession(peerSession.bearer), status(401));
    const [updatedAccount] = await upgraded.query(
      'SELECT whatsapp_verified_at FROM public.users WHERE id = $1',
      [peer.id],
    );
    assert.equal(updatedAccount.whatsapp_verified_at, null);
    assert.equal(
      (await owners.get(adminSession.bearer, peer.id)).name,
      updatedPeer.name,
    );
    assert.deepEqual(
      (await owners.get(adminSession.bearer, peer.id)).companies.map(
        ({ id }) => id,
      ),
      [company.id],
    );
    await owners.update(adminSession.bearer, peer.id, {
      ...updatedPeer,
      companyIds: [company.id, otherCompany.id],
    });
    assert.equal(
      (await owners.get(adminSession.bearer, peer.id)).companies.length,
      2,
    );
    const { activeMigrations } = require('../src/database/neon-cli.ts');
    const workflowSchema = new DataSource({
      ...options,
      migrations: activeMigrations.slice(2),
    });
    await workflowSchema.initialize();
    try {
      await workflowSchema.runMigrations({ transaction: 'all' });
      await workflowSchema.query(
        'GRANT SELECT, INSERT ON public.task_comments TO tms_auth_runtime',
      );
    } finally {
      await workflowSchema.destroy();
    }
    await require('./organization.integration.cjs')({
      core,
      runtime,
      upgraded,
      adminSession,
      company,
      otherCompany,
      existingEmployee,
      legacyDepartment,
      login,
      loginPassword,
    });
    console.log(
      'PASS: baseline parity, populated ledger reconciliation, restricted-role login, company boundaries, and Admin account changes.',
    );
  } finally {
    for (const source of [runtime, upgraded, preDynamic, legacy])
      if (source.isInitialized) await source.destroy();
    if (started) await postgres.stop();
    const target = path.resolve(directory);
    if (
      path.dirname(target) === root &&
      path.basename(target).startsWith('tms-web-auth-')
    ) {
      await rm(target, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  }
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
