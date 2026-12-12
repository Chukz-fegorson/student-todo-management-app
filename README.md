# StudyFlow

StudyFlow is a role-based student task and learning tracking app with five
roles:

- `student` - self-manages tasks, submits learning summaries, receives grades
- `parent` - links to a child and reviews progress
- `school` - manages students in its school, assigns tasks, reviews and grades
- `state` - manages schools/students within one state, grouped by LGA
- `federal` - manages across states and can operate like school/state

Consolidated branch: `v3` (the published `v1`, `v1-upload` and `v2` branches are
left untouched).

This repository is the consolidated, runnable build. It combines:

- the newest frontend (`v2` branch)
- the recovered backend from the local `ShoolStudentDatabase-studyflow-v1`
  snapshot (the `v2` backend was committed as a broken Git submodule)
- a restored `/analytics/intelligence` endpoint required by the governance UI

See `docs/CONSOLIDATION_PLAN.md` for the full history, gap analysis and plan.

## Core Features

- Student kanban board: `Todo`, `In Progress`, `Submitted`, `Graded`, `Done`
- Courses workspace with CGPA overview, modules, assessments and attempts
- Fees workspace with invoices, manual receipt confirmation and optional online checkout
- Community feed with role-safe posts, reactions, comments and media attachments
- Marketplace with products, orders, escrow-style claim codes, disputes and moderation
- Governance intelligence with trends, alerts and intervention queues
- Learning summary required for submitted tasks
- Grade + feedback workflow with grade-weighted progress
- Multi-student task assignment for governance roles
- Calendar export (`.ics`) with reminder alarms
- Browser deadline reminders
- Scoped access control by role (school, state, federal)
- Collaboration hub: meetings, notes, chat, action items and optional AI summaries
- Parent dashboard: link code, linked children and parent reviews
- Notifications, audit events and analytics scorecards

## Tech Stack

- Frontend: React 19 + Vite 7
- Backend: Express 5 + PostgreSQL (`pg`)
- Auth: JWT + bcrypt
- Styling: layered CSS (`tokens`, `base`, `layout`, `utilities`, feature files)

## Project Structure

```text
StudyFlow/
  src/                  React frontend (v2)
    pages/              role entrypoints
    components/         workspace UI
    hooks/              orchestration per workspace
    lib/                API client, helpers, constants
    styles/             layered CSS
  server/               Express backend
    index.js            core app: auth, tasks, courses, analytics, meetings
    commerceFeed.js     fees, marketplace, community feed
    parentRoutes.js     parent linking and reviews
    db.js               PostgreSQL pool
    schemaUtils.js      safe conditional index creation
    .env                local secrets (not committed)
  scripts/
    dev-runner.mjs      starts backend + frontend together
    setup-db.ps1        initializes and starts the local PostgreSQL cluster
    start-db.ps1        starts the local cluster
    stop-db.ps1         stops the local cluster
  tests/                frontend unit tests (run by `npm test`)
  archive/              v2 modular-server tests kept as specifications
  docs/                 product, release and consolidation documentation
  Student_Management_App.sql  optional manual schema reference
```

The backend also auto-creates all `sf_*` tables on startup, including the
commerce/community and parent tables, so the SQL file is only a reference.

## Prerequisites

Node.js 22+ is required (this machine uses a portable Node 26 install). If
`node -v` is not recognized in a new terminal, add the portable Node folder to
the user `PATH`:

```powershell
setx PATH "C:\Users\chuks.omedo\AppData\Local\Programs\nodejs-studyflow;%PATH%"
```

PostgreSQL is run from a portable copy inside `.tools/pgsql`, with its data
directory at `.data/pgdata`. Both folders are git-ignored.

## Quick Start

From `C:\Users\chuks.omedo\Documents\Default Project\StudyFlow`:

```powershell
# 1. Install dependencies (already done on this machine)
npm install
npm --prefix server install

# 2. Initialize/start the local database (first run creates the cluster)
npm run db:setup

# 3. Start backend + frontend together
npm run dev
```

Then open `http://localhost:5173`.

The dev runner checks `http://localhost:4000/health`, starts the backend if it
is not already running, then starts Vite.

### Other useful commands

```powershell
npm run backend        # backend only (port 4000)
npm run backend:watch  # backend with nodemon
npm run frontend       # frontend only (port 5173)
npm run db:start       # start PostgreSQL
npm run db:stop        # stop PostgreSQL
npm run build          # production frontend build
npm test               # frontend unit tests
npm run lint           # eslint
```

## Database

Local connection string (already set in `server/.env`):

```text
postgresql://studyflow:password@localhost:5432/studyflow
```

To point StudyFlow at a different PostgreSQL server, edit
`server/.env` and change `DATABASE_URL`. On startup the backend creates any
missing tables automatically.

Manual schema reference: `Student_Management_App.sql`.

## Creating accounts

Register a student through the app. Privileged roles need the signup keys in
`server/.env` (`SCHOOL_SIGNUP_KEY`, `STATE_SIGNUP_KEY`, `FEDERAL_SIGNUP_KEY`).
The current local development values are `school-test-2026`,
`state-test-2026` and `federal-test-2026`; change them before sharing the app.

## API Highlights

- `POST /auth/register`, `POST /auth/login`, `GET /me`
- `GET/POST /tasks`, `PUT/DELETE /tasks/:id`, `POST /tasks/:id/grade`
- `GET /courses`, `GET /courses/cgpa/me`, `/assessments/:id/...`
- `GET /fees/plans`, `/fees/invoices`, `/fees/payments/:id/confirm`
- `GET /market/products`, `/market/orders`, `/market/wallet` (wallet UI falls back if unavailable)
- `GET/POST /feed/posts`, comments, reactions, privacy
- `GET /parent/children`, `GET /parent/link-code`
- `GET /meetings`, `/action-items`, `/chat/messages`
- `GET /analytics/overview`, `/analytics/scorecard`, `/analytics/intelligence`
- `GET /notifications`, `GET /audit/events`
- Optional: `/ai/meeting-summary`, `/ai/meeting-transcript/jobs`

## Notes And Known Gaps

- AI meeting summaries/transcription use the local fallback unless an
  `openai_compatible` provider is configured in `server/.env`.
- Online fee checkout/reconciliation requires Paystack settings; without them
  the UI stays on manual receipt confirmation.
- Marketplace wallet endpoints are not present in the recovered backend; the
  frontend falls back to a derived wallet summary.
- The archived `v2` modular server tests under `archive/` describe a future
  domain-module refactor; the consolidated backend is monolithic and passes
  the active test suite.
- `server/.env` is git-ignored. Never commit real keys.

## Documentation

- `docs/CONSOLIDATION_PLAN.md` - what was recovered, merged and how to run it
- `docs/MASTER_PLAN.md` - consolidated product roadmap, business model and deployment levels
- `docs/ADMIN_PAGE_PLAN.md` - admin platform implementation plan
- `docs/PUSH_INSTRUCTIONS.md` - how to publish branch `v3` from this network
- `docs/V1_TO_V2.md` - v1 to v2 architecture comparison
- `docs/LOCAL_RESOURCES.md` - full local setup and resource sheet
- `CHANGELOG.md` - release notes
- `docs/00_PROJECT_TRAIL_OVERVIEW.md` ... `docs/06_PHASE0_EXECUTION_PLAN.md`
