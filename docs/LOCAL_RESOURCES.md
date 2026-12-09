# StudyFlow Local Resources

Everything needed to use StudyFlow on this PC.

## Open the app

| Resource | Value |
|---|---|
| Frontend | http://localhost:5173 |
| Backend API | http://localhost:4000 |
| Backend health | http://localhost:4000/health |
| Project folder | `C:\Users\chuks.omedo\Documents\Default Project\StudyFlow` |
| Start everything | double-click `Start-StudyFlow.cmd` |
| Stop everything | double-click `Stop-StudyFlow.cmd` |

`Start-StudyFlow.cmd` starts PostgreSQL if needed, starts the backend, waits for
health, starts Vite, and opens the browser. If the app is already running it
just opens http://localhost:5173.

## Database

| Resource | Value |
|---|---|
| Engine | PostgreSQL 17.7 (portable, project-local) |
| Host / port | `localhost:5432` |
| Database | `studyflow` |
| User / password | `studyflow` / `password` |
| Connection URL | `postgresql://studyflow:password@localhost:5432/studyflow` |
| Data folder | `.data\pgdata` |
| Server log | `.data\pgdata\server.log` |
| psql | `.tools\pgsql\bin\psql.exe` |
| Start DB only | `npm run db:start` |
| Stop DB only | `npm run db:stop` |
| Re-run schema bootstrap | `npm run db:setup` |

Inspect the database:

```powershell
cd "C:\Users\chuks.omedo\Documents\Default Project\StudyFlow"
$env:PGPASSWORD="password"
.\.tools\pgsql\bin\psql.exe -h localhost -U studyflow -d studyflow
```

The backend creates all `sf_*` tables automatically on startup. Current schema:
34 tables.

## Accounts and keys

The database is currently empty, so register fresh accounts.

| Role | Registration requirement |
|---|---|
| Student | Must select a school (register a school account first) |
| Parent | Relationship, state, LGA, address; link child by code |
| School | School name, state, LGA + signup key `school-test-2026` |
| State | State + signup key `state-test-2026` |
| Federal | Signup key `federal-test-2026` |

These keys are in `server/.env` and should be changed before sharing the app.

## Configuration

| File | Purpose |
|---|---|
| `server/.env` | Port, database URL, JWT secret, signup keys, CORS |
| `server/.env.example` | Template with optional AI/Paystack settings |
| `.env.example` | Frontend `VITE_API_URL` template |

`server/.env` is git-ignored and contains the local secrets.

## Commands

Run from the project folder:

```powershell
npm run dev           # DB + backend + frontend
npm run backend       # backend only (port 4000)
npm run backend:watch # backend with auto-restart
npm run frontend      # frontend only (port 5173)
npm run db:start      # start PostgreSQL
npm run db:stop       # stop PostgreSQL
npm run build         # production build into dist/
npm test              # 17 frontend unit tests
npm run lint          # eslint
```

## Installed local tools

| Tool | Path |
|---|---|
| Node.js 26.14.0 | `C:\Users\chuks.omedo\AppData\Local\Programs\nodejs-studyflow` |
| npm 11.21.3 | bundled with Node |
| Git 2.56.1 | `C:\Users\chuks.omedo\AppData\Local\Programs\Git-StudyFlow` |
| PostgreSQL 17.7 | `StudyFlow\.tools\pgsql` |
| 7-Zip | `C:\Program Files\7-Zip\7z.exe` |

The Node folder was added to the user `PATH`.

## Git state

| Resource | Value |
|---|---|
| Branch | `v3` |
| Latest commit | `951e67b` |
| Remote | `https://github.com/Chukz-fegorson/student-todo-management-app.git` |
| Status | committed locally, not pushed (network restriction) |
| Transfer bundle | `C:\Users\chuks.omedo\Documents\Default Project\StudyFlow-v3.bundle` |
| Push instructions | `docs/PUSH_INSTRUCTIONS.md` |

## Documentation

| File | Contents |
|---|---|
| `README.md` | Setup and feature overview |
| `docs/CONSOLIDATION_PLAN.md` | Branch history, gap analysis, run plan |
| `docs/PUSH_INSTRUCTIONS.md` | Off-network push steps |
| `docs/V1_TO_V2.md` | v1 to v2 architecture comparison |
| `CHANGELOG.md` | Release notes |

## Notes

- The UI may take 20-70 seconds on the very first page load after a fresh
  start because antivirus scans Vite's modules. Later loads are fast.
- Optional integrations not present in the recovered backend: external AI
  summaries/transcription, Paystack checkout, and marketplace wallet ledger.
  The frontend falls back safely for each.
- To reset the database: stop everything, delete `.data\pgdata`, then run
  `npm run db:setup`.
