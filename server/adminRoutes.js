/**
 * Admin platform routes.
 *
 * Provides signup-key management, user suspension and platform-wide audit
 * access for the `admin` role.
 */

function generateSecureKey(length = 32) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = require("crypto").randomBytes(length);
  let result = "";
  for (let i = 0; i < length; i += 1) {
    result += chars[bytes[i] % chars.length];
  }
  return result;
}

function hashSignupKey(key) {
  return require("crypto").createHash("sha256").update(key).digest("hex");
}

function mapSignupKey(row) {
  return {
    id: row.id,
    role: row.role,
    label: row.key_label || "",
    stateName: row.state_name || null,
    schoolId: row.school_id || null,
    expiresAt: row.expires_at || null,
    maxUses: row.max_uses,
    useCount: row.use_count,
    revokedAt: row.revoked_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function registerAdminRoutes({
  app,
  pool,
  auth,
  requireRole,
  ROLE,
  asyncRoute,
  normalizeText,
  normalizeOptionalText,
  makeId,
  nowIso,
  requestIp,
  safeAudit,
  hashResetToken,
  RESET_PASSWORD_TOKEN_TTL_MINUTES,
  APP_BASE_URL,
}) {
  // GET /admin/me - quick self-check that the caller is an admin.
  app.get(
    "/admin/me",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      return res.json({
        id: req.user.id,
        name: req.user.name,
        email: req.user.email,
        role: req.user.role,
      });
    })
  );

  // GET /admin/signup-keys - list signup keys with usage counts.
  app.get(
    "/admin/signup-keys",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      const roleFilter = normalizeOptionalText(req.query.role);
      const params = [];
      const clauses = ["1=1"];

      if (roleFilter) {
        params.push(roleFilter.toLowerCase());
        clauses.push(`role = $${params.length}`);
      }

      const result = await pool.query(
        `
          SELECT *,
            (SELECT COUNT(*) FROM sf_signup_key_uses WHERE signup_key_id = k.id) AS computed_uses
          FROM sf_signup_keys k
          WHERE ${clauses.join(" AND ")}
          ORDER BY k.created_at DESC
          LIMIT 1000
        `,
        params
      );

      return res.json(result.rows.map(mapSignupKey));
    })
  );

  // POST /admin/signup-keys - create a new signup key.
  app.post(
    "/admin/signup-keys",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      const role = normalizeOptionalText(req.body.role)?.toLowerCase();
      if (!["school", "state", "federal"].includes(role)) {
        return res.status(400).json({ error: "Role must be school, state or federal" });
      }

      const label = normalizeOptionalText(req.body.label);
      const stateName = normalizeOptionalText(req.body.stateName);
      const schoolId = normalizeOptionalText(req.body.schoolId);
      const expiresAt = normalizeOptionalText(req.body.expiresAt) || null;
      const maxUses = Number(req.body.maxUses) || null;

      if (role === "state" && !stateName) {
        return res.status(400).json({ error: "State name is required for state keys" });
      }

      const plaintextKey = generateSecureKey(32);
      const keyHash = hashSignupKey(plaintextKey);
      const keyId = makeId();

      await pool.query(
        `
          INSERT INTO sf_signup_keys (
            id, role, key_hash, key_label, state_name, school_id,
            expires_at, max_uses, created_by_user_id, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        `,
        [
          keyId,
          role,
          keyHash,
          label,
          stateName,
          schoolId,
          expiresAt,
          maxUses,
          req.user.id,
          nowIso(),
          nowIso(),
        ]
      );

      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "admin.signup_key.create",
        entityType: "signup_key",
        entityId: keyId,
        summary: `Created ${role} signup key`,
        metadata: { label, stateName, schoolId, expiresAt, maxUses },
        requestMethod: req.method,
        requestPath: req.path,
        requestIp: requestIp(req),
      });

      return res.status(201).json({
        ...mapSignupKey({
          id: keyId,
          role,
          key_label: label,
          state_name: stateName,
          school_id: schoolId,
          expires_at: expiresAt,
          max_uses: maxUses,
          use_count: 0,
          revoked_at: null,
          created_at: nowIso(),
          updated_at: nowIso(),
        }),
        plaintextKey,
      });
    })
  );

  // PATCH /admin/signup-keys/:id/revoke - revoke a signup key.
  app.patch(
    "/admin/signup-keys/:id/revoke",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      const keyId = normalizeText(req.params.id);
      const result = await pool.query(
        `
          UPDATE sf_signup_keys
          SET revoked_at = $1, updated_at = $1
          WHERE id = $2
          RETURNING *
        `,
        [nowIso(), keyId]
      );

      if (!result.rows.length) {
        return res.status(404).json({ error: "Signup key not found" });
      }

      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "admin.signup_key.revoke",
        entityType: "signup_key",
        entityId: keyId,
        summary: `Revoked ${result.rows[0].role} signup key`,
        requestMethod: req.method,
        requestPath: req.path,
        requestIp: requestIp(req),
      });

      return res.json(mapSignupKey(result.rows[0]));
    })
  );

  // GET /admin/signup-key-uses - usage history.
  app.get(
    "/admin/signup-key-uses",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      const keyId = normalizeOptionalText(req.query.signupKeyId);
      const params = [];
      const clauses = ["1=1"];

      if (keyId) {
        params.push(keyId);
        clauses.push(`u.signup_key_id = $${params.length}`);
      }

      const result = await pool.query(
        `
          SELECT
            u.id,
            u.signup_key_id,
            k.role,
            k.key_label,
            u.used_by_user_id,
            usr.name AS used_by_name,
            usr.email AS used_by_email,
            u.used_at,
            u.request_ip
          FROM sf_signup_key_uses u
          JOIN sf_signup_keys k ON k.id = u.signup_key_id
          JOIN sf_users usr ON usr.id = u.used_by_user_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY u.used_at DESC
          LIMIT 1000
        `,
        params
      );

      return res.json(
        result.rows.map((row) => ({
          id: row.id,
          signupKeyId: row.signup_key_id,
          role: row.role,
          label: row.key_label || "",
          usedByUserId: row.used_by_user_id,
          usedByName: row.used_by_name,
          usedByEmail: row.used_by_email,
          usedAt: row.used_at,
          requestIp: row.request_ip,
        }))
      );
    })
  );

  // GET /admin/users - search and list users.
  app.get(
    "/admin/users",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      const query = normalizeOptionalText(req.query.query);
      const roleFilter = normalizeOptionalText(req.query.role);
      const statusFilter = normalizeOptionalText(req.query.status);
      const params = [];
      const clauses = ["1=1"];

      if (query) {
        params.push(`%${query.toLowerCase()}%`);
        clauses.push(
          `(LOWER(u.name) LIKE $${params.length} OR LOWER(u.email) LIKE $${params.length})`
        );
      }
      if (roleFilter) {
        params.push(roleFilter.toLowerCase());
        clauses.push(`u.role = $${params.length}`);
      }
      if (statusFilter) {
        params.push(statusFilter.toLowerCase());
        clauses.push(`u.status = $${params.length}`);
      }

      const result = await pool.query(
        `
          SELECT
            u.*,
            s.name AS school_name
          FROM sf_users u
          LEFT JOIN sf_schools s ON s.id = u.school_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY u.created_at DESC
          LIMIT 1000
        `,
        params
      );

      return res.json(
        result.rows.map((row) => ({
          id: row.id,
          name: row.name,
          email: row.email,
          role: row.role,
          status: row.status,
          suspendedReason: row.suspended_reason || "",
          schoolId: row.school_id || null,
          schoolName: row.school_name || null,
          stateName: row.state_name || null,
          lgaName: row.lga_name || null,
          isIdentityVerified: row.is_identity_verified,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }))
      );
    })
  );

  // PATCH /admin/users/:id/status - suspend or reactivate a user.
  app.patch(
    "/admin/users/:id/status",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      const userId = normalizeText(req.params.id);
      const status = normalizeOptionalText(req.body.status)?.toLowerCase();
      const reason = normalizeOptionalText(req.body.reason);

      if (!["active", "suspended"].includes(status)) {
        return res.status(400).json({ error: "Status must be active or suspended" });
      }

      // Prevent self-suspension of the last admin.
      if (status === "suspended" && userId === req.user.id) {
        return res.status(400).json({ error: "You cannot suspend yourself" });
      }

      const existing = await pool.query(
        "SELECT role, status FROM sf_users WHERE id = $1 LIMIT 1",
        [userId]
      );
      if (!existing.rows.length) {
        return res.status(404).json({ error: "User not found" });
      }

      const target = existing.rows[0];
      if (target.role === ROLE.ADMIN && status === "suspended") {
        // Count remaining active admins.
        const adminCount = await pool.query(
          "SELECT COUNT(*) FROM sf_users WHERE role = $1 AND status = $2 AND id <> $3",
          [ROLE.ADMIN, "active", userId]
        );
        if (Number(adminCount.rows[0].count) === 0) {
          return res
            .status(400)
            .json({ error: "Cannot suspend the last active admin" });
        }
      }

      const result = await pool.query(
        `
          UPDATE sf_users
          SET status = $1,
              suspended_reason = CASE WHEN $1 = 'suspended' THEN $2 ELSE NULL END,
              updated_at = $3
          WHERE id = $4
          RETURNING id, name, email, role, status, suspended_reason, updated_at
        `,
        [status, reason || null, nowIso(), userId]
      );

      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "admin.user.status_change",
        entityType: "user",
        entityId: userId,
        summary: `Changed user status to ${status}`,
        metadata: { previousStatus: target.status, newStatus: status, reason },
        requestMethod: req.method,
        requestPath: req.path,
        requestIp: requestIp(req),
      });

      return res.json(result.rows[0]);
    })
  );

  // GET /admin/audit-events - platform-wide audit log (JSON or CSV).
  app.get(
    "/admin/audit-events",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      const eventType = normalizeOptionalText(req.query.eventType);
      const status = normalizeOptionalText(req.query.status);
      const entityType = normalizeOptionalText(req.query.entityType);
      const actorId = normalizeOptionalText(req.query.actorId);
      const params = [];
      const clauses = ["1=1"];

      if (eventType) {
        params.push(eventType);
        clauses.push(`e.event_type = $${params.length}`);
      }
      if (status) {
        params.push(status);
        clauses.push(`e.status = $${params.length}`);
      }
      if (entityType) {
        params.push(entityType);
        clauses.push(`e.entity_type = $${params.length}`);
      }
      if (actorId) {
        params.push(actorId);
        clauses.push(`e.actor_user_id = $${params.length}`);
      }

      params.push(Number(req.query.limit) || 200);
      const result = await pool.query(
        `
          SELECT
            e.*,
            actor.name AS actor_name,
            actor.role AS actor_role_live
          FROM sf_audit_events e
          LEFT JOIN sf_users actor ON actor.id = e.actor_user_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY e.created_at DESC
          LIMIT $${params.length}
        `,
        params
      );

      const rows = result.rows.map((row) => ({
        id: row.id,
        actorUserId: row.actor_user_id || null,
        actorName: row.actor_name || null,
        actorRole: row.actor_role || row.actor_role_live || null,
        eventType: row.event_type,
        status: row.status,
        entityType: row.entity_type || null,
        entityId: row.entity_id || null,
        summary: row.summary || "",
        metadata:
          row.metadata && typeof row.metadata === "object" ? row.metadata : null,
        requestMethod: row.request_method || null,
        requestPath: row.request_path || null,
        requestIp: row.request_ip || null,
        createdAt: row.created_at,
      }));

      if (normalizeOptionalText(req.query.format) === "csv") {
        const columns = [
          "createdAt",
          "actorName",
          "actorRole",
          "eventType",
          "entityType",
          "entityId",
          "status",
          "summary",
          "requestMethod",
          "requestPath",
          "requestIp",
        ];
        function csvCell(value) {
          const text =
            value === null || value === undefined ? "" : String(value).replace(/"/g, '""');
          return `"${text}"`;
        }
        const header = columns.map((c) => csvCell(c)).join(",");
        const body = rows
          .map((row) => columns.map((c) => csvCell(row[c])).join(","))
          .join("\n");
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="studyflow-audit-${nowIso().slice(0, 10)}.csv"`
        );
        return res.send(`${header}\n${body}`);
      }

      return res.json(rows);
    })
  );

  // PATCH /admin/users/:id/role - change a user's role.
  app.patch(
    "/admin/users/:id/role",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      const userId = normalizeText(req.params.id);
      const newRole = normalizeOptionalText(req.body.role)?.toLowerCase();

      if (![ROLE.STUDENT, ROLE.PARENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL, ROLE.ADMIN].includes(newRole)) {
        return res.status(400).json({ error: "Invalid role" });
      }

      const existing = await pool.query(
        "SELECT role, status FROM sf_users WHERE id = $1 LIMIT 1",
        [userId]
      );
      if (!existing.rows.length) {
        return res.status(404).json({ error: "User not found" });
      }
      const target = existing.rows[0];
      const previousRole = target.role;

      if (previousRole === ROLE.ADMIN && newRole !== ROLE.ADMIN) {
        const adminCount = await pool.query(
          "SELECT COUNT(*) FROM sf_users WHERE role = $1 AND status = $2 AND id <> $3",
          [ROLE.ADMIN, "active", userId]
        );
        if (Number(adminCount.rows[0].count) === 0) {
          return res.status(400).json({ error: "Cannot remove the last active admin" });
        }
      }

      const result = await pool.query(
        `
          UPDATE sf_users
          SET role = $1, updated_at = $2
          WHERE id = $3
          RETURNING id, name, email, role, status, updated_at
        `,
        [newRole, nowIso(), userId]
      );

      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "admin.user.role_change",
        entityType: "user",
        entityId: userId,
        summary: `Changed user role from ${previousRole} to ${newRole}`,
        metadata: { previousRole, newRole },
        requestMethod: req.method,
        requestPath: req.path,
        requestIp: requestIp(req),
      });

      return res.json(result.rows[0]);
    })
  );

  // POST /admin/users/:id/reset-password - generate a reset link for a user.
  app.post(
    "/admin/users/:id/reset-password",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      const userId = normalizeText(req.params.id);
      const userResult = await pool.query(
        "SELECT id, email, role FROM sf_users WHERE id = $1 LIMIT 1",
        [userId]
      );
      if (!userResult.rows.length) {
        return res.status(404).json({ error: "User not found" });
      }
      const target = userResult.rows[0];

      const rawToken = require("crypto").randomBytes(32).toString("hex");
      const tokenHash = hashResetToken(rawToken);
      const expiresAt = new Date(
        Date.now() + RESET_PASSWORD_TOKEN_TTL_MINUTES * 60 * 1000
      ).toISOString();

      await pool.query(
        `
          UPDATE sf_password_resets
          SET used_at = $1
          WHERE user_id = $2
            AND used_at IS NULL
        `,
        [nowIso(), target.id]
      );

      await pool.query(
        `
          INSERT INTO sf_password_resets (
            id, user_id, token_hash, expires_at, requested_ip, requested_ua, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        `,
        [
          makeId(),
          target.id,
          tokenHash,
          expiresAt,
          requestIp(req),
          "admin-triggered",
          nowIso(),
        ]
      );

      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "admin.user.reset_password",
        entityType: "user",
        entityId: target.id,
        summary: "Admin generated password reset link",
        requestMethod: req.method,
        requestPath: req.path,
        requestIp: requestIp(req),
      });

      return res.json({
        ok: true,
        resetLink: `${APP_BASE_URL}/?resetToken=${rawToken}`,
        expiresAt,
      });
    })
  );

  // GET /admin/schools - list schools with counts.
  app.get(
    "/admin/schools",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      const query = normalizeOptionalText(req.query.query);
      const statusFilter = normalizeOptionalText(req.query.status);
      const stateFilter = normalizeOptionalText(req.query.state);
      const params = [];
      const clauses = ["1=1"];

      if (query) {
        params.push(`%${query.toLowerCase()}%`);
        clauses.push(`LOWER(s.name) LIKE $${params.length}`);
      }
      if (statusFilter) {
        params.push(statusFilter.toLowerCase());
        clauses.push(`s.status = $${params.length}`);
      }
      if (stateFilter) {
        params.push(stateFilter.toLowerCase());
        clauses.push(`LOWER(s.state_name) = $${params.length}`);
      }

      const result = await pool.query(
        `
          SELECT
            s.*,
            owner.name AS owner_name,
            owner.email AS owner_email,
            (SELECT COUNT(*) FROM sf_users WHERE school_id = s.id AND role = 'student') AS student_count,
            (SELECT COUNT(*) FROM sf_users WHERE school_id = s.id AND role = 'school') AS staff_count,
            (SELECT COUNT(*) FROM sf_tasks WHERE school_id = s.id) AS task_count
          FROM sf_schools s
          LEFT JOIN sf_users owner ON owner.id = s.owner_user_id
          WHERE ${clauses.join(" AND ")}
          ORDER BY s.created_at DESC
          LIMIT 1000
        `,
        params
      );

      return res.json(
        result.rows.map((row) => ({
          id: row.id,
          name: row.name,
          stateName: row.state_name,
          lgaName: row.lga_name,
          status: row.status,
          suspendedReason: row.suspended_reason || "",
          ownerUserId: row.owner_user_id || null,
          ownerName: row.owner_name || null,
          ownerEmail: row.owner_email || null,
          studentCount: Number(row.student_count),
          staffCount: Number(row.staff_count),
          taskCount: Number(row.task_count),
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }))
      );
    })
  );

  // PATCH /admin/schools/:id/status - suspend or reactivate a school.
  app.patch(
    "/admin/schools/:id/status",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      const schoolId = normalizeText(req.params.id);
      const status = normalizeOptionalText(req.body.status)?.toLowerCase();
      const reason = normalizeOptionalText(req.body.reason);

      if (!["active", "suspended"].includes(status)) {
        return res.status(400).json({ error: "Status must be active or suspended" });
      }

      const existing = await pool.query(
        "SELECT status, name FROM sf_schools WHERE id = $1 LIMIT 1",
        [schoolId]
      );
      if (!existing.rows.length) {
        return res.status(404).json({ error: "School not found" });
      }
      const previousStatus = existing.rows[0].status;

      const result = await pool.query(
        `
          UPDATE sf_schools
          SET status = $1,
              suspended_reason = CASE WHEN $1 = 'suspended' THEN $2 ELSE NULL END,
              updated_at = $3
          WHERE id = $4
          RETURNING *
        `,
        [status, reason || null, nowIso(), schoolId]
      );

      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "admin.school.status_change",
        entityType: "school",
        entityId: schoolId,
        summary: `Changed school status to ${status}`,
        metadata: { previousStatus, newStatus: status, reason },
        requestMethod: req.method,
        requestPath: req.path,
        requestIp: requestIp(req),
      });

      return res.json(result.rows[0]);
    })
  );

  // PATCH /admin/schools/:id/owner - reassign school owner.
  app.patch(
    "/admin/schools/:id/owner",
    auth,
    requireRole([ROLE.ADMIN]),
    asyncRoute(async (req, res) => {
      const schoolId = normalizeText(req.params.id);
      const ownerId = normalizeOptionalText(req.body.ownerId);

      if (!ownerId) {
        return res.status(400).json({ error: "ownerId is required" });
      }

      const ownerResult = await pool.query(
        "SELECT id, role FROM sf_users WHERE id = $1 LIMIT 1",
        [ownerId]
      );
      if (!ownerResult.rows.length) {
        return res.status(404).json({ error: "Owner user not found" });
      }
      if (ownerResult.rows[0].role !== ROLE.SCHOOL) {
        return res.status(400).json({ error: "Owner must have school role" });
      }

      const existing = await pool.query(
        "SELECT owner_user_id, name FROM sf_schools WHERE id = $1 LIMIT 1",
        [schoolId]
      );
      if (!existing.rows.length) {
        return res.status(404).json({ error: "School not found" });
      }
      const previousOwnerId = existing.rows[0].owner_user_id;

      const result = await pool.query(
        `
          UPDATE sf_schools
          SET owner_user_id = $1, updated_at = $2
          WHERE id = $3
          RETURNING *
        `,
        [ownerId, nowIso(), schoolId]
      );

      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "admin.school.owner_change",
        entityType: "school",
        entityId: schoolId,
        summary: "Reassigned school owner",
        metadata: { previousOwnerId, newOwnerId: ownerId },
        requestMethod: req.method,
        requestPath: req.path,
        requestIp: requestIp(req),
      });

      return res.json(result.rows[0]);
    })
  );
}

module.exports = {
  registerAdminRoutes,
  generateSecureKey,
  hashSignupKey,
};
