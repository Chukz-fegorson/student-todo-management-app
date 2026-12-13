/**
 * Collaboration routes.
 */

function registerCollaborationRoutes(deps) {
  const {
    ROLE,
    app,
    asyncRoute,
    auth,
    buildMeetingCalendarIcs,
    crypto,
    deriveActionClientKey,
    fetchActionItemById,
    fetchActionItemsByUser,
    fetchMeetingById,
    fetchMeetingParticipants,
    isMeetingParticipant,
    JITSI_BASE_URL,
    listAccessibleUsers,
    listMeetingsForUser,
    makeId,
    mapActionItem,
    mapMeeting,
    mapMessage,
    mapUser,
    normalizeActionClientKey,
    normalizeIdArray,
    normalizeOptionalText,
    normalizeText,
    nowIso,
    parseOptionalDeadline,
    pool,
    requestIp,
    requireRole,
    safeAudit,
    safeNotify,
  } = deps;

  app.get(
  "/directory/users",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const users = await listAccessibleUsers(req.user, {
      query: req.query.q,
      includeSelf: true,
    });
    res.json(users.map(mapUser));
  })
);

  app.get(
  "/chat/messages",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const withUserId = normalizeOptionalText(req.query.withUserId);
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(500, Math.round(requestedLimit)))
      : 200;

    if (withUserId) {
      const recipients = await listAccessibleUsers(req.user, {
        ids: [withUserId],
        includeSelf: false,
      });
      if (!recipients.some((entry) => entry.id === withUserId)) {
        return res
          .status(403)
          .json({ error: "Chat target is outside your scope" });
      }

      await pool.query(
        `
          UPDATE sf_messages
          SET read_at = COALESCE(read_at, $1)
          WHERE sender_user_id = $2
            AND recipient_user_id = $3
            AND read_at IS NULL
        `,
        [nowIso(), withUserId, req.user.id]
      );

      const threadQuery = `
        SELECT
          m.*,
          sender.name AS sender_name,
          recipient.name AS recipient_name
        FROM sf_messages m
        JOIN sf_users sender ON sender.id = m.sender_user_id
        JOIN sf_users recipient ON recipient.id = m.recipient_user_id
        WHERE
          (m.sender_user_id = $1 AND m.recipient_user_id = $2)
          OR
          (m.sender_user_id = $2 AND m.recipient_user_id = $1)
        ORDER BY m.created_at DESC
        LIMIT $3
      `;
      const threadResult = await pool.query(threadQuery, [
        req.user.id,
        withUserId,
        limit,
      ]);

      return res.json(threadResult.rows.reverse().map(mapMessage));
    }

    const recentQuery = `
      SELECT
        m.*,
        sender.name AS sender_name,
        recipient.name AS recipient_name
      FROM sf_messages m
      JOIN sf_users sender ON sender.id = m.sender_user_id
      JOIN sf_users recipient ON recipient.id = m.recipient_user_id
      WHERE m.sender_user_id = $1 OR m.recipient_user_id = $1
      ORDER BY m.created_at DESC
      LIMIT $2
    `;
    const recentResult = await pool.query(recentQuery, [req.user.id, limit]);
    return res.json(recentResult.rows.map(mapMessage));
  })
);

  app.post(
  "/chat/messages",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const body = normalizeText(req.body.body);
    if (!body) return res.status(400).json({ error: "Message body is required" });
    if (body.length > 4000) {
      return res
        .status(400)
        .json({ error: "Message body must be 4000 characters or less" });
    }

    const singleRecipient = normalizeOptionalText(req.body.recipientId);
    const multipleRecipients = normalizeIdArray(req.body.recipientIds);
    let recipientIds = singleRecipient ? [singleRecipient] : [];
    recipientIds = [...recipientIds, ...multipleRecipients];
    recipientIds = Array.from(
      new Set(recipientIds.filter((id) => id && id !== req.user.id))
    );

    if (!recipientIds.length) {
      return res
        .status(400)
        .json({ error: "Provide at least one recipient user" });
    }

    const recipients = await listAccessibleUsers(req.user, {
      ids: recipientIds,
      includeSelf: false,
    });
    if (recipients.length !== recipientIds.length) {
      return res
        .status(403)
        .json({ error: "One or more recipients are outside your scope" });
    }

    const isBroadcast = recipientIds.length > 1;
    const insertedIds = [];

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const recipientId of recipientIds) {
        const messageId = makeId();
        insertedIds.push(messageId);
        await client.query(
          `
            INSERT INTO sf_messages (
              id,
              sender_user_id,
              recipient_user_id,
              body,
              is_broadcast,
              created_at
            )
            VALUES ($1, $2, $3, $4, $5, $6)
          `,
          [messageId, req.user.id, recipientId, body, isBroadcast, nowIso()]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const insertedQuery = `
      SELECT
        m.*,
        sender.name AS sender_name,
        recipient.name AS recipient_name
      FROM sf_messages m
      JOIN sf_users sender ON sender.id = m.sender_user_id
      JOIN sf_users recipient ON recipient.id = m.recipient_user_id
      WHERE m.id::text = ANY($1::text[])
      ORDER BY m.created_at ASC
    `;
    const insertedResult = await pool.query(insertedQuery, [insertedIds]);

    const preview =
      body.length > 160 ? `${body.slice(0, 157)}...` : body;
    safeNotify(recipientIds, {
      actorUserId: req.user.id,
      type: isBroadcast ? "broadcast_message" : "direct_message",
      title: isBroadcast
        ? `Broadcast from ${req.user.name}`
        : `New message from ${req.user.name}`,
      body: preview,
      entityType: "chat",
      entityId: insertedIds[0] || null,
    });

    return res.status(201).json(insertedResult.rows.map(mapMessage));
  })
);

  app.get(
  "/meetings",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const meetings = await listMeetingsForUser(req.user.id);
    const meetingIds = meetings.map((entry) => entry.id);
    const participantRows = await fetchMeetingParticipants(meetingIds);

    const participantsByMeeting = {};
    for (const row of participantRows) {
      if (!participantsByMeeting[row.meeting_id]) {
        participantsByMeeting[row.meeting_id] = [];
      }
      participantsByMeeting[row.meeting_id].push({
        ...mapUser(row),
        meetingRole: row.participant_role,
        joinedAt: row.joined_at || null,
      });
    }

    const payload = meetings.map((meeting) =>
      mapMeeting(meeting, participantsByMeeting[meeting.id] || [])
    );
    res.json(payload);
  })
);

  app.post(
  "/meetings",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const title = normalizeText(req.body.title);
    if (!title) return res.status(400).json({ error: "Meeting title is required" });

    const description = normalizeOptionalText(req.body.description);
    const scheduledFor = parseOptionalDeadline(req.body.scheduledFor);
    if (scheduledFor === "invalid") {
      return res.status(400).json({ error: "Invalid scheduled time format" });
    }
    if (!scheduledFor) {
      return res
        .status(400)
        .json({ error: "Meeting scheduled time is required" });
    }

    const durationCandidate = Number(req.body.durationMinutes);
    const durationMinutes = Number.isFinite(durationCandidate)
      ? Math.max(15, Math.min(480, Math.round(durationCandidate)))
      : 45;

    const requestedParticipantIds = normalizeIdArray(req.body.participantIds).filter(
      (id) => id !== req.user.id
    );
    const scopedParticipants = requestedParticipantIds.length
      ? await listAccessibleUsers(req.user, {
          ids: requestedParticipantIds,
          includeSelf: false,
        })
      : [];

    if (scopedParticipants.length !== requestedParticipantIds.length) {
      return res
        .status(403)
        .json({ error: "One or more meeting participants are outside your scope" });
    }

    const meetingId = makeId();
    const roomKey = `studyflow-${crypto.randomBytes(6).toString("hex")}`;
    const participantIds = [req.user.id, ...scopedParticipants.map((u) => u.id)];

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `
          INSERT INTO sf_meetings (
            id,
            room_key,
            title,
            description,
            host_user_id,
            scheduled_for,
            duration_minutes,
            created_at,
            updated_at
          )
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        `,
        [
          meetingId,
          roomKey,
          title,
          description,
          req.user.id,
          scheduledFor,
          durationMinutes,
          nowIso(),
          nowIso(),
        ]
      );

      for (const participantId of participantIds) {
        await client.query(
          `
            INSERT INTO sf_meeting_participants (
              meeting_id,
              user_id,
              role,
              created_at
            )
            VALUES ($1,$2,$3,$4)
            ON CONFLICT (meeting_id, user_id) DO NOTHING
          `,
          [
            meetingId,
            participantId,
            participantId === req.user.id ? "host" : "participant",
            nowIso(),
          ]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const meeting = await fetchMeetingById(meetingId);
    const participantRows = await fetchMeetingParticipants([meetingId]);
    const participants = participantRows.map((row) => ({
      ...mapUser(row),
      meetingRole: row.participant_role,
      joinedAt: row.joined_at || null,
    }));

    const participantNotifyIds = participantIds.filter((id) => id !== req.user.id);
    safeNotify(participantNotifyIds, {
      actorUserId: req.user.id,
      type: "meeting_created",
      title: `New meeting: ${title.slice(0, 120)}`,
      body: `${req.user.name} scheduled a meeting for ${scheduledFor}.`,
      entityType: "meeting",
      entityId: meetingId,
    });

    return res.status(201).json(mapMeeting(meeting, participants));
  })
);

  app.get(
  "/meetings/:id",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const meetingId = normalizeText(req.params.id);
    const meeting = await fetchMeetingById(meetingId);
    if (!meeting) return res.status(404).json({ error: "Meeting not found" });

    const allowed = await isMeetingParticipant(meetingId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ error: "Meeting is outside your scope" });
    }

    const participantRows = await fetchMeetingParticipants([meetingId]);
    const participants = participantRows.map((row) => ({
      ...mapUser(row),
      meetingRole: row.participant_role,
      joinedAt: row.joined_at || null,
    }));
    return res.json(mapMeeting(meeting, participants));
  })
);

  app.post(
  "/meetings/:id/join",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const meetingId = normalizeText(req.params.id);
    const meeting = await fetchMeetingById(meetingId);
    if (!meeting) return res.status(404).json({ error: "Meeting not found" });

    const allowed = await isMeetingParticipant(meetingId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ error: "Meeting is outside your scope" });
    }

    await pool.query(
      `
        UPDATE sf_meeting_participants
        SET joined_at = COALESCE(joined_at, $1)
        WHERE meeting_id = $2
          AND user_id = $3
      `,
      [nowIso(), meetingId, req.user.id]
    );

    return res.json({
      ok: true,
      joinUrl: `${JITSI_BASE_URL}/${encodeURIComponent(meeting.room_key)}`,
    });
  })
);

  app.put(
  "/meetings/:id/notes",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const meetingId = normalizeText(req.params.id);
    const meeting = await fetchMeetingById(meetingId);
    if (!meeting) return res.status(404).json({ error: "Meeting not found" });

    const allowed = await isMeetingParticipant(meetingId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ error: "Meeting is outside your scope" });
    }

    const transcript =
      typeof req.body.transcript === "string"
        ? req.body.transcript.trim()
        : "";

    const summary = req.body.summary;
    if (
      summary !== null &&
      summary !== undefined &&
      (typeof summary !== "object" || Array.isArray(summary))
    ) {
      return res.status(400).json({ error: "Summary must be an object or null" });
    }

    await pool.query(
      `
        INSERT INTO sf_meeting_notes (
          meeting_id,
          transcript,
          summary_json,
          updated_by_user_id,
          updated_at
        )
        VALUES ($1, $2, $3::jsonb, $4, $5)
        ON CONFLICT (meeting_id)
        DO UPDATE
        SET
          transcript = EXCLUDED.transcript,
          summary_json = EXCLUDED.summary_json,
          updated_by_user_id = EXCLUDED.updated_by_user_id,
          updated_at = EXCLUDED.updated_at
      `,
      [
        meetingId,
        transcript || null,
        summary ? JSON.stringify(summary) : null,
        req.user.id,
        nowIso(),
      ]
    );

    const updatedMeeting = await fetchMeetingById(meetingId);
    const participantRows = await fetchMeetingParticipants([meetingId]);
    const participants = participantRows.map((row) => ({
      ...mapUser(row),
      meetingRole: row.participant_role,
      joinedAt: row.joined_at || null,
    }));

    const participantNotifyIds = participants
      .map((entry) => entry.id)
      .filter((id) => id && id !== req.user.id);
    safeNotify(participantNotifyIds, {
      actorUserId: req.user.id,
      type: "meeting_report_updated",
      title: `Meeting report updated: ${updatedMeeting?.title || "Meeting"}`,
      body: `${req.user.name} updated transcript/summary for this meeting.`,
      entityType: "meeting",
      entityId: meetingId,
    });

    return res.json(mapMeeting(updatedMeeting, participants));
  })
);

  app.get(
  "/meetings/:id/calendar.ics",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const meetingId = normalizeText(req.params.id);
    const meeting = await fetchMeetingById(meetingId);
    if (!meeting) return res.status(404).json({ error: "Meeting not found" });

    const allowed = await isMeetingParticipant(meetingId, req.user.id);
    if (!allowed) {
      return res.status(403).json({ error: "Meeting is outside your scope" });
    }

    const calendar = buildMeetingCalendarIcs(meeting);
    if (!calendar) {
      return res.status(400).json({ error: "Meeting is missing a valid start time" });
    }

    const filename =
      (meeting.title || "studyflow-meeting")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "studyflow-meeting";

    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${filename}.ics"`
    );
    return res.send(calendar);
  })
);

  app.get(
  "/action-items",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const rows = await fetchActionItemsByUser(req.user.id, {
      meetingId: req.query.meetingId,
      status: req.query.status,
    });
    return res.json(rows.map(mapActionItem));
  })
);

  app.post(
  "/action-items",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const title = normalizeText(req.body.title);
    if (!title) return res.status(400).json({ error: "Title is required" });
    if (title.length > 240) {
      return res
        .status(400)
        .json({ error: "Title must be 240 characters or less" });
    }

    const details = normalizeOptionalText(req.body.details);
    const dueAt = parseOptionalDeadline(req.body.dueAt);
    if (dueAt === "invalid") {
      return res.status(400).json({ error: "Invalid due date format" });
    }

    const meetingId = normalizeOptionalText(req.body.meetingId);
    if (meetingId) {
      const allowed = await isMeetingParticipant(meetingId, req.user.id);
      if (!allowed) {
        return res.status(403).json({ error: "Meeting is outside your scope" });
      }
    }

    const status = normalizeText(req.body.status) === "Done" ? "Done" : "Todo";
    const now = nowIso();
    const rawClientKey = normalizeActionClientKey(req.body.clientKey);
    const clientKey =
      rawClientKey ||
      deriveActionClientKey({
        userId: req.user.id,
        meetingId,
        title,
        dueAt,
      });
    const itemId = makeId();

    const upsert = await pool.query(
      `
        INSERT INTO sf_action_items (
          id,
          user_id,
          meeting_id,
          client_key,
          title,
          details,
          due_at,
          status,
          created_at,
          updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT (user_id, client_key)
        DO UPDATE
        SET
          meeting_id = EXCLUDED.meeting_id,
          title = EXCLUDED.title,
          details = EXCLUDED.details,
          due_at = EXCLUDED.due_at,
          status = EXCLUDED.status,
          updated_at = EXCLUDED.updated_at
        RETURNING id
      `,
      [
        itemId,
        req.user.id,
        meetingId,
        clientKey,
        title,
        details,
        dueAt,
        status,
        now,
        now,
      ]
    );

    const created = await fetchActionItemById(upsert.rows[0].id);
    return res.status(201).json(mapActionItem(created));
  })
);

  app.post(
  "/action-items/bulk",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) {
      return res.status(400).json({ error: "At least one item is required" });
    }
    if (items.length > 100) {
      return res.status(400).json({ error: "Maximum 100 items per request" });
    }

    const meetingIds = normalizeIdArray(items.map((entry) => entry?.meetingId));
    for (const meetingId of meetingIds) {
      const allowed = await isMeetingParticipant(meetingId, req.user.id);
      if (!allowed) {
        return res
          .status(403)
          .json({ error: "One or more meetings are outside your scope" });
      }
    }

    const client = await pool.connect();
    const syncedIds = [];
    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const syncedMeetingIds = new Set();

    try {
      await client.query("BEGIN");
      for (const item of items) {
        const title = normalizeText(item?.title);
        if (!title) {
          skippedCount += 1;
          continue;
        }

        const details = normalizeOptionalText(item?.details);
        const dueAt = parseOptionalDeadline(item?.dueAt);
        if (dueAt === "invalid") {
          await client.query("ROLLBACK");
          safeAudit({
            actorUserId: req.user.id,
            actorRole: req.user.role,
            eventType: "action_items.bulk_sync",
            status: "failed",
            entityType: "meeting",
            entityId: meetingIds.length === 1 ? meetingIds[0] : null,
            summary: "Action item sync failed due to invalid due date format.",
            metadata: {
              requestedCount: items.length,
              meetingIds,
            },
            requestMethod: req.method,
            requestPath: req.originalUrl,
            requestIp: requestIp(req),
          });
          return res.status(400).json({ error: "Invalid due date format" });
        }

        const meetingId = normalizeOptionalText(item?.meetingId);
        if (meetingId) syncedMeetingIds.add(meetingId);
        const status = normalizeText(item?.status) === "Done" ? "Done" : "Todo";
        const now = nowIso();
        const rawClientKey = normalizeActionClientKey(item?.clientKey);
        const clientKey =
          rawClientKey ||
          deriveActionClientKey({
            userId: req.user.id,
            meetingId,
            title,
            dueAt,
          });
        const itemId = makeId();
        const upsertResult = await client.query(
          `
            INSERT INTO sf_action_items (
              id,
              user_id,
              meeting_id,
              client_key,
              title,
              details,
              due_at,
              status,
              created_at,
              updated_at
            )
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
            ON CONFLICT (user_id, client_key)
            DO UPDATE
            SET
              meeting_id = EXCLUDED.meeting_id,
              title = EXCLUDED.title,
              details = EXCLUDED.details,
              due_at = EXCLUDED.due_at,
              status = EXCLUDED.status,
              updated_at = EXCLUDED.updated_at
            RETURNING id, (xmax = 0) AS inserted
          `,
          [
            itemId,
            req.user.id,
            meetingId,
            clientKey,
            title.slice(0, 240),
            details,
            dueAt,
            status,
            now,
            now,
          ]
        );
        if (!upsertResult.rows.length) continue;
        const synced = upsertResult.rows[0];
        syncedIds.push(synced.id);
        if (synced.inserted === true || synced.inserted === "t") {
          createdCount += 1;
        } else {
          updatedCount += 1;
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "action_items.bulk_sync",
        status: "failed",
        entityType: "meeting",
        entityId: meetingIds.length === 1 ? meetingIds[0] : null,
        summary: "Action item sync failed due to server error.",
        metadata: {
          requestedCount: items.length,
          meetingIds,
          error: error?.message || "unknown_error",
        },
        requestMethod: req.method,
        requestPath: req.originalUrl,
        requestIp: requestIp(req),
      });
      throw error;
    } finally {
      client.release();
    }

    if (!syncedIds.length) {
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "action_items.bulk_sync",
        status: "failed",
        entityType: "meeting",
        entityId: meetingIds.length === 1 ? meetingIds[0] : null,
        summary: "Action item sync skipped because no valid items remained.",
        metadata: {
          requestedCount: items.length,
          skippedCount: items.length,
          meetingIds,
        },
        requestMethod: req.method,
        requestPath: req.originalUrl,
        requestIp: requestIp(req),
      });
      return res.status(400).json({ error: "No valid items to create" });
    }

    const rows = await fetchActionItemsByUser(req.user.id);
    const created = rows.filter((entry) => syncedIds.includes(entry.id));
    skippedCount += Math.max(0, items.length - createdCount - updatedCount - skippedCount);

    safeAudit({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      eventType: "action_items.bulk_sync",
      status: "success",
      entityType: syncedMeetingIds.size === 1 ? "meeting" : "action_items",
      entityId:
        syncedMeetingIds.size === 1 ? Array.from(syncedMeetingIds.values())[0] : null,
      summary: `Action item sync completed (${createdCount} created, ${updatedCount} updated, ${skippedCount} skipped).`,
      metadata: {
        requestedCount: items.length,
        syncedCount: created.length,
        createdCount,
        updatedCount,
        skippedCount,
        meetingIds: Array.from(syncedMeetingIds.values()),
      },
      requestMethod: req.method,
      requestPath: req.originalUrl,
      requestIp: requestIp(req),
    });

    return res.status(201).json(created.map(mapActionItem));
  })
);

  app.put(
  "/action-items/:id",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const item = await fetchActionItemById(req.params.id);
    if (!item) return res.status(404).json({ error: "Action item not found" });
    if (item.user_id !== req.user.id) {
      return res.status(403).json({ error: "Action item is outside your scope" });
    }

    const has = (key) => Object.prototype.hasOwnProperty.call(req.body, key);
    const title = has("title") ? normalizeText(req.body.title) : item.title;
    if (!title) return res.status(400).json({ error: "Title is required" });
    if (title.length > 240) {
      return res
        .status(400)
        .json({ error: "Title must be 240 characters or less" });
    }

    const details = has("details")
      ? normalizeOptionalText(req.body.details)
      : item.details;

    const dueAt = has("dueAt") ? parseOptionalDeadline(req.body.dueAt) : item.due_at;
    if (dueAt === "invalid") {
      return res.status(400).json({ error: "Invalid due date format" });
    }

    let meetingId = has("meetingId")
      ? normalizeOptionalText(req.body.meetingId)
      : item.meeting_id;
    if (meetingId) {
      const allowed = await isMeetingParticipant(meetingId, req.user.id);
      if (!allowed) {
        return res.status(403).json({ error: "Meeting is outside your scope" });
      }
    }

    const status = has("status")
      ? normalizeText(req.body.status) === "Done"
        ? "Done"
        : "Todo"
      : item.status;

    await pool.query(
      `
        UPDATE sf_action_items
        SET
          title = $1,
          details = $2,
          due_at = $3,
          status = $4,
          meeting_id = $5,
          updated_at = $6
        WHERE id = $7
      `,
      [title, details, dueAt, status, meetingId, nowIso(), item.id]
    );

    const updated = await fetchActionItemById(item.id);
    return res.json(mapActionItem(updated));
  })
);


}

module.exports = { registerCollaborationRoutes };
