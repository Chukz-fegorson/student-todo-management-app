# Admin Page Implementation Plan

**Status:** Phase 1 in execution  
**Last updated:** 2026-12-12  
**Branch:** `v3`

---

## 1. Purpose

Add a platform operator role (`admin`) so the product owner can:
- Create and revoke signup keys for school/state/federal registration
- Suspend or reactivate users
- View a platform-wide audit log

This removes the need to edit `server/.env` and restart the server to change signup keys.

---

## 2. Decisions made

| Decision | Choice | Rationale |
|---|---|---|
| First admin creation | Env-based bootstrap (`ADMIN_EMAIL`, `ADMIN_PASSWORD` in `.env`) | Simplest for local and pilot; one-off CLI script is cleaner for production later |
| Existing `.env` signup keys | Keep as fallback | Prevents locking out existing keys during transition |
| Key scoping | State keys tied to a specific state; school keys optionally tied to a school | More realistic for ministry and school onboarding |
| School approval | Schools go live immediately (no approval gate yet) | Faster pilot; approval gate can be added in Phase 2 |
| Admin count/levels | Single super-admin level for Phase 1 | Permission levels can be added later if staff grows |
| Build scope | Phase 1 first, then review | Keeps the change focused and testable |

---

## 3. Phase 1 scope

### Database

New columns on `sf_users`:
- `status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended'))`
- `suspended_reason TEXT`

Extend `role` CHECK constraint to include `'admin'`.

New table `sf_signup_keys`:
- `id UUID PRIMARY KEY`
- `role TEXT NOT NULL CHECK (role IN ('school', 'state', 'federal'))`
- `key_hash TEXT NOT NULL UNIQUE`
- `key_label TEXT`
- `state_name TEXT` (for state-scoped keys)
- `school_id UUID REFERENCES sf_schools(id) ON DELETE SET NULL` (optional school scope)
- `expires_at TIMESTAMPTZ`
- `max_uses INTEGER`
- `use_count INTEGER NOT NULL DEFAULT 0`
- `revoked_at TIMESTAMPTZ`
- `created_by_user_id UUID REFERENCES sf_users(id) ON DELETE SET NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`

New table `sf_signup_key_uses`:
- `id UUID PRIMARY KEY`
- `signup_key_id UUID NOT NULL REFERENCES sf_signup_keys(id) ON DELETE CASCADE`
- `used_by_user_id UUID NOT NULL REFERENCES sf_users(id) ON DELETE CASCADE`
- `used_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- `request_ip TEXT`

### Backend

- Add `ROLE.ADMIN = "admin"`.
- First-admin bootstrap: at startup, if a user with `ADMIN_EMAIL` exists, ensure their role is `admin` and password matches hash. If not, create one.
- Update `validatePrivilegedSignupKey` to check DB keys first, then fall back to `.env` keys.
- Update `auth` middleware to reject suspended users.
- Create `server/adminRoutes.js` with endpoints guarded by `requireRole([ROLE.ADMIN])`:
  - `GET /admin/me` — confirm admin session
  - `GET /admin/signup-keys` — list keys with use counts
  - `POST /admin/signup-keys` — create a key (returns plaintext once)
  - `PATCH /admin/signup-keys/:id/revoke` — revoke a key
  - `GET /admin/signup-key-uses` — usage history
  - `GET /admin/users` — search/filter users
  - `PATCH /admin/users/:id/status` — suspend or reactivate
  - `GET /admin/audit-events` — platform-wide audit log
- Wire `adminRoutes.js` into `index.js`.
- Audit-log every admin write action.

### Frontend

- Add `admin` role labels and routing in `src/App.jsx`.
- Create `src/pages/AdminDashboard.jsx` with sidebar navigation:
  - Dashboard overview
  - Signup keys (create, list, revoke, view uses)
  - Users (search, suspend, reactivate)
  - Audit events (platform-wide)
- Create supporting components under `src/components/admin/`.

### Tests

- Backend tests for key validation:
  - valid key allows registration
  - revoked key rejected
  - expired key rejected
  - exhausted key rejected
  - wrong role rejected
  - wrong scope rejected
- Backend tests for admin route access:
  - admin can access
  - non-admin rejected
  - suspended user cannot log in

---

## 4. Phase 2 scope (completed)

- ✅ User management: search/filter, role change, password reset trigger
- ✅ School management: list, suspend/reactivate, reassign owner
- ✅ Platform-wide audit viewer with filters and CSV export
- ⏳ Merge duplicate schools — deferred until after pilot feedback
- ⏳ Admin-only dashboard metrics — deferred to Phase 3

---

## 5. Phase 3+ scope

- Platform health and config read-only dashboard
- Fees and revenue oversight
- Feature flags for marketplace, community, AI
- Compliance tools: data export, delete requests, moderation queue

---

## 6. Risks and safeguards

- **Admin takeover:** rate-limit admin login, audit every action, plan for 2FA in production.
- **Self-lockout:** prevent the last admin from suspending themselves.
- **Existing keys:** keep `.env` fallback during transition.
- **Schema change:** role CHECK constraint needs migration; backup local DB first.
- **Reversibility:** suspend instead of delete. Deletion goes through a compliance flow.

---

## 7. Implementation notes

- Follow the existing route-module pattern: `server/adminRoutes.js` exported and mounted in `server/index.js`.
- Reuse the existing `sf_audit_events` table and audit writer.
- Reuse `requireRole`, `auth`, `normalizeText`, `normalizeEmail`, `makeId`, `nowIso` from `index.js`.
- Add `.env.example` entries:
  ```text
  ADMIN_EMAIL=
  ADMIN_PASSWORD=
  ```
- Do not commit `ADMIN_PASSWORD` to Git. `server/.env` is git-ignored.
