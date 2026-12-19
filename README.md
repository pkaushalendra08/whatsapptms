# TMS · Task Management System

TMS tracks who is responsible for a task, what work they reported, and who reviewed it. It serves teams that share staff across companies, shops, and departments. Employees report their own work, designated colleagues collect updates for temporary workers, and managers can follow a handoff from the original assignment through the daily report.

[Features](#key-features) · [Roles](#user-roles-and-permissions) · [Architecture](#system-architecture) · [Repository map](#complete-project-folder-structure) · [Local setup](#local-development-setup) · [Testing](#testing) · [Deployment](#deployment-overview)

## Project Overview

A typical workday starts with an Admin assigning a task to a Supervisor. The Supervisor can do the work or forward the same task to an Employee in its department. The Employee records progress and submits the day's updates. The Supervisor reviews the evidence and submits a report to the Admin. An Admin can also assign work directly to an Employee, in which case the submitted update goes straight to Admin review.

The web workspace covers the full workflow. WhatsApp offers a second way to assign work, look up tasks, receive assignment notices, and request supported reports. Both channels use the same task records and company memberships.

## Key Features

| Area | What users can do |
| --- | --- |
| Organization | Switch companies, manage shops and departments, share eligible staff between companies, and maintain separate regular and temporary directories. |
| Work allocation | Assign one-time or repeating work, mark important tasks, set optional deadlines and quantities, and forward an assignment while preserving its history. |
| Daily reporting | Save Working or Done updates with evidence, collect a temporary worker's report, ask the assigner for assistance, and submit a daily checklist. |
| Review and exceptions | Review Employee submissions, return work with remarks, handle freeze requests, and see missing reports and pending decisions on the dashboard. |
| Reports and notifications | Preview or download daily PDFs, open photo references, read addressed inbox notices, and receive Web Push on a subscribed device. |

### WhatsApp workflows

- **Task creation.** Authorized Admins and Supervisors can send a structured multiline `TASK` message with company, subcategory, department, title, assignee, and due date (`DD-MM-YYYY`). Description and the Important flag are optional. The shorter form puts the recipient before `TASK` and the title after it, with optional supported scope code, `[important]` marker, and deadline. Ambiguous matches can produce an interactive selection list. The server checks the selected person and placement again before creating the task.
- **Task lookup.** `ALL TASKS`, `PENDING TASKS`, and `COMPLETED TASKS` use the sender's authorized memberships. Admins see company work, Supervisors see their own and assigned work, and Employees see their assignments by source. `ALL TASKS DD MMM YYYY` selects a date. Interactive drill-downs support `NEXT`, `PREVIOUS`, and `BACK`.
- **Notices and reports.** Eligible new internal assignments can trigger an Employee template or a Supervisor notice with forwarding choices. Free-form replies depend on the 24-hour messaging window. An authorized Admin can request a daily PDF with a supported code followed by `REPORT`. The web workspace lets a colleague copy instructions for a temporary worker.
- **Activity.** The web **WhatsApp Logs** page shows recorded message activity for the selected company to Admins and an Employee's own records to that Employee. The webhook verifies the configured channel and signature, routes text and supported interactive replies, and logs provider status callbacks. A provider accepting a send does not establish delivery or readership. [WhatsApp module](backend/src/modules/whatsapp) · [Activity and report queries](backend/src/modules/report/report.service.ts)

## User Roles and Permissions

| Runtime role | Workspace and permissions |
| --- | --- |
| Admin (`ADMIN`, also called Owner) | Manages companies in their memberships, organization structure, Admin accounts and team logins. Assigns and manages tasks, reviews direct Employee submissions and Supervisor reports, makes final freeze decisions, and generates company or shop reports. |
| Supervisor (`SUPERVISOR`) | Sees their own assignments and authorized department work. Can assign, forward, update eligible work, manage temporary workers in scope, collect or delegate reports, act on freeze requests, and submit a Supervisor report. |
| Employee (`EMPLOYEE`) | Lands on **My Tasks**. Can report on their own eligible assignments and specifically delegated temporary work, request assistance or a reschedule, submit daily updates, and read addressed messages. |

Users sign in with email and password. The API checks a bearer token against the active account, its authentication version, and revoked sessions. New sessions have a 15-day lifetime. **My Account** supports password changes with the current password. A password change invalidates earlier sessions, and logout revokes the current token. The server checks membership and assignment scope on protected operations. [Authentication](backend/src/modules/auth) · [Membership and session checks](backend/src/modules/core/core.service.ts) · [Workspace navigation](frontend/src/app/lib/workspace.ts)

## Company and Multi-Tenant Management

Companies share one PostgreSQL schema. A company membership ties a login and role to a company and, for team members, to its local employee profile. Company-scoped requests normally send `x-company-id`. The backend can infer the company when there is exactly one eligible membership. The company picker shows active choices and changing company refreshes the working context. The Admin task list also supports viewing work across authorized companies.

Admins can create a company with initial departments, edit its name and description, and change its active status. Creation gives the creator an Admin membership and derives a WhatsApp prefix from the normalized company name. It can append an ID suffix on collision and reserves the shop codes `PSA` and `PDC`. Companies configured for shops have named subcategories with optional codes. The PDF and WhatsApp shortcut workflows recognize two shop scopes (`PSA`, `PDC`) and one company scope (`AN`). Adding a company does not automatically add a PDF report code.

Admins can grant another Admin access to active companies they manage. Editing an Admin requires authority over all that account's assigned companies. Changing one's own company access requires another Admin. [Company management](backend/src/modules/company/company.service.ts) · [Company selector](frontend/src/app/companies/company-workspace.tsx)

## Department Management

Admins create and rename departments at company level or inside a shop. A department can be active or inactive. The organization editor can copy selected active department **names** from a shop, skipping names already present at the destination. Staff placements remain separate. The department management operation checks for employee or Supervisor assignments before deactivation.

An Employee can have several department placements. A Supervisor has a separate set of supervised departments. The team directory limits Supervisor results to their department scope and omits private contact fields from that view. Task placement uses active departments and eligible assignees. A shop-specific department must match the task's shop. [Organization service](backend/src/modules/company/organization.service.ts) · [Copy departments](frontend/src/app/companies/CopyDepartments.tsx)

## Employee Management

The **Team** directory supports company and role filters, search, pagination, and individual profiles. An Admin can maintain the employee's name, international WhatsApp number, department assignments, status, and login details. Enabling a new login requires credentials. A Supervisor needs a login and at least one supervised department. Admin accounts use the separate Owner management flow.

An Admin who manages both active companies can share an eligible Employee or Supervisor login with the second company and assign local departments there. A shared login has company-specific profiles. Changes to its shared role, email, and password are restricted in the company employee editor. [Employee service](backend/src/modules/employee/employee.service.ts) · [Team workspace](frontend/src/app/employees)

## Temporary Employee Management

Admins and Supervisors can add a temporary worker by name to one active department, rename them, archive or restore them, and inspect their assigned tasks and progress history. A Supervisor with one authorized department can use it by default. Archiving removes the worker from new assignment choices and retains existing work and history. A temporary directory entry has no TMS login.

A temporary worker may be assigned alongside regular employees or on their own. Progress identifies both the person doing the work and the authenticated person recording it. For a Supervisor-managed reporting responsibility, **Self** keeps collection with the Supervisor. Choosing an eligible permanent Employee in the task department puts that assignment in the Employee's **Reports** view. The responsible Supervisor can change the collector before submission. The former and new collectors receive the corresponding notices. Multiple temporary assignees on one task have separate reporting responsibilities. [Temporary directory](backend/src/modules/temporary-employees) · [Reporting responsibilities](backend/src/modules/task/task-reporting.ts)

## Task Management

- Admins and Supervisors can create a titled task with instructions, eligible assignees, an optional deadline, an Important flag, and an optional positive target quantity with a unit. A date-only deadline means 23:59:59 in India. A one-time batch accepts up to 20 tasks. An individual roster accepts up to 100 regular and temporary assignees combined. The server generates a reference of the form `TSK-` followed by six uppercase letters or digits.
- Assignments start **In Progress**. The task becomes **Completed** when all current assignments are complete. An **Incomplete** outcome records a reason and leaves the work open. Status changes go through progress actions. An ordinary edit cannot complete a task, and completed tasks cannot be edited.
- The task list includes Active, Done, and Freeze views, search, pagination, and role-specific filters for company, shop, department, assignee, Supervisor, and date period. Employees can distinguish their own tasks from reports they collect. Task detail shows the instructions, assignees, origin, reference, progress evidence, and assignment history. The temporary-worker view can copy task details for sharing.
- Authorized managers can delete a task. The service records the deletion, retires current assignments, cancels outstanding reschedule requests, and creates addressed notices. A Supervisor's delete permission depends on their department scope and relationship to the assignment. [Task service](backend/src/modules/task/task.service.ts) · [Task workspace](frontend/src/app/tasks)

## Task Assignment and Forwarding

A Supervisor can forward an eligible, unfinished Admin-issued assignment in a supervised department to an active Employee in that department or to an eligible temporary worker. The task keeps its ID and reference. A successful handoff retires the Supervisor's source assignment and gives the recipient responsibility for future progress. Other assignees keep their work. Earlier evidence remains attributed to the person who recorded it.

The task shows who originally assigned it, who forwarded it, and who received it. Selecting an already active regular assignee avoids creating a duplicate. Edits to the roster distinguish an intentional reassignment from an old selection that predates a handoff. In the editor, **Undo** can cancel a staged forwarded-assignee removal before saving. [Forwarding rules](backend/src/modules/task/task-forwarding.ts) · [Handoff tests](backend/src/modules/task/task-forward.spec.ts)

## Employee Daily Task Updates

**Updated Today** counts eligible work and how much has a qualifying web update for the current `Asia/Kolkata` day. It counts owned work and each delegated temporary report separately, even on the same task. Frozen assignments are excluded from the active checklist.

The Employee can submit when the checklist contains work and every eligible item has an update. Submission saves a dated receipt and publishes the latest qualifying evidence for review. Repeating the same submission preserves the original receipt. Historical dates are readable. After submission, the normal checklist is locked, with specific follow-up paths for Supervisor-requested rework, a newly forwarded assignment, or newly delegated reporting work. Those paths publish the affected contribution. [Daily update and receipt rules](backend/src/modules/task/task-daily-update.ts)

## Quick Update System

Choose **Working** or **Done**, enter a nonblank progress or completion note (up to 2,000 characters), optionally add a photo, then save. The Employee and temporary-report Quick Update forms require text for both choices. The separate **Incomplete** outcome requires a reason with at least three letters or digits. Where quantity progress is used, cumulative quantity cannot decrease.

A same-day Done awaiting daily submission stays in the Employee's Active Tasks view. The Employee can correct it on their own eligible assignment by recording Working again, or add another Done with fresh evidence. Each new update adds a history entry. Closing the form discards the unsaved draft. There is no general undo or delete action for a posted update. A retry with the same request key is checked against the saved evidence. [Quick Update form](frontend/src/app/tasks/TaskQuickUpdate.tsx) · [Progress and photo regression cases](backend/src/modules/task/task-progress-photo.spec.ts)

## Need Assistance Workflow

From an assigned task, the assignee can send one assistance request to the person who issued the assignment. For a delegated temporary report, it goes to the Supervisor who assigned collection. TMS determines the recipient from the assignment and prevents self-requests. The limit is one request per requester and task, including when several assignments share that task.

The recipient can reply once. Both participants can open the conversation with the task reference and instructions. The Assistance inbox gathers conversations across active memberships and tracks unread messages. [Assistance service](backend/src/modules/assistance/assistance.service.ts) · [Assistance workspace](frontend/src/app/assistance)

## Task Comments and Photo Attachments

The task conversation displays instructions, dated progress notes, outcomes and attachment references. The reviewed workflow adds Supervisor messages and rejection remarks. The migration history contains a `task_comments` table, but the current task controller has retired standalone comment routes. To leave a work note, use a progress update, review remark, or assistance request as appropriate. [Controller contract test](backend/src/modules/task/task-controller.spec.ts)

The photo picker supports camera or gallery input for one JPEG, PNG, or WebP up to 2 MiB. New progress photos use the deployment's connected Google Drive account. TMS stores a file reference, validated view link, MIME type, size, and checksum against the update. The storage folder must be private. Individual uploaded files are shared for reading by link, so someone holding a Drive link can view that file. TMS can also serve historical database-backed photos. A photo attached to a Supervisor's review message is stored on that review event in PostgreSQL.

Report PDFs can carry photo links. A first-party report photo URL requires an Admin with access to the task and can present a sign-in form. Some references use a validated Drive link directly. The designated setup Admin connects the deployment account from **My Account**. [Drive client](backend/src/modules/google-drive/google-drive.client.ts) · [Photo history](backend/src/modules/task/task-history.ts) · [Report photo viewer](backend/src/modules/report/report-photo.controller.ts)

## Repeat Task Scheduling

Admins and Supervisors can create a repeat schedule for one task at a time. Admins manage schedules in their companies. Supervisors are limited to their own schedules in departments they supervise. The Repeat Tasks workspace supports editing, pausing, and resuming. Each occurrence creates a separate task using the original creator's current permissions.

| Frequency | Calendar rule in India time |
| --- | --- |
| Daily | Runs Monday through Saturday. Sunday is skipped. |
| Weekly | Runs on the selected weekdays, which can include Sunday. |
| Monthly | Accepts one or more dates from 1 to 31. Selecting 29, 30, or 31 requires choosing **last day of the month** or **skip** for a missing date. Several selections that resolve to the same date produce one occurrence. |

An omitted start begins with the next eligible date from tomorrow. Explicit start and end dates are inclusive. Each occurrence can have no deadline, or a due-day offset and optional local time. An offset without a time uses 23:59:59 in India. Pausing preserves the next pending date. An ended schedule needs new dates before it can resume. [Schedule calendar](backend/src/modules/task/task-recurrence-dates.ts) · [Occurrence generation](backend/src/modules/task/task-recurrence.service.ts)

## Freeze Tasks and Deadline Extension

An Employee can request a future India calendar date and give a reason for an eligible in-progress assignment they own or collect. A responsible Supervisor can request this for eligible self-collected temporary work. The assignment needs a valid Supervisor review route. Creating the request immediately freezes that assignment. Other assignees on the task can continue working.

| Decision | Effect on the assignment |
| --- | --- |
| Supervisor rejects | A message goes to the requester and work is released. |
| Supervisor approves | The request moves to Admin review and the assignment stays frozen. |
| Admin rejects | The approving Supervisor receives the Admin's message. The assignment stays frozen until that Supervisor replies to the requester. |
| Admin approves | The assignment gets a deadline of 23:59:59 on the approved India date. It reactivates when that date begins, or immediately if the date has already arrived. |

Freeze Tasks shows requests, stages, history, and decisions available to the viewer. There can be only one open request per assignment. Decisions check the current revision. Reading a notice does not release work. [Request lifecycle](backend/src/modules/task/task-reschedule.service.ts) · [Freeze Tasks workspace](frontend/src/app/tasks/FreezeTasks.tsx)

## Supervisor Review Workflow

A Supervisor sees submitted Employee evidence routed to them, including delegated temporary reports. They can inspect the note and photo, add their own review message with an optional photo, or select **Not Approve** and give a reason. A rejection reopens the Employee assignment for fresh evidence. Retained work and self-collected temporary work can also contribute to the Supervisor's report.

Submitting the Supervisor report for the current Kolkata day records the submission, approves eligible reviewed items, and sends them to Admin review. The web form checks that retained tasks have a message or progress for today. Newly assigned or delegated work can qualify for a follow-up after the original report. A Supervisor correcting an Admin return must provide a fresh update before that item can move forward. [Supervisor review UI](frontend/src/app/tasks/SupervisorTaskReviews.tsx) · [Hierarchy service](backend/src/modules/task/task-hierarchy.ts)

## Admin Review Workflow

Admins review Employee evidence assigned directly by an Admin and items included in Supervisor reports. They can inspect the source update, photos, Supervisor remarks and prior decisions. **Not Approve** supports a single item or a bulk selection of up to 100, with one common remark or individual remarks. A revision check prevents a decision against evidence that has changed.

A rejection on a direct submission goes to the Employee and reopens that assignment. A rejection on an item in a Supervisor report returns to its responsible Supervisor for correction. The task-review interface has no separate final Admin approval action. The **Approve** button in Freeze Tasks applies to a requested deadline extension. [Admin review UI](frontend/src/app/tasks/AdminTaskReviews.tsx) · [Hierarchy decision tests](backend/src/modules/task/task-hierarchy.spec.ts)

## Daily Reports

Admins open **Daily Reports** to generate today's India-date PDF for a supported shop or company code. The API accepts a report date, resolves the code within the Admin's permitted companies, and generates the document from a consistent database snapshot. The browser offers an inline preview and a PDF download. The same generator serves authorized WhatsApp report requests.

The PDF groups work into **In Progress** and **Completed Today** and includes original and forwarded assignees, updates, review remarks, and applicable photo references. The separate daily-summary API provides pending work and per-employee totals, with department and date-range filters and optional dated submission counts. [Report data](backend/src/modules/report/daily-task-report-data.ts) · [PDF renderer](backend/src/modules/report/daily-task-report-pdf.ts) · [Summary queries](backend/src/modules/report/daily-summary.ts)

## Dashboard

Admins see task totals, overdue work, yesterday's submitted and missing Supervisor reports, departments with missing Employee updates, pending reviews and freeze decisions, and repeat schedules. The Admin workload API also breaks down the selected company's workload by group and department. Supervisors see scoped task counts, yesterday's Employee reporting, pending Employee reviews, and the status of their own daily report. Links open the relevant task, request, schedule, or person. Employees land on **My Tasks** for their work and daily checklist. [Dashboard queries](backend/src/modules/dashboard) · [Dashboard views](frontend/src/app/dashboard)

## Notifications (In-App and Web Push)

The notification bell combines unread assistance messages with addressed assignment, forwarding, deletion, temporary-reporting, and reschedule notices. The workspace periodically refreshes unread state. Recipients can open the underlying work or acknowledge the relevant notice. Assignment notices preserve a task title snapshot.

Web Push handles eligible assignments, forwards, deletions, reporting changes, reschedule notices, and pending Admin freeze reviews. Subscription is per device and session. On supported devices, opening the bell provides a user gesture for the permission prompt. The worker checks current access before sending, deduplicates deliveries per device and event, expires invalid subscriptions, and retries selected temporary provider failures. Clicking a push opens `/tasks`. [In-app inbox](frontend/src/components/task-notification-inbox.ts) · [Device subscription](frontend/src/app/lib/device-push.ts) · [Push worker](backend/src/modules/push/push-worker.ts)

## PWA Support

The frontend ships a standalone web manifest, app icons, and a service worker. Use the browser's install command where available, or **Add to Home Screen** on iOS. On Apple mobile devices the push subscription flow requires the installed app's standalone mode. The production frontend registers the service worker in a secure context.

Offline navigation shows a reconnect page. The worker does not cache private API responses, task data, or identities, and there is no offline task-editing or submission queue. [Manifest](frontend/src/app/manifest.ts) · [Service worker](frontend/public/sw.js)

## Background Jobs and Scheduler

| Job | Trigger | Work performed |
| --- | --- | --- |
| Repeat task generation | Standalone API startup, then every minute | Claims due schedules, revalidates the creator and assignees, and records each generated occurrence. A persisted date cursor supports bounded catch-up. Failed dates remain pending. |
| Freeze reactivation | Standalone API startup, then every minute | Releases elapsed approvals in batches against the Kolkata business date. |
| Web Push | Application bootstrap with valid VAPID settings and the worker enabled, then every 30 seconds | Finds eligible committed events, claims deliveries, sends through the push provider, and retires expired session or device records. |

The two minute-based jobs use `node-cron` with overlap protection and shutdown handling. Freeze visibility also evaluates the approved date on reads, so work can become actionable before the cleanup job records its release. The serverless handler initializes Nest without starting those schedulers. The schema contains historical reminder-delivery storage, but no general deadline-reminder job is registered. [Standalone entry point](backend/src/main.ts) · [Serverless entry point](backend/api/index.ts)

## Technology Stack

Versions below are resolved in the two npm lockfiles. The PostgreSQL server version depends on the target database.

| Layer | Implementation |
| --- | --- |
| Web | Next.js 16.2.2 App Router, React and React DOM 19.2.4, TypeScript 5.9.3, Tailwind CSS 4.2.2 with PostCSS, and CSS Modules. The Next config enables React Compiler. |
| Forms, icons and feedback | Formik 2.4.9, Yup 1.7.1, Heroicons 2.2.0, React Hot Toast 2.6.0. The shared API transport uses browser `fetch`. |
| API and storage | NestJS 10.4.22 on Express, TypeScript 5.9.3, TypeORM 0.3.28, `pg` 8.20.0, PostgreSQL, and bcrypt 6.0.0. The hosted database configuration targets Neon. |
| Jobs and delivery | `node-cron` 4.6.0, `web-push` 3.6.7, Meta WhatsApp Cloud API, and Google Drive OAuth for progress photos. |
| Reporting | PDFKit 0.18.0 on the server with bundled Noto fonts, and PDF.js (`pdfjs-dist` 6.5.438) in the web preview. |
| Tests | Jest 29.7.0, ts-jest, Supertest, Node's test runner, disposable PostgreSQL integration harnesses, and browser fixtures. |

## System Architecture

```text
Web browser / installed PWA
    └── Next.js frontend ── /api rewrite ──┐
Meta WhatsApp ── verified webhook ────────┤
                                         ▼
                               NestJS controllers
                                         │
                         Session, company and role checks
                                         │
                            Domain services / workers
                              ├── PostgreSQL via TypeORM
                              ├── Google Drive photo files
                              ├── Meta replies and PDF delivery
                              └── Browser push providers
```

Next.js owns navigation, forms, role-specific views, and session-aware API requests. Nest owns business rules, transactions, report generation, and outbound integrations. TypeORM supplies the data source, query runners, transactions, and ordered migrations. Domain services use parameterized SQL against the shared `public` schema. The runtime registers an empty entity list and disables schema synchronization. Company isolation here depends on membership checks and scoped queries. The active baseline does not establish a per-company database or rely on row-level security policies.

For an end-to-end example, follow a daily submission from the [Employee form](frontend/src/app/tasks/EmployeeDailyUpdate.tsx) to the [task controller](backend/src/modules/task/task.controller.ts), then to the [receipt and review publication logic](backend/src/modules/task/task-daily-update.ts).

## Complete Project Folder Structure

The source map groups related files and omits dependencies, build output, local database files, and private environment files.

```text
.
├── README.md                       Project and developer guide
├── AGENTS.md                       Repository workflow and change rules
├── .agents/skills/                 Project guidance for backend, database and frontend
├── .vscode/                        Workspace editor settings
├── .gitignore
├── backend/
│   ├── api/index.ts                Vercel request handler
│   ├── src/
│   │   ├── main.ts                 Standalone listener and scheduler startup
│   │   ├── create-app.ts           Shared Nest bootstrap, body limits, CORS and API prefix
│   │   ├── app.module.ts           Active module registration
│   │   ├── database/
│   │   │   ├── data-source.ts      Guarded TypeORM connection
│   │   │   ├── connection-options.ts
│   │   │   ├── neon-cli.ts         Config, connection, status, verification and migration CLI
│   │   │   ├── neon-review.ts      Read-only database inspection
│   │   │   ├── migration/          Active baseline and incremental migrations
│   │   │   ├── demo-seed.ts        Restricted development fixtures
│   │   │   └── staff-seed.ts       Restricted development staff provisioning
│   │   ├── modules/
│   │   │   ├── assistance/         Request, reply and assistance inbox
│   │   │   ├── auth/               Login, session credentials and password changes
│   │   │   ├── company/            Companies, Owners, shops, departments and memberships
│   │   │   ├── core/               Shared actor, scope, pagination and notification helpers
│   │   │   ├── dashboard/          Role-specific summaries and workload
│   │   │   ├── employee/           Regular staff profiles and logins
│   │   │   ├── google-drive/       OAuth, connection storage and photo access
│   │   │   ├── health/             API health route
│   │   │   ├── meta/               Application metadata
│   │   │   ├── push/               Device subscriptions, transport and delivery worker
│   │   │   ├── report/             Daily summaries, PDF generation, photo viewer and fonts/
│   │   │   ├── task/               Assignment, progress, review, recurrence, freezes and inboxes
│   │   │   ├── temporary-employees/ Temporary worker directory and history
│   │   │   └── whatsapp/           Webhook, task commands, navigation, messaging and reports
│   │   └── testing/                Isolation and measurement helpers
│   ├── archive/                    Historical migration chain and its tests
│   ├── scripts/                    Environment preparation, TLS preload and local launcher
│   ├── test/                       Integration harnesses, setup checks and HTTP e2e spec
│   ├── .env.example                Backend configuration template
│   ├── package.json                Backend dependencies and commands
│   ├── package-lock.json
│   ├── nest-cli.json               Nest build and report font assets
│   ├── tsconfig.json
│   ├── tsconfig.build.json
│   ├── vercel.json                 Function duration and API routing
│   └── README.md                   Additional backend operating notes
└── frontend/
    ├── src/
    │   ├── app/
    │   │   ├── layout.tsx          Root layout and shared providers
    │   │   ├── page.tsx            Entry route
    │   │   ├── loading.tsx         Route loading state
    │   │   ├── globals.css
    │   │   ├── manifest.ts         Installable app metadata
    │   │   ├── activity/           WhatsApp activity log
    │   │   ├── assistance/         Requests and message threads
    │   │   ├── auth/login/         Web sign-in
    │   │   ├── companies/          Company creation, editing and organization management
    │   │   ├── daily-reports/      PDF generation and preview
    │   │   ├── dashboard/          Admin and Supervisor dashboards
    │   │   ├── employees/          Team, profiles, editors and temporary/ directory
    │   │   ├── lib/                Session, API, company selection, dates and device push
    │   │   ├── my-account/         Profile, password change and Drive setup
    │   │   ├── owners/             Admin profiles and editing
    │   │   └── tasks/              Task list, new/edit routes, reviews, freezes and repeat/
    │   └── components/             Workspace shell, company picker, inbox and PWA registration
    ├── public/                     sw.js and app icons
    ├── scripts/                    Frontend port loading
    ├── tests/                      Node tests and browser scenarios
    ├── api-upstream.ts             Backend rewrite target
    ├── isolation.config.ts         Isolated test routing
    ├── next.config.ts              Next settings, headers and rewrites
    ├── eslint.config.mjs
    ├── postcss.config.mjs
    ├── tsconfig.json
    ├── .env.example                Frontend configuration template
    ├── package.json                Frontend dependencies and commands
    ├── package-lock.json
    └── README.md                   Additional frontend operating notes
```

## Environment Configuration

Start from the [backend template](backend/.env.example) and [frontend template](frontend/.env.example). Values prefixed with `NEXT_PUBLIC_` are browser-visible. Database URLs, signing secrets, OAuth credentials, VAPID private keys, and provider tokens belong on the backend.

| Backend settings | Purpose |
| --- | --- |
| `DATABASE_URL`, `JWT_SECRET` | Runtime PostgreSQL connection and private session signing secret of at least 32 characters. Both are needed for normal startup. |
| `DATABASE_MIGRATION_URL`, `NEON_EXPECTED_HOST` | Optional separate migration connection and the exact expected Neon hostname. Maintenance commands require the expected direct host. The runtime also checks the host when this variable is set. |
| `PORT`, `CORS_ORIGINS`, `ALLOW_VERCEL_PREVIEWS`, `REQUEST_BODY_LIMIT` | Listen port (default 5010), additional comma-separated web origins, optional preview-origin allowance, and JSON/form body parser limit (default `1mb`). Photos use a separate multipart limit. |
| `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REDIRECT_URI`, `GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY`, `GOOGLE_DRIVE_SETUP_USER_ID` | Optional Drive connection. The callback must be HTTPS at `/api/google-drive/callback`. Use a base64-encoded 32-byte encryption key shared by API instances and the designated Admin's user ID. |
| `REPORT_PHOTO_ORIGIN` | First-party origin serving the report photo route. Deployed PDF links need a reachable HTTPS origin. Local loopback HTTP is accepted. |
| `TMS_DISABLE_WHATSAPP`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_GRAPH_API_TOKEN`, `WHATSAPP_GRAPH_API_VERSION` | Outbound disable switch, channel, webhook verification, and Meta API settings. The development template disables outbound WhatsApp. |
| `WHATSAPP_TEAM_USER_IDS`, `WHATSAPP_TASK_ASSIGNMENT_LANGUAGE` | Eligible team sender IDs, and the language for the `_tms_task_assignment` template used by the notification test path. Regular Employee assignment notices use the fixed English `new_task_assigned` template. |
| `WHATSAPP_TASK_NOTIFICATION_TEST_MODE`, `WHATSAPP_TASK_NOTIFICATION_TEST_SUPERVISOR` | Optional development-only notification testing. This mode involves a provider messaging window and is separate from the network-isolated tests. |
| `WEB_PUSH_PUBLIC_KEY`, `WEB_PUSH_PRIVATE_KEY`, `WEB_PUSH_SUBJECT`, `WEB_PUSH_WORKER_ENABLED` | Matching VAPID keys, a `mailto:` contact, and the delivery worker switch. Set the switch to `true` on a persistent process intended to send push. |

| Frontend settings | Purpose |
| --- | --- |
| `NEXT_PUBLIC_API_BASE`, `NEXT_PUBLIC_API_URL` | Browser API base. The shared transport prefers the former. Both default to or are configured as `/api` for same-origin requests. |
| `TMS_API_UPSTREAM` | Server-side rewrite destination. Supply an HTTP(S) URL ending in `/api` for a separately hosted backend. Local fallback uses loopback and the port in `backend/.env`, or 5010. |
| `PORT`, `TMS_DEV_TUNNEL_HOST` | The launcher reads `PORT` from the process or `frontend/.env` before Next starts (default 3010). The optional tunnel hostname applies to development origins. |
| `NEXT_PUBLIC_GOOGLE_DRIVE_SETUP_USER_ID` | Shows the Drive setup action to the matching Admin in My Account. Use the same ID as the backend setup setting. |

## Local Development Setup

1. Use Node.js 24 and npm for the commands below. Each app has its own lockfile. The locked PDF.js package requires at least Node 22.13 on the Node 22 line. If Windows PowerShell blocks the `npm.ps1` launcher, use `npm.cmd` in place of `npm`.
2. From the repository root, install each package and prepare the local environment files.

   ```powershell
   npm --prefix backend ci
   npm --prefix frontend ci
   npm --prefix backend run dev:prepare
   ```

3. The preparation script creates `backend/.env` with a fresh signing secret and `frontend/.env.local` with the frontend template when the files are missing. It preserves existing files. Set the backend connection for the intended development database. For a fresh Neon target, follow [Database Setup and Migrations](#database-setup-and-migrations) before signing in.
4. Use a provisioned, active development account with a membership. The login screen has no public registration flow. Schema migrations alone do not create a first Admin. The bundled seed scripts are restricted to a particular development deployment. Other installations need an initial Admin provisioned by their operator.

## Running Frontend and Backend

From the root, open two PowerShell terminals. In the first, start the standalone API against the prepared development database.

```powershell
npm --prefix backend run start:dev
```

In the second, start the web app on loopback.

```powershell
npm --prefix frontend run dev:local
```

Open `http://127.0.0.1:3010/auth/login`. The default API health route is `http://127.0.0.1:5010/api/ems/health`. The frontend proxies `/api` to the backend. For an existing local PostgreSQL installation, the runtime accepts a complete loopback connection URL with an explicit port. The separate `backend` script `start:local` starts an **already initialized** cluster in `backend/.local/postgres` and a watching API. It requires a `127.0.0.1` connection and a non-superuser login.

## Database Setup and Migrations

The active chain starts at `1795055400036-CreateTmsBaseline.ts`. Later migrations add shop attribution, task history changes, Drive evidence, daily and hierarchical reporting, temporary workers, recurring tasks, rescheduling, and notification delivery. `backend/archive/migrations/` preserves the earlier history. The migration CLI registers the active files explicitly. The API never applies them automatically. [Active migrations](backend/src/database/migration) · [CLI implementation](backend/src/database/neon-cli.ts)

For a Neon development target, configure the runtime role and a direct migration connection for the same database. Maintenance falls back to `DATABASE_URL` when `DATABASE_MIGRATION_URL` is empty. A pooled endpoint cannot serve as the migration target. If using different runtime and maintenance hostnames, supply the matching `NEON_EXPECTED_HOST` in each command's environment. Hosted runtime checks verify TLS, database identity, and a non-superuser login.

```powershell
npm --prefix backend run db:config
npm --prefix backend run db:check
npm --prefix backend run migration:status
```

`db:config` validates runtime configuration without connecting. The other two commands connect to the configured targets. For a fresh baseline, the target needs an empty `public` schema and the migration login needs permission to create objects there. Apply migrations **only after explicit authorization for that target**, then inspect the ledger and schema fingerprint.

```powershell
npm --prefix backend run migration:run
npm --prefix backend run migration:verify
```

The CLI stops on a populated schema with an unrecognized ledger. `db:review` inspects schema and privileges read-only. The shipped maintenance CLI targets Neon. A loopback runtime needs a schema provisioned separately. The `seed` and `seed:staff` fixtures have development-target and credential checks (`TMS_DEV_ADMIN_PASSWORD` and `TMS_STAFF_INITIAL_PASSWORD`, respectively).

## Testing

| Check | Command from the repository root | Scope |
| --- | --- | --- |
| Backend unit tests | `npm --prefix backend test -- --runInBand` | Jest specs under `backend/src`, including task rules, access scope, report generation, webhook handling, and provider mocks. |
| Database setup checks | `npm --prefix backend run test:setup` | Configuration and baseline source checks with a network-blocking preload. |
| HTTP smoke test | `npm --prefix backend run test:e2e` | Nest and Supertest health-route test. |
| Disposable integration run | `npm --prefix backend run test:integration` | Starts a fresh temporary PostgreSQL cluster for the web-auth integration harness. Requires support for the bundled PostgreSQL binaries. Additional workflow-specific harnesses live in `backend/test/`. |
| Frontend lint | `npm --prefix frontend run lint` | ESLint for the frontend. The separate backend `lint` script includes `--fix` and can rewrite files. |

Frontend tests use Node directly. For example, run these three offline suites from the root.

```powershell
Set-Location frontend
node --test tests/task-repeat.test.mjs tests/freeze-requests.test.mjs tests/pwa.test.mjs
Set-Location ..
```

Other frontend suites cover session handling, hierarchy, inboxes, rosters, and task presentation. Files ending in `.browser.mjs` exercise browser workflows such as forwarding, freeze decisions, dashboard navigation, and PWA behavior. Each script defines its own local server, browser, and fixture prerequisites. Keep live messages and production data out of these runs. [Frontend tests](frontend/tests) · [Backend integration harnesses](backend/test)

## Deployment Overview

The repository contains separate frontend and backend packages. Build each from the root with its own dependencies installed.

```powershell
npm --prefix backend run build
npm --prefix frontend run build
```

- **Frontend.** Serve the Next.js production build with `npm --prefix frontend start` or a compatible Next.js host. Set `TMS_API_UPSTREAM` for a separate API and configure public frontend values at build time. Serve the app over HTTPS for installed-app, camera, push, and Drive callback workflows.
- **Persistent API.** `npm --prefix backend run start:prod` runs the compiled `dist/src/main.js`, including recurrence and reschedule startup. Supply runtime credentials and the migrated database. Nest's build copies the PDF fonts into the compiled output.
- **Vercel API option.** The checked-in function reuses an initialized Nest app and rewrites `/api/:path*` to that handler. The function has a configured 60-second limit. The deployment file defines no cron triggers. Reliable recurrence, freeze reactivation, and continuous push delivery require a persistent process. Use the worker switch on the process intended to deliver push. [Vercel configuration](backend/vercel.json) · [Next.js configuration](frontend/next.config.ts)

Infrastructure provisioning, the first production account, live provider approvals, and the actual deployed hosts are outside the checked-in deployment configuration.

## Important Business Rules

| When testing or operating TMS | Expected result |
| --- | --- |
| A shared user switches companies | The active company changes. Employee profile, department scope, roster, and accessible work are evaluated for that membership. |
| A Supervisor forwards one of several assignments | The reference stays the same. Progress ownership changes on the handed-off assignment, and the other assignees continue independently. |
| A worker, collector, and reviewer appear on one update | These are distinct responsibilities. The temporary worker did the work, the authenticated collector supplied the evidence, and the review events identify who made each decision. |
| An Employee saves Done and then submits the day | Done is an assignment outcome. The daily receipt publishes evidence. Supervisor and Admin reviews are separate decisions. |
| A date rolls over | Daily submissions, recurrence dates, report periods, and freeze release use the India calendar. A selected monthly date can collapse onto the same month-end as another selection. |
| A user reads an alert or retries an action | Reading acknowledges the notice. A matching retry on a keyed submission returns the recorded result. Neither action constitutes a new review or an extension approval. |
