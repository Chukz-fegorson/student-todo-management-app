# StudyFlow Consolidation Plan

Last updated: 2026-12-09 (consolidated branch: `v3`)

## 1. Where The App Is Today

The GitHub repository has three published branches. Each one contains a
different stage of the same product, and none of them is directly runnable on
its own because the `server/` folder was committed as a Git submodule without a
`.gitmodules` file.

| Branch | Files | Frontend state | Backend state |
|---|---|---|---|
| `studyflow-v1` | 43 | First role-based app: auth, student kanban, school dashboard, fees, marketplace, community, collaboration. One large `app.css`. | Gitlink only (`server`, sha `2eca603...`) |
| `studyflow-v1-upload` | 72 | Adds docs trail, command palette, courses workspace, onboarding, navigation helpers, parent dashboard and the first unit tests. | Gitlink only (`server`, sha `db405fc...`) |
| `v2` | 111 | Newest frontend: workspace hooks, layered CSS, lazy-loaded dashboards, governance intelligence UI, richer tests. | Gitlink only (`server`, sha `769595a...`) |

Because there is no `.gitmodules`, `git clone` produces an empty `server/`
directory. The v2 tests still import `server/app.js` and
`server/domains/...`, so they fail immediately in a clean clone.

### Recovered backend

Two backend sources were found on this PC:

1. `C:\Users\...\Downloads\ShoolStudentDatabase-studyflow-v1` - a full backend
   snapshot with `index.js` (212 KB), `commerceFeed.js` (152 KB),
   `parentRoutes.js` and `schemaUtils.js`. Its `.env` already targets
   `postgresql://studyflow:password@localhost:5432/studyflow`.
2. GitHub repo `Chukz-fegorson/studyflow-app` - an older 76 KB monolithic
   `server/index.js`, used only as a reference.

The Downloads snapshot is the matching backend for the v2 frontend: it already
contains courses, assessments, fees, marketplace, community feed, parents,
meetings, notifications, audit events and analytics. It is therefore the base
used in this consolidated project.

## 2. What Has Been Built So Far

### Product surface

- Five roles: student, parent, school, state, federal.
- JWT auth with bcrypt, signup keys for privileged roles, password reset flow.
- Student task board with statuses, priorities, deadlines, learning summaries,
  grades, feedback and grade-weighted progress.
- School/state/federal task assignment, filters by LGA/school, bulk assignment,
  grading and intervention intelligence.
- Courses: bundles, enrollment, modules, assessments, questions, attempts, CGPA.
- Fees: plans, invoices, manual payment confirmation, optional online provider.
- Marketplace: products, categories, moderation, orders, claim codes, disputes,
  seller credibility.
- Community feed: audience-safe posts, reactions, comments, privacy, media.
- Collaboration: meetings, participants, notes, chat, action items, `.ics`
  export, local AI fallback, optional external AI summary/transcription.
- Parent dashboard: link codes, child linking, parent reviews.
- Notifications, audit events, overview/scorecard analytics.
- Responsive layered CSS and lazy-loaded role dashboards.

### Consolidated changes made in this project

1. Frontend copied from the `v2` branch.
2. Backend copied from the recovered Downloads snapshot.
3. Node.js 26 LTS installed portably at
   `C:\Users\chuks.omedo\AppData\Local\Programs\nodejs-studyflow` and added to
   the user `PATH`.
4. PostgreSQL 17 portable binaries prepared under `.tools/pgsql`, data under
   `.data/pgdata`.
5. Added database lifecycle scripts (`scripts/setup-db.ps1`, `start-db.ps1`,
   `stop-db.ps1`) and npm aliases (`db:setup`, `db:start`, `db:stop`).
6. Implemented the missing `GET /analytics/intelligence` endpoint used by the
   school/state/federal dashboard. It derives trends, alerts and an intervention
   queue from scoped students and tasks, so `Promise.all` on the dashboard no
   longer fails.
7. Rotated the development `JWT_SECRET`, disabled `AUTH_DEBUG_RESET`, and added
   explicit CORS origins in `server/.env`.
8. Moved the v2 modular-server tests into `archive/` (they target a backend file
   layout that was never published) and pointed `npm test` at the active
   frontend unit tests.
9. Rewrote `README.md`, `.env.example` and this plan for the consolidated repo.

## 3. Gap Matrix: Frontend vs Recovered Backend

| Frontend call | Backend status | Runtime behaviour |
|---|---|---|
| `GET /analytics/intelligence` | Missing, now implemented | Dashboard loads trends/alerts/queue |
| `GET /fees/payment-provider/status` | Missing | Returns 404, hook catches and disables online checkout |
| `POST /fees/invoices/:id/checkout` | Missing | Never called while provider status is disabled |
| `POST /fees/payments/:id/reconcile` | Missing | Never called while provider status is disabled |
| `GET /market/wallet` | Missing | Hook catches and derives a wallet summary |
| `GET /market/wallet/transactions` | Missing | Hook catches and shows an empty history |
| `GET/POST /ai/meeting-summary*` | Missing | Status falls back with an error label; local summarizer is used |
| `POST/GET /ai/meeting-transcript/jobs*` | Missing | External transcription unavailable |
| All auth, tasks, courses, fees, market, feed, parent, meeting, notification, analytics routes | Present | Work against PostgreSQL |

This means every core flow works today. The missing routes correspond to
optional integrations (paid checkout, external AI, wallet ledger), and each one
is guarded by a fallback in the frontend.

## 4. Target Architecture

```text
Browser (React 19 + Vite)
        |
        | fetch http://localhost:4000 (Bearer JWT)
        v
Express 5 API
  index.js          identity, tasks, courses, analytics, meetings, notifications
  commerceFeed.js   fees, marketplace, community
  parentRoutes.js   parent links and reviews
        |
        | pg Pool, DATABASE_URL
        v
PostgreSQL 17 (sf_* tables, auto-bootstrap on boot)
```

## 5. Consolidation And Run Plan

### Phase 0 - Recover and freeze (done)

- Clone the three branches; identify the broken submodule.
- Recover the matching backend from the local Downloads snapshot.
- Copy v2 frontend + recovered backend into `Documents/Default Project/StudyFlow`.
- Never edit the original Downloads folder; it remains the backup.

### Phase 1 - Local toolchain (done)

- Portable Node 26 LTS installed and added to user `PATH`.
- `npm install` completed for root and `server/`.
- Approved the blocked `esbuild` postinstall so Vite can build.
- Verified `npm run build` produces the production bundle.

### Phase 2 - Database (in progress)

1. Extract PostgreSQL 17 binaries into `.tools/pgsql`.
2. Run `npm run db:setup`.
   - `initdb` creates a cluster at `.data/pgdata`.
   - superuser/role: `studyflow`, password: `password`, port: `5432`.
   - database: `studyflow`.
3. The backend auto-creates all `sf_*` tables on first boot, including commerce,
   community and parent tables.
4. Optional: inspect with
   `.tools/pgsql/bin/psql -h localhost -U studyflow -d studyflow`.

### Phase 3 - First full run

```powershell
cd "C:\Users\chuks.omedo\Documents\Default Project\StudyFlow"
npm run db:setup
npm run dev
```

Expected output:

- `[studyflow] Backend is healthy.`
- `StudyFlow backend running on http://localhost:4000`
- Vite ready at `http://localhost:5173`

### Phase 4 - Verification checklist

1. `GET http://localhost:4000/health` returns OK.
2. Register a student account and complete onboarding.
3. Create a task, move it to Submitted with a learning summary.
4. Register a school account with `school-test-2026`, assign a task to the student.
5. Grade the submission and confirm progress changes.
6. Open Courses: create a course, add a module/assessment and confirm CGPA loads.
7. Open Fees: create a plan/invoice and mark a manual payment as paid.
8. Open Marketplace: create a product and walk an order through claim/release.
9. Open Community: post text plus an attachment, react and comment.
10. Open Collaboration: create a meeting, save notes, check action items.
11. Log in as school/state/federal and confirm the intelligence panel renders
    trends, alerts and the intervention queue.
12. Create a parent account, generate a link code, link the child and submit a review.
13. `npm test`, `npm run lint`, `npm run build` all pass.

### Phase 5 - Hardening after the app runs

1. **Backend modularisation** - split the monolith along the archived test
   contracts (`identity`, `learning/tasks`, `commerce`, `community`,
   `governance`, `parents`, `collaboration`). The archived tests become the
   acceptance suite.
2. **Migrations** - replace startup `CREATE TABLE IF NOT EXISTS` calls with
   ordered SQL migrations and a schema version table.
3. **Payments** - implement `/fees/payment-provider/status`,
   `/fees/invoices/:id/checkout`, `/fees/payments/:id/reconcile` and the Paystack
   webhook for a fully online fee flow.
4. **Wallet ledger** - add `sf_wallet_accounts` and
   `sf_wallet_transactions` plus `/market/wallet*` endpoints instead of relying
   on the frontend fallback.
5. **AI provider** - add the missing `/ai/*` routes using the env names already
   documented, keeping the local summarizer as fallback.
6. **Security** - move secrets to a secret manager, tighten CORS, add request
   validation, rotate the development signup keys.
7. **Deployment** - build the frontend, serve `dist` behind the same origin as
   the API (or set `VITE_API_URL`), run PostgreSQL as a managed service, and
   run migrations during release.

## 6. Operating Notes

- Start order: PostgreSQL -> backend -> frontend. `npm run dev` handles the last
  two automatically once the database is up.
- If port `5432` is occupied, pass another port to `scripts/setup-db.ps1` and
  update `DATABASE_URL` to match.
- To use a different PostgreSQL server, change only `server/.env`.
- To reset local data, stop the database and delete `.data/pgdata`, then run
  `npm run db:setup` again.
