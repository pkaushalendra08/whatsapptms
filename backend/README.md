# TMS backend

The NestJS API uses a company-scoped PostgreSQL schema with 22 application
tables and connects through TypeORM.

## Companies and workspace routes

| Method           | Route                                                          | Access                                                                                        |
| ---------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| GET              | `/api/companies`                                               | Authorized companies. Owners also see companies they can reactivate                          |
| POST             | `/api/companies`                                               | Active Owner account. Company, first Owner membership, and departments are created atomically |
| GET              | `/api/companies/:companyId`                                    | Active Owner membership for that company                                                      |
| PATCH            | `/api/companies/:companyId`                                    | Active Owner membership. Updates company details and department names                         |
| GET, POST        | `/api/owners`                                                  | Owner directory and account creation scoped to companies the caller manages                   |
| GET, POST        | `/api/tasks`                                                   | Selected company. Owners can create tasks and employees can list their active assignments     |
| GET, PATCH       | `/api/tasks/:taskId`                                           | Scoped task access. Owners can edit open tasks                                                |
| POST             | `/api/tasks/:taskId/progress`                                  | Employee or Supervisor's own active assignment                                               |
| GET, POST, PATCH | `/api/employees`, `/api/employees/:employeeId`                 | Owner of the selected company                                                                 |
| GET              | `/api/reports/daily-summary`, `/api/reports/notification-logs` | Scoped live summary and message ledger. Employees can read only their own activity            |
| POST             | `/api/auth/login`, `/api/auth/change-password`                 | Login and credential rotation                                                                 |
| GET              | `/api/auth/session`                                            | Current validated session                                                                     |

Company drafts carry `name`, `description`, `departments` (names), and
`status` (`active` or `inactive`). The server creates and returns a stable
`whatsappPrefix`; renaming a company preserves it. Omitted departments are
deactivated so employee references remain valid.

For company work, the client sends `X-Company-Id` when selecting a company.
Employees work through their local membership and their own assignments. The header is a selection
candidate. The server checks active membership, role, and company scope before
operational reads and writes. Parameterized queries and same-company foreign
keys preserve that scope.

Owners are `ADMIN` accounts in `users`. An Owner adds another through **Owners**
and selects the active companies the new account may manage. The operation
creates the account and its memberships atomically. The Owners directory shows
shared companies only. New tasks record their assigning Owner and return the
Owner's display name as `assignedByName`.

## Organization structure

Use **Organization structure** in the company editor to manage departments and,
where enabled, shop subcategories. Each department belongs to its company and
can optionally reference a shop in that company. A department with no shop is
common across the company. Department names are unique within each shop and
within the company's common departments.

Use the employee editor to add multiple company-wide and operating-unit
department assignments. Existing primary department and task history references
are retained. An Owner who manages two companies can share an existing
Supervisor login after choosing the target company's supervised departments.
Move employee and Supervisor mappings before deactivating an operating unit
that is in use.

The baseline creates the current shop and department hierarchy, including
`public.subcategories`. Verify that the runtime role has `SELECT`, `INSERT`, and
`UPDATE` on that table. [Database setup](#database-setup)

The development seed creates Paras Real Estate (`AN`) with no shops and Paras
Saree Art with `PSA` and `PDC` shops. It requires the approved development
endpoint and a maintenance login. It adds no departments, users, or tasks.
Initial Admins are provisioned separately and granted company memberships.

An Owner who manages both companies can share an existing Employee login. The
target company gets its own employee record and membership with the existing
user ID. Configure that record's local details and organization assignments from
the target company's Team directory.

## List pagination

`GET /api/tasks` and `GET /api/employees` return `items`, `total`, `page`, and
`perPage` when pagination is requested. Requests without paging parameters
still return arrays for dashboard, directory, and picker consumers.

The Assistance inbox now returns the same pagination envelope at
`GET /api/assistance`. Task-specific Assistance at
`GET /api/assistance/tasks/:taskId` keeps `recipients` and `conversations`
and adds `total`, `page`, and `perPage` for conversations.
`GET /api/assistance/:conversationId` keeps the conversation fields and
`messages` and adds the same metadata for messages. The Assistance UI opens
the last page to show the newest messages first on entry, with messages shown
in chronological order within each page.

All three Assistance reads accept `page` and `perPage`, default to page 1 and
25 rows, and accept up to 100 rows per page. Requests past the end resolve to
the last page. A multi-company Admin inbox stages visible ordering keys in a
transaction-local temporary table so PostgreSQL can return a single global
page. The API database role needs PostgreSQL's `TEMP` database privilege for
that path.

## Task history

The existing Task Details screen shows the task creator, original assigner, and
the user who made the latest assignment change. Assignment changes record the
previous and new assignees together with the actor and task placement.

`GET /api/tasks/:taskId/assignment-history` and `GET /api/tasks/:taskId/updates`
accept `page` and `perPage` (`pageSize` is also accepted). They return `items`,
`total`, `page`, `perPage`, and `hasMore`. Historical completion photos use the
existing `/api/tasks/:taskId/updates/:updateId/photo` route. All three require
current access to the task. Employees see their own records. Supervisors must
also have scope for the recorded department when it is known.

Historic assignment backfills used stored assignment and removal timestamps.
Legacy removals may have no recorded actor, and earlier rows may omit roster or
placement details. The original assigner was filled when assignments recorded
at task creation identified a single actor. The API role needs `SELECT` and
`INSERT` on `public.task_assignment_history`. A database trigger enforces
append-only history.

## Task progress and incomplete outcomes

A new assignment starts in `IN_PROGRESS`. In-progress assignments accept
remarks, cumulative quantities, completion, and incomplete outcomes.
Completion closes that assignment. The task becomes `COMPLETED` after all its
remaining active assignments are completed.
An incomplete outcome records evidence in Progress History and leaves the
assignment in progress. It requires an `incompleteReason` of at most 2,000
characters with at least three letters or numbers. Remarks are stored separately.
Complete and Incomplete outcomes can include a photo.

Send actions to `POST /api/tasks/:taskId/progress`. An optional UUID
`requestKey` lets a client retry the same submission without adding a duplicate.
Reusing a key with different details, or changing a recorded completion, returns
HTTP 409. Progress remains scoped to the actor's active assignment. The
progress table stores the incomplete outcome and its reason.

Forwarding retires the Supervisor's assignment and starts the Employee's
assignment while preserving the forwarding history. The Supervisor can still
view the task. Standalone task comments are retired. Historical comments remain
stored, and progress notes are available through Progress History.

## Dashboard and Daily Reports

`GET /api/dashboard` returns status counts for departments in the selected
company. Supervisors see only their managed departments. Admins also receive
employee-level counts from current assignments. Located tasks use their
recorded department. Unlocated tasks can appear under a company-wide
department recorded on a current assignee.

`GET /api/reports/daily-summary` remains Admin-only. It accepts `startDate`
and optional `endDate` in YYYY-MM-DD format, plus optional `departmentId`.
An omitted end date means a single day. Dates are inclusive in
Asia/Kolkata and the cutoff is the start of the following day, capped at the
current time for an ongoing period. Omitting both dates keeps the live backlog.
The department must belong to the selected company.

Dated reports follow the older report's task-creation window. Assignment
start, completion, and removal timestamps determine open work at the cutoff
and completions in the period. Each open task is counted once in the company
total and once per assigned employee within each employee count. Completed
work stays with the employee who completed it, even after reassignment.
Dated reports list employees with recorded work. Live reports include active
employees in scope with zero work. A previous assignment with recorded work
that ended before the cutoff may show zero open and completed tasks.

Historical department filters use verified placement. A
completion can use the placement recorded on its completion update. An open
task uses the task's placement when its last recorded change predates the
cutoff. Company-wide reports retain work whose old placement is unknown.
The schema does not record placement-only edits, so an exact historical
placement replay would require recording those changes in the existing task
history. The existing snapshot table is reserved and has no active report
writer or established payload for these reports. The report reads existing
task and assignment records directly.

The Daily Reports PDF contains the already-authorized report as displayed
with its company, period, organization filters, totals, and employee rows.
The browser renders the export as image pages to retain names in the scripts
supported by its fonts.

## Authentication

Login returns the existing `data.access_token` envelope. The browser treats
the token as opaque and sends it as a Bearer credential. The API issues
15-day (360-hour) HS256 JWTs and checks the current user's active state, role, and
credential version on every authenticated request. New and changed passwords
use bcrypt with 12 rounds. Password changes invalidate previously issued
tokens. Legacy scrypt verifiers remain usable and upgrade after a successful
login when the password meets the bcrypt write limits. Legacy passwords
over 72 UTF-8 bytes or under 8 characters must be changed by the user before
the compatibility verifier is retired. Configure a private
`JWT_SECRET` of at least 32 characters. Existing 12-hour JWTs expire at their
original deadline. A new sign-in starts the 15-day period. Session checks do
not renew it. Push-device registrations and logout revocations use the JWT's
signed expiry. Browsers using the retired pre-JWT format must sign in again.

The session payload keeps a single role in `roles`. Owner IDs come from
`users`. Team sessions include authorized `memberships`, the active `companyId`,
and the employee directory `id` in that company. Sending `X-Company-Id` to
`GET /api/auth/session` resolves that company's profile after validating its
membership. A team account requires at least one active company, membership and
employee record. A valid session with insufficient company or role permissions
receives HTTP 403.

## WhatsApp task intake

Point the Meta callback at `/api/whatsapp/webhook` and subscribe the app to
message events. Configure `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` and
`WHATSAPP_PHONE_NUMBER_ID` privately. Outbound requests require
`WHATSAPP_GRAPH_API_TOKEN` and an explicit supported `WHATSAPP_GRAPH_API_VERSION`.
Set `TMS_DISABLE_WHATSAPP=false` when the environment is authorized to send.

Register each participant with Meta when using a test sender. The TMS role must
also have an active membership in the named company. An Admin's registered phone
is stored on the user account. Team phones are stored on the company-local
employee record. Set `WHATSAPP_TEAM_USER_IDS` to the comma-separated existing
TMS **user IDs** of team accounts authorized for inbound commands and Supervisor
replies. The webhook uses these IDs to discover candidate memberships and matches
the incoming phone against the scoped database record.

```text
TASK

Company: Paras Saree
Subcategory: Store 1
Department: Dispatch
Title: Pack 200 sarees
Assign To: Paras
Due Date: 27-11-2026
Description: Pack and label 200 sarees.
```

`Description` is optional. Omit its line or leave its value blank when no
description is needed. The other six fields are required. Names match
case-insensitively within the authorized scope. Admins can assign eligible
Employees or Supervisors. Supervisors can
assign eligible Employees in a managed department. A valid command creates the
task, assignment and initial history in one transaction. A repeat of the same
provider event cannot create another task.

The sender receives free-form confirmation within their customer service window.
The assignment transaction uses the same notification outboxes as the Web
assignment flow. Supervisors receive the custom interactive message when their
service window is open. Employees receive the `new_task_assigned` template.
The outboxes dispatch after the task commits, so send failures preserve the task.
Provider acceptance is recorded as `SUBMITTED` with the message ID. Rejections
and uncertain transport outcomes are recorded separately.

Local `WHATSAPP_TASK_NOTIFICATION_TEST_MODE` remains a notification-only
diagnostic that creates no task or assignment. It still exercises the legacy
`_tms_task_assignment` template and its `WHATSAPP_TASK_ASSIGNMENT_LANGUAGE` setting.

### Supervisor assignment notifications

When an Admin assigns a Supervisor through a Web task creation or edit, or
through a WhatsApp `TASK` command, the transaction records one WhatsApp intent
for the new assignment ID. The notification contains the task title, assigning
Admin, due date, and a single `Forward to Employee` list button. The button opens
the employee rows already in that message. When no eligible employees are
available, the notification is plain text with the same task details.

Delivery requires an active Supervisor with a registered number and a recent
message from the same Supervisor, company, phone number, and Meta phone number
ID. Any valid user message from the authenticated Meta webhook can establish the
24-hour window, including arbitrary text, emoji, images, documents, audio and
voice notes, video, and interactive replies. Evidence uses the provider message
ID and timestamp in `whatsapp_messages` and does not require message text or
media content. A company-less message must match exactly one active Supervisor
identity and company binding. Committed `TASK` and Supervisor action rows also
serve as evidence. Delivery status, outbound echoes, and system, edit, or
deletion events do not establish a window. The local diagnostic tracker is
separate from the production ledger.

Without eligible evidence, the intent stays `QUEUED` in `whatsapp_messages`,
with its purpose and a deferral reason. Configure the Meta phone number ID,
Graph credentials, and webhook subscription, and confirm recipient opt-in in
the target account before rollout. A cold-window notification requires a
verified, approved Supervisor template. After qualifying evidence commits, the
webhook retries up to 20 of that Supervisor's eligible deferred intents, oldest
first, through the existing dispatcher. Each attempt claims the existing intent
and uses the assignment's current department and recipient checks. A Meta
window rejection requires newer evidence. The retry skips `FAILED`, `UNCERTAIN`,
and `SENDING` records. `SUBMITTED` indicates provider acceptance.

The original list includes up to ten eligible Employees from the task’s exact
department. Larger rosters use eight Employee rows per page, with `Next page`
and `Previous page` rows as needed. The choices expire after 15 minutes, and
page changes keep the original expiry. Selecting an Employee rechecks current
eligibility and uses the Web forwarding service to hand off the assignment and
record forwarding history. Replies use the service window refreshed by the
signed list reply.

### Employee assignment template

Direct Admin-to-Employee Web assignments, authorized WhatsApp `TASK` commands
assigning an Employee, and WhatsApp forwarding queue `new_task_assigned` for
the Employee. The four body values for the fixed English (`en`) template are
Employee name, assigning Admin or Supervisor, task title, and company-local due
date, in that order. Meta renders the approved static `New Task Assignment`
header. The send contains only body parameters.
Employee intents use assignment IDs for deduplication. They are committed with
the assignment and claimed before a post-commit send. The claim uses the active
Employee record for the name, including for intents already in the ledger.

Use `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_GRAPH_API_TOKEN`, and
`WHATSAPP_GRAPH_API_VERSION` for a Meta sender whose WhatsApp Business Account
has this approved template. The template name, language, and parameter order
are fixed in code. A template contract environment variable is no longer needed.

The assignment's company and Employee IDs identify the recipient. The claim
checks the active Employee, their same-company Employee membership and user
account, and their membership in the task department when one is set. The
registered number on that record must match the queued number. Phone verification
is optional, as in the regular WhatsApp TASK notification. `WHATSAPP_TEAM_USER_IDS`
applies when resolving the inbound Supervisor; outbound Employee notifications
use the assignment's roster record. There is no separate Employee recipient
environment variable.

Missing sender configuration or Employee name keeps the intent queued with a
reason. Assignments without a registered number are logged for follow-up. Review
ambiguous outcomes before retrying. The current application has no automatic job
for retrying deferred intents.

For production sends, maintain recipient opt-in and honor opt-outs through your
operational process. TMS roster eligibility identifies the recipient. Consent is
a separate requirement under the [WhatsApp Business Messaging Policy](https://whatsappbusiness.com/policy/).

[Meta Cloud API Get Started](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started)
· [Meta Graph versions](https://developers.facebook.com/docs/graph-api/changelog/versions/)
· [WhatsApp Business Messaging Policy](https://whatsappbusiness.com/policy/)

## Database setup

Run database commands from `backend`. A process value takes precedence over the
value in private `backend/.env`. The API, `db:check`, and development seed use
`DATABASE_URL`. Migration commands use `DATABASE_MIGRATION_URL` when supplied
and fall back to `DATABASE_URL`. Use a direct Neon connection for migration
commands and set `NEON_EXPECTED_HOST` to the exact direct hostname shown by
Neon for the selected project and branch. Keep connection strings and signing
secrets in private configuration.
[Neon connection details](https://neon.com/docs/get-started/connect-neon)

```dotenv
DATABASE_URL=
DATABASE_MIGRATION_URL=
NEON_EXPECTED_HOST=
JWT_SECRET=
```

### Initialize a fresh database

Verify the project, branch, compute, and database in Neon. The authorized
bootstrap login needs `USAGE` and `CREATE` on `public`. Check migration status
before applying changes to the approved empty database.

```powershell
npm run migration:status
npm run migration:run
```

TypeORM records `CreateTmsBaseline1795055400036` in `public.migrations`.
The baseline initializes a fresh schema without business or demo rows.

### Start the API

Set `DATABASE_URL` to a non-superuser runtime login with the application grants
it needs. Company provisioning requires explicit `EXECUTE` access to
`public.provision_company`. The API verifies database identity and
certificate-verified TLS.

```powershell
npm run db:config
npm run db:check
npm run start
```

`db:config` validates `DATABASE_URL` offline. `db:check` verifies live TLS and
database identity. When `NEON_EXPECTED_HOST` is set, these checks and API startup
compare it to the exact runtime hostname. Use the pooled hostname for a pooled
runtime connection and the direct hostname for maintenance. The readiness
endpoint at `GET /api/ems/health` checks read access to the authentication
tables.

Live login and write checks require an authorized global Owner account in
the database. Provision that account separately with a bcrypt hash.
The Companies endpoint creates the first membership atomically for an
existing Owner account.

For an existing local PostgreSQL database, `npm run start:local` requires a
complete loopback `DATABASE_URL` for `127.0.0.1` with an explicit port.

### Adopt the baseline on an existing database

A populated schema requires a separately authorized ledger reconciliation
after schema parity and a usable backup have been verified. Use the
[existing database cutover procedure](../docs/TMS_MIGRATION_BASELINE.md#existing-database-cutover).

`db:review` reads the catalog through the single verified `DATABASE_URL`.
`migration:verify` returns the ordered ledger and a structural fingerprint
through the direct migration connection. Both commands use read-only
transactions.

## Google Drive connection

The API provides a deployment-wide Drive connection with the `drive.file` scope.
Only the configured TMS Admin can start setup, using an active company
membership. Setup creates or reuses one private folder named `TMS Task Photos`.
The database stores the folder ID and an encrypted refresh token.

### Configure the deployment

1. Use the existing Google OAuth web client. Set `GOOGLE_DRIVE_CLIENT_ID` and
   `GOOGLE_DRIVE_CLIENT_SECRET` in the backend environment. The Drive API must be
   enabled on the client’s project. While the consent screen is External and in
   Testing, add the intended Google account to the test-user list. Refresh tokens
   for this scope expire after seven days in Testing. Reconnect with the same
   Google account if access expires or is revoked. [Google token lifetime](https://developers.google.com/identity/protocols/oauth2#expiration)
2. Set `GOOGLE_DRIVE_REDIRECT_URI` to the exact authorized callback URI,
   `https://unwind-recall-turtle.ngrok-free.dev/api/google-drive/callback` for
   the current tunnel. For local setup, forward that HTTPS host to the Next.js
   frontend on port `3010`. Its `/api` rewrite forwards requests to the NestJS
   backend on port `5010`. Add the HTTPS origin to the existing `CORS_ORIGINS`
   list. The frontend and callback share the HTTPS origin so the browser keeps
   the secure setup cookie. [Google callback configuration](https://developers.google.com/identity/protocols/oauth2/web-server)
3. Set `GOOGLE_DRIVE_SETUP_USER_ID` to the designated TMS Admin user UUID.
   Generate a separate random 32-byte key for
   `GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY`, encode it in standard Base64, and keep
   it in the environment secret store. Use the same key across backend
   instances sharing a database.
4. After approval for the target database, apply the active TypeORM migration
   `AddGoogleDriveConnection1795055400042` through the existing migration CLI.
   Grant the runtime role `SELECT` and `UPDATE` on
   `public.google_drive_connection` if those privileges are missing.

### Connect an account

Set `NEXT_PUBLIC_GOOGLE_DRIVE_SETUP_USER_ID` in the frontend environment to
the same Owner UUID as the backend `GOOGLE_DRIVE_SETUP_USER_ID`. Restart the
frontend dev server or rebuild the frontend after changing that value. Keep
the frontend API base at `/api`. Sign into TMS on the callback's HTTPS origin
as the designated Owner, then choose **Connect Google Drive** under **My
Account**. The action sends the active company and opens Google in the same
tab so the browser can keep the setup cookie for the callback.

Google redirects the browser to `GET /api/google-drive/callback`. A successful
callback returns `{"connected":true}`. If setup times out or consent is
denied, start a new setup request. Keep OAuth callback query parameters,
session tokens, and deployment secrets out of logs.

Keep `TMS Task Photos` owned by the connected account and private. Setup
checks the folder's permissions before confirming the connection. Reconnecting
with the original Google account reuses the saved folder ID. If the folder
has been moved to trash or access has changed, restore access or correct its
permissions before retrying.

### Task progress photo storage

Migration `AddDriveTaskProgressPhotos1795055400043` adds Drive metadata to
task progress and preserves existing binary photos. When applying the migration
to an approved database, grant the runtime role `SELECT`, `INSERT`, and `DELETE`
on `public.task_progress_photo_uploads` if those privileges are missing. The
table temporarily records the Drive ID for an unfinished upload so a retried
submission can reuse that file. A successful progress transaction removes its
reservation. No photo expiry or background cleanup is scheduled.

## Verification

- `npm run test:setup` checks the baseline source guard, connection options,
  and provider isolation with network access blocked.
- `node -r ./test/no-network.cjs ./node_modules/jest/bin/jest.js --runInBand --no-cache`
  runs backend unit tests with no database or network.
- To verify the Drive connection offline, use the unit test command above
  with `--testPathPattern=google-drive` and run `npm run test:setup` for the
  mocked migration checks. The legacy `npm run test:integration` command
  replays archived migrations and is unsuitable for this workflow.
- `node ./node_modules/typescript/bin/tsc --noEmit --incremental false` checks types.

## Deploying Web Push

1. Serve the frontend over HTTPS. Keep the manifest, icons and `/sw.js` on the frontend origin, and forward `/api` to Nest. For a separate backend host, set `TMS_API_UPSTREAM` to its API URL before building the frontend.
2. Generate one VAPID key pair in a private environment using the installed `web-push generate-vapid-keys` CLI. Store the pair in the backend secret store as `WEB_PUSH_PUBLIC_KEY` and `WEB_PUSH_PRIVATE_KEY`. Set `WEB_PUSH_SUBJECT` to a monitored `mailto:` address. Keep the pair stable across deployments. The authenticated status API returns the public key.
3. With separate authorization for the target database, apply the active migration chain through `SnapshotAssignmentNoticeTitles1795055400058`. Give the runtime role SELECT, INSERT, UPDATE and DELETE on `public.web_push_devices` and `public.web_push_deliveries`, plus its existing read permissions. Verify the migration ledger before enabling subscriptions.
4. Set `WEB_PUSH_WORKER_ENABLED=true` on a continuously running Nest process and allow outbound TLS to the supported browser push providers. A request-only serverless process cannot guarantee timer execution. API replicas can leave the worker disabled.
5. Enable notifications from **My Account** on each device. On iOS 16.4 or later, add TMS to the Home Screen and open it there first. Test Android, iOS and desktop with the app closed. Confirm clicking a notification requires a valid TMS session, one device can unsubscribe independently, and logout stops future sends for that session.

The worker checks committed assignments, deletion and reporting notices, reschedule decisions and pending Admin reschedule reviews every 30 seconds. It considers eligible events from the preceding day that occurred after device enrollment. The notification title is TMS. Its body uses the same 120-character message as the bell when the event supports both channels. Assignment notices retain the task title captured at assignment time. Existing notices use the title available when the snapshot migration runs. Each device and event has a unique database claim. HTTP 429 and 503 responses are eligible for up to four total attempts. A timeout, lost response or crash after the claim leaves the delivery terminal and can result in a missed notification. Provider acceptance does not confirm display. The in-app records remain available. After logout, session expiry or password invalidation, enable push again under the new session.

### Android Chrome and iOS Home Screen checklist

Use a non-production HTTPS origin, synthetic accounts and a worker configured for that origin. Record the OS, browser version and result for each device.

- [ ] Install from Chrome's menu on Android. On iOS 16.4 or later, use Safari's **Share → Add to Home Screen**. Launch from each new icon and sign in.
- [ ] In **My Account**, deny the first notification request. Confirm ordinary task use still works. Reset the OS or site permission, tap **Enable on this device**, allow notifications and reopen the app to confirm enrollment persists.
- [ ] Assign a new task to the enrolled account while the app is open. Repeat with the app in the background and again with its window closed. Check each device for a single TMS alert matching the assignment message in the bell.
- [ ] Tap an alert. Confirm it opens TMS Tasks for the signed-in account. Repeat after signing out with an already-posted alert and confirm private tasks require authentication.
- [ ] Disable push on one device. Create another task and confirm only the enrolled device receives it. Sign out of that device, create one more event and confirm that session receives no new alert.
