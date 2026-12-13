/**
 * Notifications routes.
 */

function registerNotificationsRoutes(deps) {
  /* eslint-disable no-unused-vars */
  const {
    ROLE,
    app,
    asyncRoute,
    auth,
    mapNotification,
    normalizeOptionalText,
    normalizeText,
    nowIso,
    pool,
    requestIp,
    requireRole,
  } = deps;
  /* eslint-enable no-unused-vars */

  app.get(
  "/notifications",
  auth,
  requireRole([ROLE.STUDENT, ROLE.PARENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(300, Math.round(requestedLimit)))
      : 100;
    const onlyUnread =
      normalizeText(req.query.onlyUnread).toLowerCase() === "true" ||
      normalizeText(req.query.onlyUnread) === "1";

    const params = [req.user.id];
    const clauses = ["n.user_id = $1"];
    if (onlyUnread) clauses.push("n.is_read = FALSE");
    params.push(limit);

    const result = await pool.query(
      `
        SELECT
          n.*,
          actor.name AS actor_name
        FROM sf_notifications n
        LEFT JOIN sf_users actor ON actor.id = n.actor_user_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY n.created_at DESC
        LIMIT $2
      `,
      params
    );

    const unread = await pool.query(
      `
        SELECT COUNT(*)::int AS unread_count
        FROM sf_notifications
        WHERE user_id = $1
          AND is_read = FALSE
      `,
      [req.user.id]
    );

    return res.json({
      unreadCount: Number(unread.rows[0]?.unread_count || 0),
      notifications: result.rows.map(mapNotification),
    });
  })
);

  app.post(
  "/notifications/read-all",
  auth,
  requireRole([ROLE.STUDENT, ROLE.PARENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    await pool.query(
      `
        UPDATE sf_notifications
        SET
          is_read = TRUE,
          read_at = COALESCE(read_at, $1)
        WHERE user_id = $2
          AND is_read = FALSE
      `,
      [nowIso(), req.user.id]
    );
    return res.json({ ok: true });
  })
);

  app.post(
  "/notifications/:id/read",
  auth,
  requireRole([ROLE.STUDENT, ROLE.PARENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const id = normalizeText(req.params.id);
    if (!id) return res.status(400).json({ error: "Notification id is required" });

    const result = await pool.query(
      `
        UPDATE sf_notifications
        SET
          is_read = TRUE,
          read_at = COALESCE(read_at, $1)
        WHERE id = $2
          AND user_id = $3
        RETURNING *
      `,
      [nowIso(), id, req.user.id]
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Notification not found" });
    return res.json({ ok: true, notification: mapNotification(result.rows[0]) });
  })
);

  app.get(
  "/audit/events",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const params = [];
    const clauses = ["1=1"];
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(10, Math.min(500, Math.round(requestedLimit)))
      : 120;

    if (req.user.role === ROLE.STUDENT) {
      params.push(req.user.id);
      clauses.push(`e.actor_user_id = $${params.length}`);
    } else if (req.user.role === ROLE.SCHOOL) {
      if (!req.user.school_id) return res.json([]);
      params.push(req.user.school_id);
      clauses.push(`actor.school_id = $${params.length}`);
    } else if (req.user.role === ROLE.STATE) {
      if (!req.user.state_name) return res.json([]);
      params.push(req.user.state_name.toLowerCase());
      clauses.push(
        `LOWER(COALESCE(actor.state_name, actor_school.state_name, '')) = $${params.length}`
      );
    }

    const eventType = normalizeOptionalText(req.query.eventType);
    if (eventType) {
      params.push(eventType);
      clauses.push(`e.event_type = $${params.length}`);
    }

    const status = normalizeOptionalText(req.query.status);
    if (status) {
      params.push(status);
      clauses.push(`e.status = $${params.length}`);
    }

    params.push(limit);
    const result = await pool.query(
      `
        SELECT
          e.*,
          actor.name AS actor_name,
          actor.role AS actor_role_live
        FROM sf_audit_events e
        LEFT JOIN sf_users actor ON actor.id = e.actor_user_id
        LEFT JOIN sf_schools actor_school ON actor_school.id = actor.school_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY e.created_at DESC
        LIMIT $${params.length}
      `,
      params
    );

    return res.json(
      result.rows.map((row) => ({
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
      }))
    );
  })
);


}

module.exports = { registerNotificationsRoutes };
