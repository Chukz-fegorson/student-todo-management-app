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
    getPushPublicKey,
    makeId,
    mapNotification,
    normalizeOptionalText,
    normalizeText,
    nowIso,
    pool,
    requestIp,
    requireRole,
    sendPushNotification,
  } = deps;
  /* eslint-enable no-unused-vars */

  app.get(
    "/notifications/vapid-public-key",
    asyncRoute(async (_req, res) => {
      const publicKey = typeof getPushPublicKey === "function" ? getPushPublicKey() : null;
      return res.json({ publicKey, pushEnabled: Boolean(publicKey) });
    })
  );

  app.post(
    "/notifications/push-subscribe",
    auth,
    requireRole([ROLE.STUDENT, ROLE.PARENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const endpoint = normalizeText(req.body.endpoint);
      const p256dh = normalizeText(req.body.keys?.p256dh || req.body.p256dh);
      const auth = normalizeText(req.body.keys?.auth || req.body.auth);
      const userAgent = normalizeText(req.body.userAgent || req.headers["user-agent"]);

      if (!endpoint || !p256dh || !auth) {
        return res.status(400).json({ error: "Push subscription details are required." });
      }

      const id = (typeof makeId === "function" ? makeId() : null) || require("crypto").randomUUID();
      const expiresAt = req.body.expirationTime
        ? new Date(Number(req.body.expirationTime)).toISOString()
        : null;

      await pool.query(
        `
          INSERT INTO sf_push_subscriptions (
            id, user_id, endpoint, p256dh, auth, user_agent, expires_at, created_at, updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
          ON CONFLICT (user_id, endpoint)
          DO UPDATE SET
            p256dh = EXCLUDED.p256dh,
            auth = EXCLUDED.auth,
            user_agent = EXCLUDED.user_agent,
            expires_at = EXCLUDED.expires_at,
            updated_at = EXCLUDED.updated_at
        `,
        [id, req.user.id, endpoint, p256dh, auth, userAgent, expiresAt, nowIso()]
      );

      return res.json({ ok: true });
    })
  );

  app.post(
    "/notifications/push-unsubscribe",
    auth,
    requireRole([ROLE.STUDENT, ROLE.PARENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const endpoint = normalizeText(req.body.endpoint);
      if (!endpoint) {
        return res.status(400).json({ error: "Endpoint is required." });
      }
      await pool.query(
        "DELETE FROM sf_push_subscriptions WHERE user_id = $1 AND endpoint = $2",
        [req.user.id, endpoint]
      );
      return res.json({ ok: true });
    })
  );

  app.post(
    "/notifications/push-test",
    auth,
    requireRole([ROLE.STUDENT, ROLE.PARENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      if (typeof sendPushNotification !== "function") {
        return res.status(503).json({ error: "Push notifications are not configured." });
      }
      const result = await sendPushNotification({
        pool,
        userId: req.user.id,
        title: normalizeText(req.body.title) || "StudyFlow",
        body: normalizeText(req.body.body) || "This is a test push notification.",
      });
      return res.json({ ok: true, result });
    })
  );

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
