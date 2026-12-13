/**
 * Tasks routes.
 */

function registerTasksRoutes(deps) {
  const {
    GRADE_SCORE_MAP,
    ROLE,
    STATUS,
    app,
    asyncRoute,
    auth,
    canAccessTask,
    canTransitionStatus,
    canonicalStatus,
    fetchTaskById,
    fetchTasksByStudentIds,
    filterAccessibleStudentIds,
    isAllowedCreateStatus,
    isSubmittedStatus,
    listScopedStudents,
    makeId,
    mapTask,
    normalizeCategory,
    normalizeOptionalText,
    normalizePriority,
    normalizeProgress,
    normalizeReminderOffsets,
    normalizeStatus,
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
  "/tasks",
  auth,
  asyncRoute(async (req, res) => {
    const students = await listScopedStudents(req.user, {
      studentId: req.query.studentId,
      schoolId: req.query.schoolId,
      lga: req.query.lga,
      state: req.query.state,
    });

    const studentIds = students.map((student) => student.id);
    const taskRows = await fetchTasksByStudentIds(studentIds, {
      status: req.query.status,
    });

    res.json(taskRows.map(mapTask));
  })
);

  app.post(
  "/tasks",
  auth,
  asyncRoute(async (req, res) => {
    if (req.user.role === ROLE.PARENT) {
      return res.status(403).json({ error: "Parent accounts are read-only for tasks" });
    }

    const title = normalizeText(req.body.title);
    if (!title) return res.status(400).json({ error: "Title is required" });

    const status = canonicalStatus(normalizeStatus(req.body.status, STATUS.TODO));
    const description = normalizeOptionalText(req.body.description);
    const category = normalizeCategory(req.body.category, "Assignment");
    const priority = normalizePriority(req.body.priority, "Medium");
    const learningSummary = normalizeOptionalText(req.body.learningSummary);
    const reminderOffsets = normalizeReminderOffsets(req.body.reminderOffsets);
    const deadline = parseOptionalDeadline(req.body.deadline);

    if (deadline === "invalid") {
      return res.status(400).json({ error: "Invalid deadline format" });
    }

    if (!isAllowedCreateStatus(status)) {
      return res.status(400).json({
        error: "New tasks can only start as Todo, In Progress, or Submitted",
      });
    }

    if (isSubmittedStatus(status) && !learningSummary) {
      return res
        .status(400)
        .json({ error: "Learning Summary is required for Submitted tasks" });
    }

    const progress = normalizeProgress(req.body.progress, status, 0);

    let targetIds = [];
    if (req.user.role === ROLE.STUDENT) {
      targetIds = [req.user.id];
    } else {
      const fromArray = Array.isArray(req.body.studentIds)
        ? req.body.studentIds
        : [];
      const single = normalizeOptionalText(req.body.studentId);
      targetIds = [...fromArray];
      if (single) targetIds.push(single);
    }

    targetIds = Array.from(
      new Set(
        targetIds
          .map((id) => normalizeText(id))
          .filter((id) => id.length > 0)
      )
    );

    if (!targetIds.length) {
      return res
        .status(400)
        .json({ error: "Please provide at least one student" });
    }

    const accessibleIds = await filterAccessibleStudentIds(req.user, targetIds);
    if (accessibleIds.length !== targetIds.length) {
      return res
        .status(403)
        .json({ error: "One or more selected students are outside your scope" });
    }

    const client = await pool.connect();
    const createdIds = [];

    try {
      await client.query("BEGIN");

      for (const studentId of accessibleIds) {
        const taskId = makeId();
        createdIds.push(taskId);

        await client.query(
          `
            INSERT INTO sf_tasks (
              id, student_id, created_by_user_id, title, description, category,
              priority, status, deadline, progress, learning_summary, grade,
              grade_feedback, graded_at, graded_by_user_id, reminder_offsets,
              source, created_at, updated_at
            )
            VALUES (
              $1,$2,$3,$4,$5,$6,
              $7,$8,$9,$10,$11,NULL,
              NULL,NULL,NULL,$12,$13,$14,$15
            )
          `,
          [
            taskId,
            studentId,
            req.user.id,
            title,
            description,
            category,
            priority,
            status,
            deadline,
            progress,
            learningSummary,
            reminderOffsets,
            req.user.role === ROLE.STUDENT ? "self" : "assigned",
            nowIso(),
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

    const createdRows = await fetchTasksByStudentIds(accessibleIds);
    const created = createdRows
      .filter((row) => createdIds.includes(row.id))
      .map(mapTask);

    const notifyTargetIds = created
      .map((entry) => entry.studentId)
      .filter((id) => id && id !== req.user.id);
    if (notifyTargetIds.length) {
      safeNotify(notifyTargetIds, {
        actorUserId: req.user.id,
        type: "task_assigned",
        title: `New task: ${title.slice(0, 120)}`,
        body: `${req.user.name} assigned a task${deadline ? ` due ${deadline}` : ""}.`,
        entityType: "task",
        entityId: created[0]?.id || null,
      });
    }

    if (created.length === 1) return res.status(201).json(created[0]);
    return res.status(201).json(created);
  })
);

  app.put(
  "/tasks/:id",
  auth,
  asyncRoute(async (req, res) => {
    if (req.user.role === ROLE.PARENT) {
      return res.status(403).json({ error: "Parent accounts are read-only for tasks" });
    }

    const task = await fetchTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });

    if (!canAccessTask(req.user, task)) {
      return res.status(403).json({ error: "Task is outside your scope" });
    }

    if (req.user.role === ROLE.STUDENT && task.student_id !== req.user.id) {
      return res.status(403).json({ error: "Task is outside your scope" });
    }

    const currentStatus = canonicalStatus(task.status);
    if (currentStatus === STATUS.GRADED) {
      return res.status(409).json({
        error: "Graded tasks are locked. Use the grade endpoint to re-grade.",
      });
    }

    const hasTitle = Object.prototype.hasOwnProperty.call(req.body, "title");
    const hasDeadline = Object.prototype.hasOwnProperty.call(
      req.body,
      "deadline"
    );
    const hasLearningSummary = Object.prototype.hasOwnProperty.call(
      req.body,
      "learningSummary"
    );
    const hasReminders = Object.prototype.hasOwnProperty.call(
      req.body,
      "reminderOffsets"
    );

    const title = hasTitle ? normalizeText(req.body.title) : task.title;
    if (!title) return res.status(400).json({ error: "Title is required" });

    const status = canonicalStatus(normalizeStatus(req.body.status, task.status));
    if (!canTransitionStatus(req.user.role, currentStatus, status)) {
      return res.status(400).json({
        error: `Invalid status transition from ${currentStatus} to ${status}`,
      });
    }

    const description = Object.prototype.hasOwnProperty.call(
      req.body,
      "description"
    )
      ? normalizeOptionalText(req.body.description)
      : task.description;
    const category = Object.prototype.hasOwnProperty.call(req.body, "category")
      ? normalizeCategory(req.body.category, task.category)
      : task.category;
    const priority = Object.prototype.hasOwnProperty.call(req.body, "priority")
      ? normalizePriority(req.body.priority, task.priority)
      : task.priority;

    const deadline = hasDeadline
      ? parseOptionalDeadline(req.body.deadline)
      : task.deadline;
    if (deadline === "invalid") {
      return res.status(400).json({ error: "Invalid deadline format" });
    }

    const learningSummary = hasLearningSummary
      ? normalizeOptionalText(req.body.learningSummary)
      : task.learning_summary;

    if (isSubmittedStatus(status) && !learningSummary) {
      return res
        .status(400)
        .json({ error: "Learning Summary is required for Submitted tasks" });
    }

    const progress = normalizeProgress(
      req.body.progress,
      status,
      Number(task.progress) || 0
    );
    const reminderOffsets = hasReminders
      ? normalizeReminderOffsets(req.body.reminderOffsets)
      : normalizeReminderOffsets(task.reminder_offsets);

    const updateResult = await pool.query(
      `
        UPDATE sf_tasks
        SET
          title = $1,
          description = $2,
          category = $3,
          priority = $4,
          status = $5,
          deadline = $6,
          progress = $7,
          learning_summary = $8,
          reminder_offsets = $9,
          updated_at = $10
        WHERE id = $11
        RETURNING *
      `,
      [
        title,
        description,
        category,
        priority,
        status,
        deadline,
        progress,
        learningSummary,
        reminderOffsets,
        nowIso(),
        task.id,
      ]
    );

    const updatedTask = await fetchTaskById(updateResult.rows[0].id);
    const mappedTask = mapTask(updatedTask);

    const notifyUserIds = [];
    if (req.user.id === mappedTask.studentId && mappedTask.createdByUserId) {
      if (mappedTask.createdByUserId !== req.user.id) {
        notifyUserIds.push(mappedTask.createdByUserId);
      }
    } else if (mappedTask.studentId && mappedTask.studentId !== req.user.id) {
      notifyUserIds.push(mappedTask.studentId);
    }

    if (notifyUserIds.length) {
      safeNotify(notifyUserIds, {
        actorUserId: req.user.id,
        type: "task_updated",
        title: `Task updated: ${mappedTask.title.slice(0, 120)}`,
        body: `${req.user.name} updated status to ${mappedTask.status}.`,
        entityType: "task",
        entityId: mappedTask.id,
      });
    }
    return res.json(mappedTask);
  })
);

  app.delete(
  "/tasks/:id",
  auth,
  asyncRoute(async (req, res) => {
    if (req.user.role === ROLE.PARENT) {
      return res.status(403).json({ error: "Parent accounts are read-only for tasks" });
    }

    const task = await fetchTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });

    if (!canAccessTask(req.user, task)) {
      return res.status(403).json({ error: "Task is outside your scope" });
    }

    if (req.user.role === ROLE.STUDENT && task.student_id !== req.user.id) {
      return res.status(403).json({ error: "Task is outside your scope" });
    }

    await pool.query("DELETE FROM sf_tasks WHERE id = $1", [task.id]);
    return res.json({ ok: true });
  })
);

  app.post(
  "/tasks/:id/grade",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const task = await fetchTaskById(req.params.id);
    if (!task) return res.status(404).json({ error: "Task not found" });

    if (!canAccessTask(req.user, task)) {
      return res.status(403).json({ error: "Task is outside your scope" });
    }

    const grade = normalizeText(req.body.grade).toUpperCase();
    const gradeFeedback = normalizeOptionalText(req.body.gradeFeedback);

    if (!GRADE_SCORE_MAP[grade]) {
      return res.status(400).json({ error: "Invalid grade value" });
    }

    const currentStatus = canonicalStatus(task.status);
    if (currentStatus !== STATUS.SUBMITTED && currentStatus !== STATUS.GRADED) {
      return res.status(400).json({
        error: "Only submitted tasks can be graded",
      });
    }

    try {
      await pool.query(
        `
          UPDATE sf_tasks
          SET
            grade = $1,
            grade_feedback = $2,
            graded_at = $3,
            graded_by_user_id = $4,
            status = 'Done',
            progress = 100,
            updated_at = $5
          WHERE id = $6
        `,
        [grade, gradeFeedback, nowIso(), req.user.id, nowIso(), task.id]
      );
    } catch (error) {
      if (error && error.code === '23514') {
        return res.status(500).json({
          error:
            'Task status schema is out of sync. Restart backend so migrations can run, then try grading again.',
        });
      }
      throw error;
    }

    const gradedTask = await fetchTaskById(task.id);
    const mappedTask = mapTask(gradedTask);
    if (mappedTask.studentId && mappedTask.studentId !== req.user.id) {
      safeNotify([mappedTask.studentId], {
        actorUserId: req.user.id,
        type: "task_graded",
        title: `Task graded: ${mappedTask.title.slice(0, 120)}`,
        body: `Grade: ${mappedTask.grade || grade}${gradeFeedback ? ` | ${gradeFeedback.slice(0, 140)}` : ""}`,
        entityType: "task",
        entityId: mappedTask.id,
      });
    }
    safeAudit({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      eventType: "task.graded",
      status: "success",
      entityType: "task",
      entityId: mappedTask.id,
      summary: `Task graded as ${mappedTask.grade || grade}.`,
      requestMethod: req.method,
      requestPath: req.originalUrl || req.path,
      requestIp: requestIp(req),
      metadata: {
        studentId: mappedTask.studentId,
      },
    });
    return res.json(mappedTask);
  })
);


}

module.exports = { registerTasksRoutes };
