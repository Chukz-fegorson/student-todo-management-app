# StudyFlow — Deploy the Backend on Render

This is the hands-on checklist for the backend half of the deployment. The
frontend is already on Vercel; the backend and its Postgres go on Render using
the committed `render.yaml` Blueprint.

---

## 1. Create or sign in to Render

1. Go to <https://render.com> and **Sign in** (GitHub login is easiest).
2. Authorize Render to read the GitHub repo
   `Chukz-fegorson/student-todo-management-app`.

## 2. Create the Blueprint

1. Render Dashboard → **New → Blueprint**.
2. Select the repo `Chukz-fegorson/student-todo-management-app`.
3. Branch: **`v3`**.
4. Render reads `render.yaml` and shows what it will create:
   - Web service **`studyflow-api`** (Node, `server/` root, health check `/health`)
   - Postgres **`studyflow-db`** (`0.5c-1g`, frankfurt, pgbouncer)
5. **Apply**.

## 3. Fill in the secret env vars when prompted

`render.yaml` marks these `sync: false`, so Render asks for them at apply time.
Use the generated values below (or create your own). **Keep these private.**

| Key | Value |
|---|---|
| `SCHOOL_SIGNUP_KEY` | `school-EY4-GWTDWSHDN7RL` |
| `STATE_SIGNUP_KEY` | `state-Kn6AFwaYbEaQB0fP` |
| `FEDERAL_SIGNUP_KEY` | `federal-R9LGqMwl0OnxFGzQ` |
| `ADMIN_EMAIL` | your real admin email |
| `ADMIN_PASSWORD` | `3kujneH4_3-t0JPbz1yAFt1R` (change if you like) |
| `APP_BASE_URL` | `https://student-todo-management-app.vercel.app` |
| `CORS_ORIGINS` | `https://student-todo-management-app.vercel.app` |

`JWT_SECRET` is **auto-generated** by Render. `DATABASE_URL` is wired from the
database automatically. `NODE_ENV`, `AUTH_DEBUG_RESET=false` and the reset TTL
are already set in the blueprint.

> If you get a custom domain later (e.g. `studyflow.ng`), update
> `APP_BASE_URL` and `CORS_ORIGINS` to include it, then redeploy.

## 4. Wait for the first deploy

Render builds (`npm install` in `server/`) and starts (`npm start`). When it is
live, the service URL is:

```text
https://studyflow-api.onrender.com
```

Confirm health:

```text
https://studyflow-api.onrender.com/health   ->   {"ok":true}
```

The backend auto-creates all `sf_*` tables on first boot, so the database
starts empty and ready.

## 5. Point the frontend at the backend

Once the API URL is known, set it on Vercel and redeploy the frontend:

```powershell
cd "C:\Users\chuks.omedo\Documents\Default Project\StudyFlow"
vercel env add VITE_API_URL production
# paste: https://studyflow-api.onrender.com
vercel --prod --yes --archive=tgz
```

`VITE_API_URL` is a **build-time** value, so the frontend must be rebuilt after
setting it.

## 6. Verify end-to-end

1. Open <https://student-todo-management-app.vercel.app>.
2. Register a student (register a school account first, using
   `SCHOOL_SIGNUP_KEY`).
3. Log in, create a task, submit a learning summary, grade it.
4. Watch for CORS errors in the browser console — there should be none.
5. Confirm the admin bootstrap account (`ADMIN_EMAIL`) can log in.

## 7. After it works

- Add **daily backups**: Render Postgres has automated backups on paid plans —
  confirm they are on, and test one restore.
- Set up **UptimeRobot** on `https://studyflow-api.onrender.com/health`.
- Consider a custom domain for both the app and the API, then update
  `APP_BASE_URL` / `CORS_ORIGINS` / `VITE_API_URL` and redeploy both.

---

## Notes

- **Local development is unchanged.** `server/.env` keeps
  `DATABASE_URL=postgresql://studyflow:password@localhost:5432/studyflow`.
  Production uses the Render database via the blueprint.
- **Do not migrate the current local data.** It is seeded test data (thousands
  of `@studyflow.com` accounts created in one batch). The live app starts fresh.
- **Node version:** the backend is plain CommonJS and runs on Render's default
  Node. If you ever pin it, set `NODE_VERSION` or add an `engines` field.
