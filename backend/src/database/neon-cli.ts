import { DataSource, MigrationExecutor } from 'typeorm';
import {
  baselineName,
  hasAppliedBaseline,
  lockMigrations,
  readMigrationLedger,
  schemaFingerprint,
} from './baseline-reconciliation';
import { hasPublicSchemaObjects } from './baseline-schema';
import {
  checkNeonHost,
  databaseOptions,
  DatabaseSafetyError,
} from './connection-options';
import { assertDatabaseDestination } from '../testing/isolation';
import {
  retryDnsInitialization,
  connectionErrorMessage,
} from './connection-errors';
import { verifyNeonRunner, verifyNeonRuntime } from './connection-verification';
import { CreateTmsBaseline1795055400036 } from './migration/1795055400036-CreateTmsBaseline';
import { AddTaskShop1795055400037 } from './migration/1795055400037-AddTaskShop';
import { MakeTaskDueDateNullable1795055400038 } from './migration/1795055400038-MakeTaskDueDateNullable';
import { CreateTaskComments1795055400039 } from './migration/1795055400039-CreateTaskComments';
import { RemoveLegacyTaskStatuses1795055400040 } from './migration/1795055400040-RemoveLegacyTaskStatuses';
import { RetireForwardingSourceAssignments1795055400041 } from './migration/1795055400041-RetireForwardingSourceAssignments';
import { AddGoogleDriveConnection1795055400042 } from './migration/1795055400042-AddGoogleDriveConnection';
import { AddDriveTaskProgressPhotos1795055400043 } from './migration/1795055400043-AddDriveTaskProgressPhotos';
import { AddTaskImportance1795055400044 } from './migration/1795055400044-AddTaskImportance';
import { CreateEmployeeDailyTaskSubmissions1795055400045 } from './migration/1795055400045-CreateEmployeeDailyTaskSubmissions';
import { AllowRepeatedTaskCompletions1795055400046 } from './migration/1795055400046-AllowRepeatedTaskCompletions';
import { CreateTaskHierarchyReview1795055400047 } from './migration/1795055400047-CreateTaskHierarchyReview';
import { EnableDirectTaskHierarchyReview1795055400048 } from './migration/1795055400048-EnableDirectTaskHierarchyReview';
import { CreateTemporaryEmployees1795055400049 } from './migration/1795055400049-CreateTemporaryEmployees';
import { AddSupervisorUpdatePhotos1795055400050 } from './migration/1795055400050-AddSupervisorUpdatePhotos';
import { AddTaskDeletion1795055400051 } from './migration/1795055400051-AddTaskDeletion';
import { CreateTaskRecurrences1795055400052 } from './migration/1795055400052-CreateTaskRecurrences';
import { ExpandTaskRecurrenceMonthDays1795055400053 } from './migration/1795055400053-ExpandTaskRecurrenceMonthDays';
import { CreateTemporaryReportingResponsibilities1795055400054 } from './migration/1795055400054-CreateTemporaryReportingResponsibilities';
import { CreateTaskRescheduleRequests1795055400055 } from './migration/1795055400055-CreateTaskRescheduleRequests';
import { CreateWebPush1795055400056 } from './migration/1795055400056-CreateWebPush';
import { CreateTaskAssignmentNotifications1795055400057 } from './migration/1795055400057-CreateTaskAssignmentNotifications';
import { SnapshotAssignmentNoticeTitles1795055400058 } from './migration/1795055400058-SnapshotAssignmentNoticeTitles';
import { StageEmployeeDailyUpdates1795055400059 } from './migration/1795055400059-StageEmployeeDailyUpdates';
import { reviewNeon } from './neon-review';

export const activeMigrations = [
  CreateTmsBaseline1795055400036,
  AddTaskShop1795055400037,
  MakeTaskDueDateNullable1795055400038,
  CreateTaskComments1795055400039,
  RemoveLegacyTaskStatuses1795055400040,
  RetireForwardingSourceAssignments1795055400041,
  AddGoogleDriveConnection1795055400042,
  AddDriveTaskProgressPhotos1795055400043,
  AddTaskImportance1795055400044,
  CreateEmployeeDailyTaskSubmissions1795055400045,
  AllowRepeatedTaskCompletions1795055400046,
  CreateTaskHierarchyReview1795055400047,
  EnableDirectTaskHierarchyReview1795055400048,
  CreateTemporaryEmployees1795055400049,
  AddSupervisorUpdatePhotos1795055400050,
  AddTaskDeletion1795055400051,
  CreateTaskRecurrences1795055400052,
  ExpandTaskRecurrenceMonthDays1795055400053,
  CreateTemporaryReportingResponsibilities1795055400054,
  CreateTaskRescheduleRequests1795055400055,
  CreateWebPush1795055400056,
  CreateTaskAssignmentNotifications1795055400057,
  SnapshotAssignmentNoticeTitles1795055400058,
  StageEmployeeDailyUpdates1795055400059,
];

export async function main(action: string) {
  if (action === 'review') return reviewNeon(process.env);
  const maintenance = ['migrate', 'status', 'verify'].includes(action);
  if (!maintenance && !['config', 'check'].includes(action))
    throw new DatabaseSafetyError(
      'Choose db:config, db:check, db:review, migration:status, migration:verify or migration:run.',
    );
  const options = databaseOptions({
    DATABASE_URL: maintenance
      ? process.env.DATABASE_MIGRATION_URL || process.env.DATABASE_URL
      : process.env.DATABASE_URL,
  });
  if (!options.url) {
    throw new DatabaseSafetyError('Set DATABASE_URL to a Neon PostgreSQL URL.');
  }
  const url = new URL(options.url);
  if (maintenance && url.hostname.split('.')[0].endsWith('-pooler')) {
    throw new DatabaseSafetyError(
      'Use a direct Neon PostgreSQL URL for migrations.',
    );
  }
  if (maintenance && !process.env.NEON_EXPECTED_HOST) {
    throw new DatabaseSafetyError(
      'Set NEON_EXPECTED_HOST to the direct hostname of the selected branch before migration commands.',
    );
  }
  if (process.env.NEON_EXPECTED_HOST) {
    checkNeonHost(url, process.env.NEON_EXPECTED_HOST);
  }
  if (action === 'config') {
    console.log('Approved runtime configuration passed.');
    return;
  }
  assertDatabaseDestination(options);
  const source = new DataSource(
    maintenance
      ? {
          ...options,
          migrations: activeMigrations,
        }
      : options,
  );
  try {
    await retryDnsInitialization(() => source.initialize());
    const runner = source.createQueryRunner();
    try {
      if (maintenance) {
        await verifyNeonRunner(runner, url);
        await runner.startTransaction(
          action === 'migrate' ? 'READ COMMITTED' : 'REPEATABLE READ',
        );
        try {
          if (action === 'migrate') {
            await lockMigrations(runner);
          } else {
            await runner.query('SET TRANSACTION READ ONLY');
          }
          const history = await readMigrationLedger(runner);
          const expected = activeMigrations.map(({ name }) => name);
          const validChain =
            history.length > 0 &&
            history.length <= expected.length &&
            hasAppliedBaseline(history.slice(0, 1)) &&
            history.every(
              (entry, index) =>
                entry.name === expected[index] &&
                entry.timestamp === entry.name.slice(-13),
            );
          const applied = validChain && history.length === expected.length;
          const populated = await hasPublicSchemaObjects(runner);
          if (action === 'verify') {
            await runner.query('SET LOCAL search_path = pg_catalog, public');
            const fingerprint = await schemaFingerprint(runner, {
              requireNullableTaskDueDate:
                validChain &&
                history.some(
                  ({ name }) =>
                    name === MakeTaskDueDateNullable1795055400038.name,
                ),
            });
            console.log(
              JSON.stringify(
                { applied, populated, fingerprint, ledger: history },
                null,
                2,
              ),
            );
          } else if (action === 'status') {
            const status = applied
              ? 'applied; no pending migrations'
              : validChain
                ? `applied; pending migrations: ${expected.slice(history.length).join(', ')}`
                : populated || history.length
                  ? 'requires schema verification and ledger reconciliation'
                  : 'pending on an empty public schema';
            console.log(
              `Baseline ${baselineName}: ${status}. Ledger entries: ${history.length}.`,
            );
          } else if (!applied) {
            if (!validChain && (populated || history.length)) {
              throw new DatabaseSafetyError(
                'The baseline requires an empty public schema. Verify the existing schema and reconcile its migration ledger separately.',
              );
            }
            const [access] = await runner.query(
              "SELECT pg_catalog.has_schema_privilege(current_user, 'public', 'CREATE') AS can_create",
            );
            if (access?.can_create !== true) {
              throw new DatabaseSafetyError(
                'The migration database URL must use a login with CREATE on the public schema.',
              );
            }
            const executor = new MigrationExecutor(source, runner);
            executor.transaction = 'all';
            const migrations = await executor.executePendingMigrations();
            await runner.commitTransaction();
            console.log(
              `Applied ${migrations.map(({ name }) => name).join(', ')}.`,
            );
            return;
          } else {
            console.log('No pending migrations.');
          }
          await runner.commitTransaction();
        } catch (error) {
          if (runner.isTransactionActive) await runner.rollbackTransaction();
          if (error instanceof DatabaseSafetyError) throw error;
          const code = (
            error as { code?: unknown; driverError?: { code?: unknown } } | null
          )?.driverError?.code;
          if (code === '42501') {
            throw new DatabaseSafetyError(
              'Migration permission denied (SQLSTATE 42501). Check CREATE on public and ownership of the affected objects.',
            );
          }
          const suffix =
            typeof code === 'string' &&
            /^(?:[0-9]{2}|[A-Z][0-9]|XX)[0-9A-Z]{3}$/.test(code)
              ? ` (SQLSTATE ${code})`
              : '';
          throw new DatabaseSafetyError(
            `TypeORM could not apply the pending migrations${suffix}.`,
          );
        }
      } else {
        await verifyNeonRuntime(runner, url);
        console.log('Verified Neon runtime database identity and TLS.');
      }
    } finally {
      await runner.release();
    }
  } finally {
    if (source.isInitialized) await source.destroy();
  }
}
export async function runCli(args = process.argv.slice(2)) {
  const [action, ...flags] = args;
  if (flags.length) {
    throw new DatabaseSafetyError(
      'Pass only the database command. Configure the connection with DATABASE_URL.',
    );
  }
  await import('dotenv/config');
  return main(action);
}

if (require.main === module) {
  void runCli().catch((error) => {
    console.error(
      error instanceof DatabaseSafetyError
        ? error.message
        : connectionErrorMessage(error),
    );
    process.exitCode = 1;
  });
}
