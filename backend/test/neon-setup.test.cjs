const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const { DataSource, MigrationExecutor } = require('typeorm');
const {
  databaseOptions,
  neonConnectionUrl,
} = require('../src/database/connection-options.ts');
const { configuredApiUpstream } = require('../../frontend/api-upstream.ts');
const { MetaWhatsappClient } = require('../src/modules/whatsapp/meta-whatsapp.client.ts');
const {
  retryDnsInitialization,
  isDnsLookupFailure,
  connectionErrorMessage,
} = require('../src/database/connection-errors.ts');
const {
  verifyNeonRunner,
} = require('../src/database/connection-verification.ts');
const {
  main: runDatabaseCommand,
  runCli,
} = require('../src/database/neon-cli.ts');
const {
  CreateEmployeeDailyTaskSubmissions1795055400045,
} = require('../src/database/migration/1795055400045-CreateEmployeeDailyTaskSubmissions.ts');
const {
  AllowRepeatedTaskCompletions1795055400046,
} = require('../src/database/migration/1795055400046-AllowRepeatedTaskCompletions.ts');
const {
  CreateTaskHierarchyReview1795055400047,
} = require('../src/database/migration/1795055400047-CreateTaskHierarchyReview.ts');
const {
  EnableDirectTaskHierarchyReview1795055400048,
} = require('../src/database/migration/1795055400048-EnableDirectTaskHierarchyReview.ts');
const {
  CreateTemporaryEmployees1795055400049,
} = require('../src/database/migration/1795055400049-CreateTemporaryEmployees.ts');
const {
  CreateTaskRecurrences1795055400052,
} = require('../src/database/migration/1795055400052-CreateTaskRecurrences.ts');
const {
  ExpandTaskRecurrenceMonthDays1795055400053,
} = require('../src/database/migration/1795055400053-ExpandTaskRecurrenceMonthDays.ts');
const { assertDatabaseDestination } = require('../src/testing/isolation.ts');

const url =
  'postgresql://synthetic:synthetic@ep-synthetic.us-east-2.aws.neon.tech/synthetic?sslmode=require&channel_binding=require';
const loopbackUrl =
  'postgresql://tms_harness:unit-test-only@127.0.0.1:55432/tms_baseline';
const runtimeEnv = { DATABASE_URL: url };

test('Neon driver settings enforce verified TLS, retain channel binding and use the URL identity over defaults', () => {
  const options = databaseOptions({ ...runtimeEnv, DATABASE_SSL: 'true' });
  assert.deepEqual(options.migrations, []);
  for (const flag of [
    'synchronize',
    'migrationsRun',
    'dropSchema',
    'installExtensions',
  ]) {
    assert.equal(options[flag], false);
  }
  assert.equal(neonConnectionUrl(url).searchParams.get('sslmode'), 'verify-full');
  assert.equal(
    new URL(options.url).searchParams.get('channel_binding'),
    'require',
  );
  assert.equal(options.ssl.rejectUnauthorized, true);
  assert.equal(options.extra.enableChannelBinding, true);
  assert.equal(options.extra.max, 5);
  assert.equal(options.connectTimeoutMS, 60000);
  const client = new Client({
    connectionString: options.url,
    host: options.host,
    user: options.username,
    password: options.password,
    database: options.database,
    ssl: options.ssl,
  });
  assert.equal(
    client.connectionParameters.host,
    'ep-synthetic.us-east-2.aws.neon.tech',
  );
  assert.equal(client.connectionParameters.user, 'synthetic');
  assert.equal(client.connectionParameters.database, 'synthetic');
  assert.equal(client.connectionParameters.ssl.rejectUnauthorized, true);
});

test('setup rejects missing, placeholder and non-Neon URLs without revealing credentials', () => {
  for (const value of [
    '',
    'postgresql://YOUR_ROLE:YOUR_PASSWORD@YOUR_HOST/db',
    'not-a-url',
    'postgresql://synthetic:private-secret@example.invalid/db',
  ]) {
    assert.throws(
      () => neonConnectionUrl(value),
      (error) => !error.message.includes('private-secret'),
    );
  }
  for (const parameter of [
    'ssl=false',
    'sslrootcert=private-path',
    'host=other.invalid',
  ]) {
    assert.throws(
      () => neonConnectionUrl(`${url}&${parameter}`),
      /Conflicting/,
    );
  }
});

test('runtime requires DATABASE_URL and supports an explicit loopback URL for local tooling', () => {
  const options = databaseOptions({ DATABASE_URL: loopbackUrl });
  assert.equal(options.host, '127.0.0.1');
  assert.equal(options.port, 55432);
  assert.equal(options.ssl, false);
  assert.equal(options.synchronize, false);
  assert.deepEqual(options.extra, { max: 3 });
  assert.throws(() => databaseOptions({}), /Set DATABASE_URL/);
  assert.throws(
    () =>
      databaseOptions({
        DATABASE_URL: 'postgresql://YOUR_ROLE:password@YOUR_HOST/db',
      }),
    /complete Neon/,
  );
});

test('isolated database checks pin the loopback destination from DATABASE_URL', (t) => {
  const original = process.env;
  const { Socket } = require('node:net');
  t.mock.method(Socket.prototype, 'connect', () => {
    throw new Error('Network access is disabled in the fixture.');
  });
  Socket.prototype.connect[Symbol.for('tms.networkGuard')] = true;

  try {
    process.env = {
      TMS_ISOLATED_TEST: '1',
      JWT_SECRET: 'fixture'.repeat(5),
      DATABASE_URL: loopbackUrl,
    };
    const options = databaseOptions(process.env);
    assert.doesNotThrow(() => assertDatabaseDestination(options));
    assert.throws(
      () => assertDatabaseDestination({ ...options, password: 'different' }),
      /Effective DataSource options differ/,
    );

    process.env.DATABASE_URL = url;
    assert.throws(
      () => assertDatabaseDestination(databaseOptions(process.env)),
      /outside the disposable harness contract/,
    );
  } finally {
    process.env = original;
  }
});

test('runtime verifies identity and TLS and rejects superuser logins', async (t) => {
  const original = process.env;
  const modulePath = require.resolve('../src/database/data-source.ts');
  const connect = t.mock.method(
    DataSource.prototype,
    'initialize',
    async function () {
      return this;
    },
  );
  const destroy = t.mock.method(DataSource.prototype, 'destroy', async () => {});
  const queries = [];
  t.mock.method(DataSource.prototype, 'createQueryRunner', function () {
    const role = new URL(this.options.url).username;
    return {
      connect: async () => ({
        connection: { stream: { encrypted: true, authorized: true } },
      }),
      query: async (sql) => {
        queries.push(sql);
        if (sql.includes('current_database()'))
          return [{ database: 'synthetic', role }];
        return [{ safe: role !== 'superuser_role' }];
      },
      release: async () => {},
    };
  });
  try {
    process.env = {
      ...runtimeEnv,
      DOTENV_CONFIG_PATH: 'nonexistent-offline-test.env',
      NEON_EXPECTED_HOST: 'ep-other.us-east-2.aws.neon.tech',
    };
    assert.throws(() => require(modulePath), /does not match the selected branch/);
    assert.equal(connect.mock.callCount(), 0);
    for (const role of ['ordinary_role', 'superuser_role']) {
      process.env = {
        ...original,
        DATABASE_URL: url.replace('synthetic:', `${role}:`),
        DOTENV_CONFIG_PATH: 'nonexistent-offline-test.env',
        NODE_ENV: 'development',
        NEON_EXPECTED_HOST: new URL(url).hostname,
      };
      delete process.env.TMS_ISOLATED_TEST;
      delete process.env.JEST_WORKER_ID;
      const { AppDataSource, ensureDataSourceInitialized } = require(
        modulePath,
      );
      if (role === 'ordinary_role') {
        assert.equal(await ensureDataSourceInitialized(), AppDataSource);
      } else {
        await assert.rejects(ensureDataSourceInitialized(), /non-superuser/);
      }
      delete require.cache[modulePath];
    }
    assert.equal(connect.mock.callCount(), 2);
    assert.equal(destroy.mock.callCount(), 1);
    assert.match(queries[0], /current_database\(\)/);
    assert.match(queries[1], /rolsuper/);
    assert.doesNotMatch(queries[1], /rolbypassrls/);
    assert.deepEqual(queries.slice(2), queries.slice(0, 2));
  } finally {
    delete require.cache[modulePath];
    process.env = original;
  }
});

test('failed startup metadata query drains its pool before another initialization', async (t) => {
  const original = process.env;
  const modulePath = require.resolve('../src/database/data-source.ts');
  const failure = Object.assign(new Error('Synthetic metadata failure'), { code: '57014' });
  let source;
  let failedPool;
  const connect = t.mock.method(Client.prototype, 'connect', (callback) => process.nextTick(callback));
  t.mock.method(Client.prototype, 'end', (callback) => process.nextTick(callback));
  t.mock.method(Client.prototype, 'query', async (sql) => {
    if (sql === 'SELECT version()') {
      if (!failedPool) {
        failedPool = source.driver.master;
        throw failure;
      }
      return { rows: [{ version: 'PostgreSQL 17.0' }] };
    }
    assert.equal(sql, 'SELECT * FROM current_schema()');
    return { rows: [{ current_schema: 'public' }] };
  });
  try {
    process.env = { DATABASE_URL: loopbackUrl, DOTENV_CONFIG_PATH: 'nonexistent-offline-test.env' };
    source = require(modulePath).AppDataSource;
    const first = source.initialize();
    assert.equal(source.initialize(), first);
    await assert.rejects(first, (error) => error.driverError === failure);
    assert.equal(source.isInitialized, false);
    assert.deepEqual(
      [failedPool.totalCount, failedPool.idleCount, source.driver.connectedQueryRunners.length],
      [0, 0, 0],
    );
    assert.equal(source.driver.master, undefined);
    assert.equal(connect.mock.callCount(), 1);
    await source.initialize();
    assert.equal(source.isInitialized, true);
    assert.equal(connect.mock.callCount(), 2);
  } finally {
    try {
      if (source?.isInitialized) await source.destroy();
      else if (source?.driver.master) await source.driver.disconnect();
    } finally {
      delete require.cache[modulePath];
      process.env = original;
    }
  }
});

test('employee daily task submission migration scopes receipts and preserves saved receipts on rollback', async () => {
  const migration = new CreateEmployeeDailyTaskSubmissions1795055400045();
  const statements = [];
  let hasReceipts = true;
  const runner = {
    isTransactionActive: false,
    query: async (sql) => {
      statements.push(sql);
      if (sql.startsWith('SELECT EXISTS')) return [{ has_receipts: hasReceipts }];
    },
  };

  await migration.up(runner);
  assert.equal(statements.length, 1);
  const [sql] = statements.splice(0);
  assert.match(sql, /CREATE TABLE public\.employee_daily_task_submissions/);
  assert.match(sql, /PRIMARY KEY \(company_id, employee_id, local_date\)/);
  assert.match(sql, /FOREIGN KEY \(company_id, employee_id\)\s+REFERENCES public\.employees \(company_id, id\)/);
  assert.match(sql, /eligible_task_count > 0\s+AND updated_task_count = eligible_task_count\s+AND cardinality\(eligible_task_ids\) = eligible_task_count/);

  await assert.rejects(migration.down(runner), /in a transaction/);
  assert.deepEqual(statements, []);
  runner.isTransactionActive = true;
  const preDrop = [
    'LOCK TABLE public.employee_daily_task_submissions IN ACCESS EXCLUSIVE MODE',
    'SELECT EXISTS (SELECT 1 FROM public.employee_daily_task_submissions) AS has_receipts',
  ];
  await assert.rejects(migration.down(runner), /preserves saved receipts/);
  assert.deepEqual(statements.splice(0), preDrop);
  hasReceipts = false;
  await migration.down(runner);
  assert.deepEqual(statements, [...preDrop, 'DROP TABLE public.employee_daily_task_submissions']);
});

test('repeated task completions migration only changes the completion uniqueness index', async () => {
  const migration = new AllowRepeatedTaskCompletions1795055400046();
  const statements = [];
  const runner = { query: async (sql) => statements.push(sql.replace(/\s+/g, ' ').trim()) };

  await migration.up(runner);
  await migration.down(runner);
  assert.deepEqual(statements, [
    'DROP INDEX public.uq_progress_completed',
    "CREATE UNIQUE INDEX uq_progress_completed ON public.task_progress_updates (company_id, assignment_id) WHERE kind = 'COMPLETED'::public.progress_kind",
  ]);
});

test('hierarchy review migration is additive and protects recorded history on rollback', async () => {
  const migration = new CreateTaskHierarchyReview1795055400047();
  const statements = [];
  let hasHistory = true;
  const runner = {
    isTransactionActive: false,
    query: async (sql) => {
      statements.push(sql.replace(/\s+/g, ' ').trim());
      return [{ has_history: hasHistory }];
    },
  };
  await assert.rejects(migration.up(runner), /in a transaction/);
  await assert.rejects(migration.down(runner), /in a transaction/);
  assert.deepEqual(statements, []);

  runner.isTransactionActive = true;
  await migration.up(runner);
  const [schema] = statements.splice(0);
  for (const table of [
    'supervisor_task_reports', 'task_hierarchy_items', 'task_hierarchy_events', 'task_hierarchy_requests',
  ]) {
    assert.ok(schema.includes(`CREATE TABLE public.${table}`));
  }
  assert.doesNotMatch(schema, /\b(?:CREATE|ALTER|DROP) POLICY\b|ROW LEVEL SECURITY/i);
  assert.doesNotMatch(schema, /\b(?:UPDATE|DELETE FROM|TRUNCATE) public\.employee_daily_task_submissions\b/i);
  assert.match(schema, /REFERENCES public\.task_progress_updates \(company_id, assignment_id, id\)/);
  assert.match(schema, /BEFORE UPDATE OR DELETE OR TRUNCATE ON public\.task_hierarchy_events/);
  assert.match(schema, /BEFORE UPDATE OR DELETE OR TRUNCATE ON public\.supervisor_task_reports/);

  await assert.rejects(migration.down(runner), /preserves saved history/);
  assert.equal(statements.length, 2);
  assert.match(statements[0], /IN ACCESS EXCLUSIVE MODE$/);
  assert.match(statements[1], /AS has_history$/);
  statements.length = 0;
  hasHistory = false;
  await migration.down(runner);
  assert.equal(statements.length, 3);
  assert.match(statements[2], /^DROP TABLE public\.task_hierarchy_events/);
});

test('direct hierarchy review upgrades only verifiable open items and preserves existing history', async () => {
  const migration = new EnableDirectTaskHierarchyReview1795055400048();
  const statements = [];
  const runner = {
    isTransactionActive: false,
    query: async (sql) => statements.push(sql.replace(/\s+/g, ' ').trim()),
  };
  await assert.rejects(migration.up(runner), /in a transaction/);
  assert.deepEqual(statements, []);
  runner.isTransactionActive = true;
  await migration.up(runner);
  assert.equal(statements.length, 1);
  const [sql] = statements;
  assert.match(sql, /stage = 'ADMIN_REVIEW' AND admin_user_id IS NOT NULL AND supervisor_report_id IS NULL AND supervisor_user_id IS NULL/);
  assert.match(sql, /i\.supervisor_report_id IS NULL/);
  assert.match(sql, /i\.admin_user_id = assigner\.user_id/);
  assert.match(sql, /p\.recorded_at <= r\.submitted_at/);
  assert.match(sql, /i\.previous_stage = 'WAITING' AND NOT EXISTS/);
  assert.doesNotMatch(sql, /\bCREATE TABLE\b|\b(?:CREATE|ALTER|DROP) POLICY\b|ROW LEVEL SECURITY/i);
  assert.doesNotMatch(sql, /\b(?:UPDATE|DELETE FROM|TRUNCATE) public\.(?:employee_daily_task_submissions|task_progress_updates|task_hierarchy_events|task_hierarchy_requests|supervisor_task_reports)\b/i);
  await assert.rejects(migration.down(), /preserves published review history/);
});

test('temporary employees use scoped foreign keys and preserve existing assignments and history', async () => {
  const migration = new CreateTemporaryEmployees1795055400049();
  const statements = [];
  let hasData = true;
  const runner = {
    isTransactionActive: false,
    query: async (sql) => {
      statements.push(sql.replace(/\s+/g, ' ').trim());
      return [{ has_temporary_data: hasData }];
    },
  };
  await assert.rejects(migration.up(runner), /in a transaction/);
  await assert.rejects(migration.down(runner), /in a transaction/);
  assert.deepEqual(statements, []);

  runner.isTransactionActive = true;
  await migration.up(runner);
  const [sql] = statements.splice(0);
  assert.match(sql, /CREATE TABLE public\.temporary_employees/);
  assert.match(sql, /name varchar\(120\) NOT NULL/);
  assert.match(sql, /FOREIGN KEY \(company_id, department_id\) REFERENCES public\.departments \(company_id, id\)/);
  for (const actor of ['created_by_user_id', 'archived_by_user_id']) {
    assert.ok(sql.includes(`FOREIGN KEY (company_id, ${actor}) REFERENCES public.company_memberships (company_id, user_id)`));
  }
  assert.match(sql, /ALTER COLUMN employee_id DROP NOT NULL, ADD COLUMN assignment_type text NOT NULL DEFAULT 'INTERNAL'/);
  assert.match(sql, /assignment_type = 'INTERNAL' AND employee_id IS NOT NULL AND temporary_employee_id IS NULL/);
  assert.match(sql, /assignment_type = 'TEMPORARY' AND employee_id IS NULL AND temporary_employee_id IS NOT NULL/);
  assert.match(sql, /FOREIGN KEY \(company_id, temporary_employee_id\) REFERENCES public\.temporary_employees \(company_id, id\)/);
  assert.match(sql, /CREATE UNIQUE INDEX uq_assignments_current_temporary_employee ON public\.task_assignments \(company_id, task_id, temporary_employee_id\) WHERE temporary_employee_id IS NOT NULL AND unassigned_at IS NULL/);
  assert.doesNotMatch(sql, /\b(?:INSERT INTO|UPDATE|DELETE FROM|TRUNCATE|DROP TABLE) public\./i);
  assert.doesNotMatch(sql, /task_assignment_history|ROW LEVEL SECURITY|\b(?:CREATE|ALTER|DROP) POLICY\b/i);

  await assert.rejects(migration.down(runner), /preserves saved employees and assignments/);
  assert.equal(statements.length, 2);
  assert.match(statements[0], /LOCK TABLE public\.temporary_employees, public\.task_assignments IN ACCESS EXCLUSIVE MODE/);
  assert.match(statements[1], /EXISTS \(SELECT 1 FROM public\.temporary_employees\) OR EXISTS \(SELECT 1 FROM public\.task_assignments WHERE temporary_employee_id IS NOT NULL\)/);
  statements.length = 0;
  hasData = false;
  await migration.down(runner);
  assert.match(statements[2], /ALTER COLUMN employee_id SET NOT NULL; DROP TABLE public\.temporary_employees;$/);
});

test('repeat task storage deduplicates occurrences and preserves saved schedules on revert', async () => {
  const migration = new CreateTaskRecurrences1795055400052();
  const statements = [];
  let hasRecurrences = true;
  const runner = {
    isTransactionActive: false,
    query: async (sql) => {
      statements.push(sql.replace(/\s+/g, ' ').trim());
      return [{ has_recurrences: hasRecurrences }];
    },
  };
  await assert.rejects(migration.up(runner), /in a transaction/);
  await assert.rejects(migration.down(runner), /in a transaction/);
  assert.deepEqual(statements, []);

  runner.isTransactionActive = true;
  await migration.up(runner);
  const [sql] = statements.splice(0);
  assert.match(sql, /CREATE TABLE public\.task_recurrences/);
  assert.match(sql, /CREATE TABLE public\.task_recurrence_executions/);
  assert.match(sql, /ON public\.task_recurrences \(company_id, created_by_user_id, request_id\) WHERE request_id IS NOT NULL/);
  assert.match(sql, /PRIMARY KEY \(company_id, recurrence_id, scheduled_date\)/);
  assert.match(sql, /FOREIGN KEY \(company_id, recurrence_id\) REFERENCES public\.task_recurrences \(company_id, id\)/);
  assert.match(sql, /FOREIGN KEY \(company_id, task_id\) REFERENCES public\.tasks \(company_id, id\)/);
  assert.match(sql, /ON public\.task_recurrences \(next_execution_date, id\) WHERE is_active AND next_execution_date IS NOT NULL/);
  assert.doesNotMatch(sql, /ROW LEVEL SECURITY|\b(?:CREATE|ALTER|DROP) POLICY\b/i);

  await assert.rejects(migration.down(runner), /Preserve repeat tasks and execution history/);
  assert.equal(statements.length, 2);
  assert.match(statements[0], /LOCK TABLE public\.task_recurrences, public\.task_recurrence_executions IN ACCESS EXCLUSIVE MODE/);
  statements.length = 0;
  hasRecurrences = false;
  await migration.down(runner);
  assert.match(statements[2], /DROP TABLE public\.task_recurrence_executions; DROP TABLE public\.task_recurrences;$/);
});

test('monthly repeat storage keeps existing dates and refuses a lossy rollback', async () => {
  const migration = new ExpandTaskRecurrenceMonthDays1795055400053();
  const statements = [];
  let hasMultipleMonthDays = true;
  const runner = {
    isTransactionActive: false,
    query: async (sql) => {
      statements.push(sql.replace(/\s+/g, ' ').trim());
      return [{ has_multiple_month_days: hasMultipleMonthDays }];
    },
  };
  await assert.rejects(migration.up(runner), /in a transaction/);
  await assert.rejects(migration.down(runner), /in a transaction/);
  assert.deepEqual(statements, []);

  runner.isTransactionActive = true;
  await migration.up(runner);
  const [sql] = statements.splice(0);
  assert.match(sql, /ALTER COLUMN month_day TYPE smallint\[\] USING CASE WHEN month_day IS NULL THEN '\{\}'::smallint\[\] ELSE ARRAY\[month_day\] END/);
  assert.match(sql, /RENAME COLUMN month_day TO month_days/);
  assert.match(sql, /ALTER COLUMN month_days SET NOT NULL, ALTER COLUMN month_days SET DEFAULT '\{\}'/);
  assert.match(sql, /cardinality\(month_days\) BETWEEN 1 AND 31/);
  assert.match(sql, /array_position\(month_days, NULL\) IS NULL/);
  assert.match(sql, /NOT \(month_days && ARRAY\[29, 30, 31\]::smallint\[\]\) OR missing_date_policy IS NOT NULL/);
  assert.match(sql, /missing_date_policy IN \('LAST_DAY', 'SKIP'\)/);
  assert.doesNotMatch(sql, /public\.(?:tasks\b|task_recurrence_executions\b)|ROW LEVEL SECURITY|\b(?:CREATE|ALTER|DROP) POLICY\b/i);

  await assert.rejects(migration.down(runner), /multiple days before reverting/);
  assert.equal(statements.length, 2);
  assert.match(statements[0], /LOCK TABLE public\.task_recurrences IN ACCESS EXCLUSIVE MODE/);
  assert.match(statements[1], /WHERE cardinality\(month_days\) > 1/);
  statements.length = 0;
  hasMultipleMonthDays = false;
  await migration.down(runner);
  assert.match(statements[2], /ALTER COLUMN month_days TYPE smallint USING month_days\[1\]; .* RENAME COLUMN month_days TO month_day/);
  assert.doesNotMatch(statements[2], /public\.(?:tasks\b|task_recurrence_executions\b)|ROW LEVEL SECURITY|\b(?:CREATE|ALTER|DROP) POLICY\b/i);
});

test('maintenance verifies the target and runs the active chain only from a supported schema', async (t) => {
  const original = process.env;
  const baseline = {
    id: 1,
    name: 'CreateTmsBaseline1795055400036',
    timestamp: '1795055400036',
  };
  const steps = [];
  const readOnly = ['initialize', 'begin', 'read-only', 'commit', 'release', 'destroy'];
  const fresh = ['initialize', 'begin', 'lock', 'apply', 'commit', 'release', 'destroy'];
  const refused = ['initialize', 'begin', 'lock', 'rollback', 'release', 'destroy'];
  const defaultFile = path.resolve('.env');
  const fileUrl = new URL(url);
  fileUrl.username = 'dotenv_role';
  fileUrl.hostname = 'ep-dotenv.us-east-2.aws.neon.tech';
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === defaultFile)
      return 'DATABASE_URL=' + fileUrl.href + '\nNEON_EXPECTED_HOST=' + fileUrl.hostname;
    return readFileSync(file, ...args);
  });
  const dotenvConfig = require.resolve('dotenv/config');
  const dotenvModules = [dotenvConfig, path.join(path.dirname(dotenvConfig), 'lib', 'env-options.js')];
  const dotenvCache = dotenvModules.map((file) => [file, require.cache[file]]);
  let connectedUrl;
  let expectedUrl = url;
  let state = {};
  const logs = t.mock.method(console, 'log', () => {});
  t.mock.method(DataSource.prototype, 'initialize', async function () {
    assert.equal(this.options.synchronize, false);
    assert.equal(this.options.migrationsRun, false);
    assert.equal(
      this.options.url,
      databaseOptions({ DATABASE_URL: expectedUrl }).url,
    );
    assert.ok([0, 24].includes(this.options.migrations.length));
    if (this.options.migrations.length)
      assert.deepEqual(this.options.migrations.map(({ name }) => name), [
        baseline.name,
        'AddTaskShop1795055400037',
        'MakeTaskDueDateNullable1795055400038',
        'CreateTaskComments1795055400039',
        'RemoveLegacyTaskStatuses1795055400040',
        'RetireForwardingSourceAssignments1795055400041',
        'AddGoogleDriveConnection1795055400042',
        'AddDriveTaskProgressPhotos1795055400043',
        'AddTaskImportance1795055400044',
        'CreateEmployeeDailyTaskSubmissions1795055400045',
        'AllowRepeatedTaskCompletions1795055400046',
        'CreateTaskHierarchyReview1795055400047',
        'EnableDirectTaskHierarchyReview1795055400048',
        'CreateTemporaryEmployees1795055400049',
        'AddSupervisorUpdatePhotos1795055400050',
        'AddTaskDeletion1795055400051',
        'CreateTaskRecurrences1795055400052',
        'ExpandTaskRecurrenceMonthDays1795055400053',
        'CreateTemporaryReportingResponsibilities1795055400054',
        'CreateTaskRescheduleRequests1795055400055',
        'CreateWebPush1795055400056',
        'CreateTaskAssignmentNotifications1795055400057',
        'SnapshotAssignmentNoticeTitles1795055400058',
        'StageEmployeeDailyUpdates1795055400059',
      ]);
    this.isInitialized = true;
    connectedUrl = new URL(this.options.url);
    steps.push('initialize');
    return this;
  });
  t.mock.method(DataSource.prototype, 'destroy', async () => steps.push('destroy'));
  const runner = {
    isTransactionActive: false,
    connect: async () => ({
      connection: { stream: { encrypted: true, authorized: true } },
    }),
    query: async (sql, params) => {
      if (sql.includes('current_database() AS database'))
        return [{ database: connectedUrl.pathname.slice(1), role: connectedUrl.username }];
      if (sql.includes('AS schema_usage')) return [{ schema_usage: true }];
      if (sql.includes('rolsuper')) return [{ safe: true }];
      if (sql.includes('has_schema_privilege')) return [{ can_create: !state.restricted }];
      if (sql === 'SET TRANSACTION READ ONLY') {
        steps.push('read-only');
        return [];
      }
      if (sql === 'SET LOCAL search_path = pg_catalog, public') return [];
      if (sql.includes('pg_try_advisory_xact_lock')) {
        assert.deepEqual(params, [1414353696]);
        steps.push('lock');
        return [{ acquired: !state.locked }];
      }
      if (sql.includes('AS populated')) return [{ populated: !!state.populated }];
      if (sql.includes('AS ready')) {
        assert.match(sql, /pg_catalog\.pg_policy/);
        assert.match(sql, /'provision_company', 'reject_task_assignment_history_mutation'/);
        return [{ ready: !state.legacyPolicies }];
      }
      if (sql.includes('SELECT kind, object'))
        return [{
          kind: 'column',
          object: 'tasks.due_at',
          definition: JSON.stringify([
            null, 'timestamp with time zone', state.dueDateNotNull ?? false,
            '', '', state.dueDateDefault ?? null, null, null,
          ]),
        }];
      if (sql.includes('to_regclass')) return [{ present: !!state.history }];
      if (sql.includes('FROM public.migrations')) return state.history;
      if (
        sql.includes('AS owner_privileges') ||
        sql.includes('FROM pg_catalog.pg_policy') ||
        sql.includes('FROM pg_catalog.pg_event_trigger')
      ) return [];
      assert.fail('Unexpected SQL in database command');
    },
    startTransaction: async () => {
      runner.isTransactionActive = true;
      steps.push('begin');
    },
    commitTransaction: async () => {
      runner.isTransactionActive = false;
      steps.push('commit');
    },
    rollbackTransaction: async () => {
      runner.isTransactionActive = false;
      steps.push('rollback');
    },
    release: async () => steps.push('release'),
  };
  t.mock.method(DataSource.prototype, 'createQueryRunner', () => runner);
  t.mock.method(MigrationExecutor.prototype, 'executePendingMigrations', async function () {
    assert.equal(this.transaction, 'all');
    steps.push('apply');
    return [baseline];
  });
  try {
    process.env = {
      ...runtimeEnv,
      NEON_EXPECTED_HOST: new URL(url).hostname,
      NODE_ENV: 'development',
      DOTENV_CONFIG_QUIET: 'true',
    };
    await runDatabaseCommand('config');
    assert.deepEqual(steps.splice(0), []);
    await runDatabaseCommand('check');
    assert.deepEqual(steps.splice(0), ['initialize', 'release', 'destroy']);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    for (const blocked of [
      { populated: true },
      { history: [{ ...baseline, name: 'OldMigration1795055400001' }] },
    ]) {
      state = blocked;
      await assert.rejects(runDatabaseCommand('migrate'), /requires an empty public schema/);
      assert.deepEqual(steps.splice(0), refused);
      await runDatabaseCommand('status');
      assert.deepEqual(steps.splice(0), readOnly);
      assert.match(logs.mock.calls.at(-1).arguments[0], /ledger reconciliation/);
    }
    state = { history: [baseline], populated: true };
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    const taskShop = { id: 2, timestamp: '1795055400037', name: 'AddTaskShop1795055400037' };
    state = { history: [baseline, taskShop], populated: true, dueDateNotNull: true };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: MakeTaskDueDateNullable1795055400038/);
    await runDatabaseCommand('verify');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.equal(JSON.parse(logs.mock.calls.at(-1).arguments[0]).applied, false);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    const nullableDueDate = { id: 3, timestamp: '1795055400038', name: 'MakeTaskDueDateNullable1795055400038' };
    state = { history: [baseline, taskShop, nullableDueDate], populated: true };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: CreateTaskComments1795055400039, RemoveLegacyTaskStatuses1795055400040, RetireForwardingSourceAssignments1795055400041, AddGoogleDriveConnection1795055400042, AddDriveTaskProgressPhotos1795055400043, AddTaskImportance1795055400044, CreateEmployeeDailyTaskSubmissions1795055400045, AllowRepeatedTaskCompletions1795055400046, CreateTaskHierarchyReview1795055400047, EnableDirectTaskHierarchyReview1795055400048, CreateTemporaryEmployees1795055400049, AddSupervisorUpdatePhotos1795055400050, AddTaskDeletion1795055400051, CreateTaskRecurrences1795055400052, ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('verify');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.equal(JSON.parse(logs.mock.calls.at(-1).arguments[0]).applied, false);
    state = { ...state, dueDateNotNull: true };
    await assert.rejects(runDatabaseCommand('verify'), /public\.tasks\.due_at.*nullable.*no default/);
    assert.deepEqual(steps.splice(0), readOnly.map((step) => step === 'commit' ? 'rollback' : step));
    const comments = { id: 4, timestamp: '1795055400039', name: 'CreateTaskComments1795055400039' };
    const statuses = { id: 5, timestamp: '1795055400040', name: 'RemoveLegacyTaskStatuses1795055400040' };
    const forwarding = { id: 6, timestamp: '1795055400041', name: 'RetireForwardingSourceAssignments1795055400041' };
    const driveConnection = { id: 7, timestamp: '1795055400042', name: 'AddGoogleDriveConnection1795055400042' };
    const drivePhotos = { id: 8, timestamp: '1795055400043', name: 'AddDriveTaskProgressPhotos1795055400043' };
    const taskImportance = { id: 9, timestamp: '1795055400044', name: 'AddTaskImportance1795055400044' };
    const employeeDailySubmissions = { id: 10, timestamp: '1795055400045', name: 'CreateEmployeeDailyTaskSubmissions1795055400045' };
    const repeatedTaskCompletions = { id: 11, timestamp: '1795055400046', name: 'AllowRepeatedTaskCompletions1795055400046' };
    const taskHierarchyReview = { id: 12, timestamp: '1795055400047', name: 'CreateTaskHierarchyReview1795055400047' };
    const directTaskHierarchyReview = { id: 13, timestamp: '1795055400048', name: 'EnableDirectTaskHierarchyReview1795055400048' };
    const temporaryEmployees = { id: 14, timestamp: '1795055400049', name: 'CreateTemporaryEmployees1795055400049' };
    state = { history: [baseline, taskShop, nullableDueDate, comments, statuses, forwarding], populated: true };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: AddGoogleDriveConnection1795055400042, AddDriveTaskProgressPhotos1795055400043, AddTaskImportance1795055400044, CreateEmployeeDailyTaskSubmissions1795055400045, AllowRepeatedTaskCompletions1795055400046, CreateTaskHierarchyReview1795055400047, EnableDirectTaskHierarchyReview1795055400048, CreateTemporaryEmployees1795055400049, AddSupervisorUpdatePhotos1795055400050, AddTaskDeletion1795055400051, CreateTaskRecurrences1795055400052, ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    state = { ...state, history: [...state.history, driveConnection] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: AddDriveTaskProgressPhotos1795055400043, AddTaskImportance1795055400044, CreateEmployeeDailyTaskSubmissions1795055400045, AllowRepeatedTaskCompletions1795055400046, CreateTaskHierarchyReview1795055400047, EnableDirectTaskHierarchyReview1795055400048, CreateTemporaryEmployees1795055400049, AddSupervisorUpdatePhotos1795055400050, AddTaskDeletion1795055400051, CreateTaskRecurrences1795055400052, ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    state = { ...state, history: [...state.history, drivePhotos] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: AddTaskImportance1795055400044, CreateEmployeeDailyTaskSubmissions1795055400045, AllowRepeatedTaskCompletions1795055400046, CreateTaskHierarchyReview1795055400047, EnableDirectTaskHierarchyReview1795055400048, CreateTemporaryEmployees1795055400049, AddSupervisorUpdatePhotos1795055400050, AddTaskDeletion1795055400051, CreateTaskRecurrences1795055400052, ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    state = { ...state, history: [...state.history, taskImportance] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: CreateEmployeeDailyTaskSubmissions1795055400045, AllowRepeatedTaskCompletions1795055400046, CreateTaskHierarchyReview1795055400047, EnableDirectTaskHierarchyReview1795055400048, CreateTemporaryEmployees1795055400049, AddSupervisorUpdatePhotos1795055400050, AddTaskDeletion1795055400051, CreateTaskRecurrences1795055400052, ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    state = { ...state, history: [...state.history, employeeDailySubmissions] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: AllowRepeatedTaskCompletions1795055400046, CreateTaskHierarchyReview1795055400047, EnableDirectTaskHierarchyReview1795055400048, CreateTemporaryEmployees1795055400049, AddSupervisorUpdatePhotos1795055400050, AddTaskDeletion1795055400051, CreateTaskRecurrences1795055400052, ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    state = { ...state, history: [...state.history, repeatedTaskCompletions] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: CreateTaskHierarchyReview1795055400047, EnableDirectTaskHierarchyReview1795055400048, CreateTemporaryEmployees1795055400049, AddSupervisorUpdatePhotos1795055400050, AddTaskDeletion1795055400051, CreateTaskRecurrences1795055400052, ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    state = { ...state, history: [...state.history, taskHierarchyReview] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: EnableDirectTaskHierarchyReview1795055400048, CreateTemporaryEmployees1795055400049, AddSupervisorUpdatePhotos1795055400050, AddTaskDeletion1795055400051, CreateTaskRecurrences1795055400052, ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    state = { ...state, history: [...state.history, directTaskHierarchyReview] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: CreateTemporaryEmployees1795055400049, AddSupervisorUpdatePhotos1795055400050, AddTaskDeletion1795055400051, CreateTaskRecurrences1795055400052, ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    state = { ...state, history: [...state.history, temporaryEmployees] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: AddSupervisorUpdatePhotos1795055400050, AddTaskDeletion1795055400051, CreateTaskRecurrences1795055400052, ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    const supervisorUpdatePhotos = { id: 15, timestamp: '1795055400050', name: 'AddSupervisorUpdatePhotos1795055400050' };
    state = { ...state, history: [...state.history, supervisorUpdatePhotos] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: AddTaskDeletion1795055400051, CreateTaskRecurrences1795055400052, ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    const taskDeletion = { id: 16, timestamp: '1795055400051', name: 'AddTaskDeletion1795055400051' };
    state = { ...state, history: [...state.history, taskDeletion] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: CreateTaskRecurrences1795055400052, ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    const taskRecurrences = { id: 17, timestamp: '1795055400052', name: 'CreateTaskRecurrences1795055400052' };
    state = { ...state, history: [...state.history, taskRecurrences] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: ExpandTaskRecurrenceMonthDays1795055400053, CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    const recurrenceMonthDays = { id: 18, timestamp: '1795055400053', name: 'ExpandTaskRecurrenceMonthDays1795055400053' };
    state = { ...state, history: [...state.history, recurrenceMonthDays] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: CreateTemporaryReportingResponsibilities1795055400054, CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    const reporting = { id: 19, timestamp: '1795055400054', name: 'CreateTemporaryReportingResponsibilities1795055400054' };
    state = { ...state, history: [...state.history, reporting] };
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);
    assert.match(logs.mock.calls.at(-1).arguments[0], /pending migrations: CreateTaskRescheduleRequests1795055400055, CreateWebPush1795055400056, CreateTaskAssignmentNotifications1795055400057, SnapshotAssignmentNoticeTitles1795055400058, StageEmployeeDailyUpdates1795055400059\./);
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh);
    const reschedules = { id: 20, timestamp: '1795055400055', name: 'CreateTaskRescheduleRequests1795055400055' };
    state = { ...state, history: [...state.history, reschedules, { id: 21, timestamp: '1795055400056', name: 'CreateWebPush1795055400056' }, { id: 22, timestamp: '1795055400057', name: 'CreateTaskAssignmentNotifications1795055400057' }, { id: 23, timestamp: '1795055400058', name: 'SnapshotAssignmentNoticeTitles1795055400058' }, { id: 24, timestamp: '1795055400059', name: 'StageEmployeeDailyUpdates1795055400059' }] };
    await runDatabaseCommand('migrate');
    assert.deepEqual(steps.splice(0), fresh.filter((step) => step !== 'apply'));
    await runDatabaseCommand('verify');
    assert.deepEqual(steps.splice(0), readOnly);
    const verification = JSON.parse(logs.mock.calls.at(-1).arguments[0]);
    assert.equal(verification.applied, true);
    assert.deepEqual(verification.ledger, state.history);
    const appliedState = state;
    for (const drift of [{ dueDateNotNull: true }, { dueDateDefault: 'now()' }]) {
      state = { ...appliedState, ...drift };
      await assert.rejects(runDatabaseCommand('verify'), /public\.tasks\.due_at.*nullable.*no default/);
      assert.deepEqual(steps.splice(0), readOnly.map((step) => step === 'commit' ? 'rollback' : step));
    }
    for (const [blocked, error] of [
      [{ restricted: true }, /CREATE on the public schema/],
      [{ locked: true }, /Another migration command/],
    ]) {
      state = blocked;
      await assert.rejects(runDatabaseCommand('migrate'), error);
      assert.deepEqual(steps.splice(0), refused);
    }
    state = { legacyPolicies: true };
    await assert.rejects(runDatabaseCommand('verify'), /Existing policies, row security flags/);
    assert.deepEqual(steps.splice(0), readOnly.map((step) => step === 'commit' ? 'rollback' : step));
    await assert.rejects(runCli(['migrate', '--fake']), /Pass only the database command/);
    process.env.NEON_EXPECTED_HOST = 'ep-different.us-east-2.aws.neon.tech';
    await assert.rejects(runDatabaseCommand('migrate'), /does not match the selected branch/);
    delete process.env.NEON_EXPECTED_HOST;
    await assert.rejects(runDatabaseCommand('status'), /Set NEON_EXPECTED_HOST/);
    process.env.DATABASE_MIGRATION_URL = url.replace('ep-synthetic.', 'ep-synthetic-pooler.');
    await assert.rejects(runDatabaseCommand('migrate'), /direct Neon/);
    assert.deepEqual(steps.splice(0), []);
    const direct = new URL(url);
    direct.username = 'maintenance_role';
    expectedUrl = direct.href;
    process.env.DATABASE_MIGRATION_URL = direct.href;
    process.env.NEON_EXPECTED_HOST = direct.hostname;
    state = {};
    await runDatabaseCommand('status');
    assert.deepEqual(steps.splice(0), readOnly);

    const reviewUrl = new URL(url);
    reviewUrl.pathname = '/neondb';
    expectedUrl = reviewUrl.href;
    process.env.DATABASE_URL = reviewUrl.href;
    delete process.env.DATABASE_MIGRATION_URL;
    await runDatabaseCommand('review');
    assert.deepEqual(steps.splice(0), readOnly.map((step) => step === 'commit' ? 'rollback' : step));
    const review = JSON.parse(logs.mock.calls.at(-1).arguments[0]);
    assert.equal(review.database, 'neondb');
    assert.deepEqual(review.policies, []);

    expectedUrl = fileUrl.href;
    delete process.env.DATABASE_URL;
    delete process.env.DATABASE_MIGRATION_URL;
    delete process.env.NEON_EXPECTED_HOST;
    for (const file of dotenvModules) delete require.cache[file];
    await runCli(['status']);
    assert.deepEqual(steps.splice(0), readOnly);
  } finally {
    process.env = original;
    for (const [file, cached] of dotenvCache) {
      if (cached) require.cache[file] = cached;
      else delete require.cache[file];
    }
  }
});

test('API rewrites follow backend/.env unless an explicit upstream is set', ({ mock }) => {
  const backendEnv = path.join(__dirname, '../.env');
  const readFileSync = fs.readFileSync;
  let backendConfig = 'OTHER_SETTING=keep-private\nPORT=5410';
  mock.method(fs, 'readFileSync', (file, ...args) =>
    file === backendEnv ? backendConfig : readFileSync(file, ...args),
  );

  assert.equal(
    configuredApiUpstream({ NODE_ENV: 'development', PORT: '3010' }),
    'http://127.0.0.1:5410/api',
  );
  assert.equal(
    configuredApiUpstream({ NODE_ENV: 'production' }),
    'http://127.0.0.1:5410/api',
  );
  assert.equal(
    configuredApiUpstream({
      NODE_ENV: 'production',
      TMS_API_UPSTREAM: 'http://127.0.0.1:5010/api/',
    }),
    'http://127.0.0.1:5010/api',
  );
  backendConfig = '';
  assert.equal(configuredApiUpstream({}), 'http://127.0.0.1:5010/api');
  backendConfig = 'PORT=70000';
  assert.throws(() => configuredApiUpstream({}), /PORT in backend\/\.env/);

  for (const value of [
    'broken',
    'file:///api',
    'https://user:password@example.invalid/api',
    'http://example.invalid/api?secret=value',
  ]) {
    assert.throws(
      () => configuredApiUpstream({ TMS_API_UPSTREAM: value }),
      (error) =>
        !error.message.includes('password') &&
        !error.message.includes('secret=value'),
    );
  }
});

test('disabled and isolated WhatsApp providers report failure without network access', async () => {
  const keys = [
    'NODE_ENV',
    'TMS_ISOLATED_TEST',
    'JEST_WORKER_ID',
    'TMS_DISABLE_WHATSAPP',
  ];
  const original = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  );
  try {
    delete process.env.TMS_ISOLATED_TEST;
    delete process.env.JEST_WORKER_ID;
    process.env.NODE_ENV = 'development';
    process.env.TMS_DISABLE_WHATSAPP = 'true';
    const client = new MetaWhatsappClient();
    const expected = { state: 'FAILED', code: 'DELIVERY_DISABLED' };
    assert.deepEqual(await client.sendText('+919000001001', 'fixture'), expected);
    process.env.NODE_ENV = 'test';
    delete process.env.TMS_DISABLE_WHATSAPP;
    assert.deepEqual(await client.sendText('+919000001001', 'fixture'), expected);
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('test preload blocks network connections and listening sockets', () => {
  const net = require('node:net');
  const socket = new net.Socket();
  assert.throws(() => socket.connect(5432, '127.0.0.1'), /disabled/);
  socket.destroy();
  assert.throws(() => net.createServer().listen(0), /disabled/);
});

test('serverless startup retries a transient failure and shares the recovered app', async (t) => {
  const appModule = require.resolve('../src/create-app.ts');
  const handlerModule = require.resolve('../api/index.ts');
  const cachedApp = require.cache[appModule];
  const cachedHandler = require.cache[handlerModule];
  const transient = new Error('Synthetic startup failure');
  const expressApp = t.mock.fn((request) => request.id);
  const init = t.mock.fn(async () => {});
  let attempts = 0;
  require.cache[appModule] = {
    id: appModule,
    filename: appModule,
    loaded: true,
    exports: {
      createApp: async () => {
        if (++attempts === 1) throw transient;
        return { init, getHttpAdapter: () => ({ getInstance: () => expressApp }) };
      },
    },
  };
  delete require.cache[handlerModule];
  try {
    const { default: handler } = require(handlerModule);
    await assert.rejects(handler({ id: 1 }, {}), (error) => error === transient);
    assert.deepEqual(
      await Promise.all([handler({ id: 2 }, {}), handler({ id: 3 }, {})]),
      [2, 3],
    );
    assert.equal(await handler({ id: 4 }, {}), 4);
    assert.equal(attempts, 2);
    assert.equal(init.mock.callCount(), 1);
  } finally {
    if (cachedApp) require.cache[appModule] = cachedApp;
    else delete require.cache[appModule];
    if (cachedHandler) require.cache[handlerModule] = cachedHandler;
    else delete require.cache[handlerModule];
  }
});

test('Neon command preload restores certificate verification when the parent shell disables it', () => {
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  try {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    require('../scripts/require-tls.cjs');
    assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '1');
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous;
  }
});

test('temporary DNS initialization failures retry with bounded backoff and recover', async () => {
  let attempts = 0;
  const delays = [];
  const messages = [];
  const result = await retryDnsInitialization(
    async () => {
      if (++attempts < 3)
        throw Object.assign(new Error('synthetic'), {
          code: 'ENOTFOUND',
          syscall: 'getaddrinfo',
        });
      return 'connected';
    },
    async (milliseconds) => {
      delays.push(milliseconds);
    },
    (message) => messages.push(message),
  );
  assert.equal(result, 'connected');
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [500, 1500]);
  assert.equal(messages.length, 2);
});

test('persistent DNS failure stops after three attempts without changing the hostname or credentials', async () => {
  let attempts = 0;
  const failure = Object.assign(new Error('private-connection-string'), {
    code: 'EAI_AGAIN',
    syscall: 'getaddrinfo',
  });
  await assert.rejects(
    retryDnsInitialization(
      async () => {
        attempts++;
        throw failure;
      },
      async () => {},
      () => {},
    ),
    (error) => error === failure,
  );
  assert.equal(attempts, 3);
  assert.match(connectionErrorMessage(failure), /Cannot resolve/);
  assert.ok(
    !connectionErrorMessage(failure).includes('private-connection-string'),
  );
});

test('SQL, authentication, refused connections and TLS failures are never retried as DNS failures', async () => {
  for (const code of ['28P01', '42P01', 'ECONNREFUSED', 'CERT_HAS_EXPIRED']) {
    let attempts = 0;
    const failure = Object.assign(new Error('private-password'), { code });
    await assert.rejects(
      retryDnsInitialization(
        async () => {
          attempts++;
          throw failure;
        },
        async () => {
          throw new Error('unexpected delay');
        },
      ),
      (error) => error === failure,
    );
    assert.equal(attempts, 1);
    assert.ok(!connectionErrorMessage(failure).includes('private-password'));
  }
});

test('only aggregates containing exclusively DNS lookup errors qualify for retry', () => {
  const dnsFailure = Object.assign(new Error('synthetic'), {
    code: 'ENOTFOUND',
    syscall: 'getaddrinfo',
  });
  assert.equal(
    isDnsLookupFailure(new AggregateError([dnsFailure, dnsFailure])),
    true,
  );
  assert.equal(
    isDnsLookupFailure(
      new AggregateError([dnsFailure, { code: 'ECONNREFUSED' }]),
    ),
    false,
  );
  assert.equal(isDnsLookupFailure({ code: 'ENOTFOUND' }), false);
  assert.equal(
    connectionErrorMessage({
      driverError: { code: '28P01', message: 'private' },
    }),
    'Database authentication failed. Check the username and password in backend/.env.',
  );
});

test('Neon verification checks actual authorized client TLS and database identity', async () => {
  const queries = [];
  const runner = {
    connect: async () => ({
      connection: { stream: { encrypted: true, authorized: true } },
    }),
    query: async (sql) => {
      queries.push(sql);
      return [{ database: 'synthetic', role: 'synthetic' }];
    },
  };
  await verifyNeonRunner(runner, new URL(url));
  assert.equal(queries.length, 1);
  assert.ok(!queries[0].includes('pg_stat_ssl'));
});

test('Neon verification rejects wrong identity, plaintext or unverified TLS', async () => {
  for (const scenario of [
    { database: 'other', role: 'synthetic', encrypted: true, authorized: true },
    { database: 'synthetic', role: 'other', encrypted: true, authorized: true },
    {
      database: 'synthetic',
      role: 'synthetic',
      encrypted: false,
      authorized: true,
    },
    {
      database: 'synthetic',
      role: 'synthetic',
      encrypted: true,
      authorized: false,
    },
  ]) {
    const runner = {
      connect: async () => ({ connection: { stream: scenario } }),
      query: async () => [scenario],
    };
    await assert.rejects(
      verifyNeonRunner(runner, new URL(url)),
      /Connected database/,
    );
  }
  assert.match(
    connectionErrorMessage({ code: 'EACCES' }),
    /sandbox or firewall/,
  );
});
