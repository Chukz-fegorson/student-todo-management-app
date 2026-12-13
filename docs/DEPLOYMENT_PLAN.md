# StudyFlow — Live Deployment Plan

**Version:** v3 consolidated build
**Last updated:** 2026-12-13
**Goal:** take the local StudyFlow build live (public URL, real users) with the least risky path first.

---

## 0. DEPLOYED STATE (what is live now)

The app is **live** on Vercel, with the backend also on Vercel and the database
on Neon Postgres. Nothing else needs to be created.

| Piece | Where | URL / ID |
|---|---|---|
| Frontend (SPA) | Vercel project `student-todo-management-app` | https://student-todo-management-app.vercel.app |
| Backend (Express) | Vercel project `studyflow-api` | https://studyflow-api-sigma.vercel.app |
| Database | Neon Postgres via Vercel Marketplace (resource `studyflow-db`) | `ep-wandering-forest-bjdb9ueo-pooler.c-3.eu-west-2.aws.neon.tech` |
| Production branch | `v3` (both projects) | — |
| Health check | `GET https://studyflow-api-sigma.vercel.app/health` | `{"ok":true}` |

**Key wiring:**
- Frontend env `VITE_API_URL = https://studyflow-api-sigma.vercel.app` (build-time).
- Backend env `DATABASE_URL` is injected by the Neon Marketplace connection.
- Backend `NODE_ENV=production`, `CORS_ORIGINS` and `APP_BASE_URL` set to the
  frontend URL.

**Access the live database from this machine:**
```powershell
.\scripts\db-cloud.ps1                      # interactive psql on the live DB
.\scripts\db-cloud.ps1 -c "SELECT ...;"     # one query
.\scripts\db-cloud.ps1 -Dump                # dump to studyflow-cloud-dump.sql
```
It reads `server\.env.production.local`, created by
`vercel env pull .env.production.local --environment production`.

**Merge live data into the LOCAL database (periodic sync):**
```powershell
.\scripts\sync-cloud-to-local.ps1              # merge live -> local now
.\scripts\sync-cloud-to-local.ps1 -DryRun      # show live row counts only
.\scripts\sync-cloud-to-local.ps1 -Register    # install hourly Windows task
.\scripts\sync-cloud-to-local.ps1 -Unregister  # remove the task
```
The sync is an **upsert by primary key**: live rows are inserted or updated,
and any local-only rows are left untouched. So your local Postgres becomes
"live data + whatever you added locally". A Windows Scheduled Task named
`StudyFlow Sync Live DB to Local` runs it hourly.

> Note: this intentionally **does not** truncate. It never deletes local rows.
> If you ever want a clean mirror instead, run a manual truncate first.

**Redeploy after changes:**
```powershell
# frontend
vercel link --yes --project student-todo-management-app; vercel --prod --yes --archive=tgz
# backend
cd server; vercel --prod --yes --archive=tgz
```

**Notes / caveats of the Vercel-hosted backend:**
- `server/index.js` now exports the app and runs schema bootstrap **once per
  instance, serialized by a Postgres advisory lock** to avoid cold-start races.
- Fluid compute is used; expect occasional cold starts.
- The 12 MB JSON body limit is fine for current features (media are URLs).

The sections below are the original plan (Render-based Option A) kept for
reference. The deployed reality is the Vercel+Neon variant described here and in
`docs/RENDER_DEPLOY.md` is superseded.

---

## 1. What we are deploying

| Piece | What it is | Deploy profile |
|---|---|---|
| **Frontend** | React 19 + Vite SPA, builds to `dist/` | Static files + SPA rewrite |
| **Backend** | Express 5 monolith (`server/`), CommonJS | Long-running Node web service |
| **Database** | PostgreSQL, `sf_*` tables auto-created on boot | Managed PostgreSQL |
| **Auth** | JWT + bcrypt, role-based | Env secrets |
| **Payments / AI** | Optional Paystack + OpenAI-compatible | Env secrets (can stay off) |

### Facts that shape the plan

- The frontend reads its API base from **`VITE_API_URL` at build time** (`src/lib/api.js`, `src/pages/AdminDashboard.jsx`). It is **not** a runtime setting — it must be set before `vite build`.
- The backend **auto-bootstraps the schema on startup** (`start()` → `bootstrapSchema()`), so a fresh managed database becomes usable on first boot.
- `server/db.js` enables SSL automatically when `NODE_ENV=production` (`rejectUnauthorized: false`), so most managed Postgres URLs work with no code change.
- Backend reads `PORT` from the environment and already exposes `GET /` and `GET /health`.
- CORS allows `CORS_ORIGINS` plus `localhost`/`127.0.0.1` only. The deployed frontend origin **must** be added.
- Media is stored as **URLs in JSONB** (`media_urls`); there are no server-side file uploads. JSON body limit is 12 mb.
- No websockets and no router library (state-based navigation), so hosting the frontend as static files is simple.
- Windows-only local tooling (`.tools/pgsql`, `.data/pgdata`, `Start-StudyFlow.cmd`, portable Node/Postgres) **does not exist on a host** and must be replaced by managed services.

---

## 2. Target architecture

```text
        Browser
           |
   +-------+------------------------------+
   |                                      |
   v                                      v
[ Vercel: static SPA ]  --HTTPS-->  [ Node web service: Express API ]
 app.vercel.app                      api.example.com
                                           |
                                           v
                                   [ Managed PostgreSQL ]
                                   (daily backups, SSL)
```

Two deployables: a static frontend and a Node API, plus a managed database.

---

## 3. Recommended path — Option A (frontend on Vercel, backend on a Node host)

This matches your own `MASTER_PLAN.md` "Level 1" infrastructure and is the lowest-risk route to live.

- **Frontend:** Vercel (already set up on this machine).
- **Backend:** Render, Railway, or Fly.io (one small always-on Node service, root dir `server/`).
- **Database:** Neon, Supabase, or Render/Railway Postgres, in a region as close to Nigeria as the provider allows (usually EU).

### Step 1 — Create the managed database
A Render Blueprint is committed at `render.yaml`. It creates a Render Postgres
(`studyflow-db`, persistent `0.5c-1g` plan, `frankfurt` region, pgbouncer pool)
and wires its connection string into the backend automatically as
`DATABASE_URL`. Render's **free** Postgres is deleted after 30 days, so the
blueprint uses a paid plan for a real pilot.

To deploy the blueprint:
1. Render Dashboard → **New → Blueprint** → connect the GitHub repo.
2. Pick the **v3** branch. Render reads `render.yaml` and creates both the
   web service and the database.
3. When prompted (`sync: false` values), fill in the secret env vars listed in
   Step 4.

The connection string is managed by Render; you do not paste it by hand.

#### Data migration: not needed for the current data
The local database currently holds **only seeded test data** (7,809 users,
3,700 tasks, 370 schools, all created in one batch from `@studyflow.com`
addresses). Do **not** migrate it. The cloud database starts empty and the
backend auto-creates all `sf_*` tables on first boot (`start()` →
`bootstrapSchema()`), so you register real accounts on the live app.

If later you ever hold **real** school data locally and want to move it up, use
`pg_dump` locally and `psql` against the Render external connection string:
```powershell
.\.tools\pgsql\bin\pg_dump.exe -h localhost -U studyflow -d studyflow --no-owner --no-acl -f studyflow.sql
# then restore to the Render external database URL (from the Render dashboard)
```
(`pg_dump` output is plain SQL; verify no plaintext secrets are included.)

### Step 2 — Prepare the backend for the host
No architecture change is required. The backend already:
- reads `PORT` and `DATABASE_URL` from env,
- enables SSL in production,
- creates its tables on boot.

Optional but recommended before going live:
- Commit the uncommitted work (`server/index.js`, `server/commerceFeed.js`, `server/paystack.js`).
- Add a `start` script check: hosts run `npm install && npm start` inside `server/`.
- If the host needs a bind address, confirm `app.listen(port)` defaults to `0.0.0.0` (Express does).

### Step 3 — Deploy the backend
1. New Web Service → connect GitHub repo `Chukz-fegorson/student-todo-management-app`, branch `v3`.
2. **Root directory:** `server`
3. **Build command:** `npm install`
4. **Start command:** `npm start`
5. **Health check path:** `/health`

### Step 4 — Set backend environment variables (host dashboard)

| Variable | Value |
|---|---|
| `NODE_ENV` | `production` |
| `PORT` | provided by host (usually automatic) |
| `DATABASE_URL` | managed Postgres connection string |
| `JWT_SECRET` | long random secret (new, not the local one) |
| `APP_BASE_URL` | `https://<your-frontend-domain>` |
| `CORS_ORIGINS` | `https://<your-frontend-domain>` (comma-separated if multiple) |
| `SCHOOL_SIGNUP_KEY` | strong new value (replace `school-test-2026`) |
| `STATE_SIGNUP_KEY` | strong new value |
| `FEDERAL_SIGNUP_KEY` | strong new value |
| `ADMIN_EMAIL` | first admin email |
| `ADMIN_PASSWORD` | strong admin password |
| `AUTH_DEBUG_RESET` | `false` |
| `RESET_PASSWORD_TOKEN_TTL_MINUTES` | `30` |
| Optional: `PAYMENT_PROVIDER_MODE` / `PAYSTACK_*` | only if enabling online checkout |
| Optional: `AI_PROVIDER_MODE` / `AI_*` | only if enabling AI summaries |

> ⚠️ Never commit these. `server/.env` is git-ignored; set values only in the host dashboard.

### Step 5 — Deploy the frontend to Vercel
1. In Vercel, **Add New → Project → Import** the same GitHub repo.
2. **Root Directory:** repository root (the `StudyFlow` folder). Vercel detects Vite.
3. **Framework preset:** Vite
4. **Build command:** `npm run build` (→ `vite build`)
5. **Output directory:** `dist`
6. Add a `vercel.json` at the repo root for SPA deep links:

```json
{
  "rewrites": [{ "source": "/(.*)", "destination": "/index.html" }]
}
```

7. **Environment Variables (set before first build):**

| Variable | Value |
|---|---|
| `VITE_API_URL` | `https://<your-backend-url>` |

8. Deploy, then copy the production URL (e.g. `https://studyflow.vercel.app`).
9. Go back to the backend host and set `CORS_ORIGINS` / `APP_BASE_URL` to that URL, then redeploy the backend.

### Step 6 — First-run verification
1. `GET https://<backend>/health` → `{ "ok": true }`.
2. Open the Vercel URL; register a student; log in.
3. Register privileged roles with the new signup keys.
4. Confirm the admin bootstrap account exists and can log in.
5. Create a task → submit with a learning summary → grade it.
6. Check browser devtools: no CORS errors, API calls go to the backend URL.

### Step 7 — Go fully live
- Add a **custom domain** (e.g. `app.studyflow.ng`) in Vercel, and a subdomain for the API on the backend host. TLS is automatic on both.
- Rebuild the frontend with `VITE_API_URL` set to the final API domain.
- Add uptime monitoring (UptimeRobot) on `/health`.
- Add error tracking (Sentry) — optional but recommended.

---

## 4. Alternative — Option B (everything on Vercel)

One platform, but requires adapting the backend to serverless. Only choose this if you specifically want a single vendor.

**Shape:** static SPA (as above) + an `api/` serverless function that wraps the Express app + Vercel Postgres (Neon-backed).

**Required changes:**
1. Refactor `server/index.js` so the Express app is **exported** and `app.listen()` only runs when not on Vercel (e.g. `if (require.main === module)`).
2. Add `api/index.js` that imports the app and exports a handler.
3. Move schema bootstrap out of the request path into a one-off migration/seed script (cold starts must not recreate tables repeatedly).
4. Point `DATABASE_URL` at a **pooled** Postgres connection (serverless opens many connections; pooled/bouncer endpoint is required).
5. Move `server/`'s dependencies up so Vercel can install them, and rewrite imports to be Vercel-compatible.
6. Replace `bcryptjs` only if needed (pure-JS, so it's fine on serverless).

**Caveats:** cold starts, 12 mb JSON body vs serverless request limits, no long-running jobs, and connection-pool pressure. Fine for a pilot/demo; a long-running Node host (Option A) is better for real schools and fee traffic.

---

## 5. Environment variable reference

| Variable | Frontend/Backend | Required | Notes |
|---|---|---|---|
| `VITE_API_URL` | Frontend | Yes | Build-time. Must be set before building. |
| `NODE_ENV` | Backend | Yes | `production` enables DB SSL. |
| `PORT` | Backend | Auto | Read from host. |
| `DATABASE_URL` | Backend | Yes | Managed Postgres, SSL. |
| `JWT_SECRET` | Backend | Yes | New long random value. |
| `APP_BASE_URL` | Backend | Yes | Frontend origin. |
| `CORS_ORIGINS` | Backend | Yes | Frontend origin(s). |
| `SCHOOL_/STATE_/FEDERAL_SIGNUP_KEY` | Backend | Yes | Replace test keys. |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Backend | Yes (first boot) | Bootstrap platform admin. |
| `AUTH_DEBUG_RESET` | Backend | Yes | Must be `false`. |
| `PAYSTACK_*` / `PAYMENT_PROVIDER_MODE` | Backend | Optional | Online checkout. |
| `AI_*` | Backend | Optional | AI summaries/transcription. |

---

## 6. Post-deploy hardening checklist

Your `MASTER_PLAN.md` already lists these gaps. Before real schools join:

- [ ] Rotate **all** signup keys and `JWT_SECRET` off the local test values.
- [ ] Confirm `AUTH_DEBUG_RESET=false` in production.
- [ ] Add rate limiting on auth and mutation routes (env placeholders already exist: `AUTH_RATE_WINDOW_MS`, `AUTH_RATE_MAX_ATTEMPTS`).
- [ ] Add `helmet` and an input-validation layer.
- [ ] Replace create-on-boot schema with **migrations** before the schema stabilises.
- [ ] Turn on managed Postgres **daily backups** and test one restore.
- [ ] Enable 2FA for the admin account (Vercel account too).
- [ ] Decide file-upload strategy (currently URL-only `media_urls`); add Blob/S3 if schools need uploads.
- [ ] Privacy policy / terms and consent flows for minors (NDPA) before onboarding parents/students at scale.

---

## 7. Cost estimate (pilot, Level 1)

| Item | Typical cost |
|---|---|
| Vercel (Hobby/Pro) | ₦0 – ~₦35k/mo |
| Node web service (Render/Railway/Fly) | ~₦10k – ₦40k/mo |
| Managed Postgres (small) | ~₦10k – ₦45k/mo |
| Domain | ~₦15k/yr |
| **Total** | **≈ ₦30k – ₦90k/mo ($20–$60)** |

(Same range your `MASTER_PLAN.md` estimates.)

---

## 8. Order of operations (TL;DR)

1. Create managed Postgres → get `DATABASE_URL`.
2. Deploy backend (`server/`) to a Node host → set env vars → confirm `/health`.
3. Deploy frontend to Vercel with `VITE_API_URL` → get the app URL.
4. Set `CORS_ORIGINS`/`APP_BASE_URL` on the backend to the app URL → redeploy backend.
5. Smoke-test the full journey, then add custom domains and monitoring.

---

## 9. Rollback

- Frontend: Vercel keeps every deployment; "Promote to production" an earlier build.
- Backend: redeploy the previous Git commit/tag on the host.
- Database: restore from the managed provider's backup/snapshot.
- Keep both deployables pinned to git tag `v3` (or a `deploy/prod` branch) rather than `main` while stabilising.
