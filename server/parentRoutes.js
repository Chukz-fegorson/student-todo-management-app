function buildParentChildSummaries({
  linkedRows,
  tasks,
  mapUser,
  computeAgeFromDob,
  isUnder18Dob,
  canonicalStatus,
  computeEffectiveProgress,
  STATUS,
}) {
  const safeLinkedRows = Array.isArray(linkedRows) ? linkedRows : [];
  const safeTasks = Array.isArray(tasks) ? tasks : [];
  const statsByStudentId = new Map();

  for (const row of safeLinkedRows) {
    statsByStudentId.set(row.id, {
      totalTasks: 0,
      submittedTasks: 0,
      gradedTasks: 0,
      effectiveSum: 0,
    });
  }

  for (const task of safeTasks) {
    const stats = statsByStudentId.get(task.student_id);
    if (!stats) continue;
    stats.totalTasks += 1;
    if (canonicalStatus(task.status) === STATUS.SUBMITTED) stats.submittedTasks += 1;
    if (task.grade) stats.gradedTasks += 1;
    stats.effectiveSum += computeEffectiveProgress(task.progress, task.grade);
  }

  return safeLinkedRows.map((row) => {
    const stats = statsByStudentId.get(row.id) || {
      totalTasks: 0,
      submittedTasks: 0,
      gradedTasks: 0,
      effectiveSum: 0,
    };
    const totalTasks = stats.totalTasks || 0;

    return {
      ...mapUser(row),
      relationshipLabel: row.relationship_label || "",
      linkedAt: row.linked_at,
      age: computeAgeFromDob(row.date_of_birth),
      under18: isUnder18Dob(row.date_of_birth),
      totalTasks,
      submittedTasks: stats.submittedTasks || 0,
      gradedTasks: stats.gradedTasks || 0,
      avgEffectiveProgress: totalTasks
        ? Math.round((stats.effectiveSum || 0) / totalTasks)
        : 0,
    };
  });
}

function mapParentReviewRows(rows = []) {
  return rows.map((row) => ({
    id: row.id,
    parentUserId: row.parent_user_id,
    parentName: row.parent_name || null,
    studentUserId: row.student_user_id,
    rating: Number(row.rating) || 0,
    reviewText: row.review_text || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

function registerParentRoutes({
  app,
  pool,
  auth,
  asyncRoute,
  requireRole,
  ROLE,
  STATUS,
  nowIso,
  makeId,
  makeParentLinkCode,
  normalizeText,
  normalizeOptionalText,
  normalizeEmail,
  mapUser,
  computeAgeFromDob,
  isUnder18Dob,
  canonicalStatus,
  computeEffectiveProgress,
  fetchTasksByStudentIds,
  canAccessStudent,
  safeNotify,
  safeAudit,
  requestIp,
}) {
  async function isParentLinkedToStudent(parentUserId, studentUserId) {
    const result = await pool.query(
      `
        SELECT id
        FROM sf_parent_student_links
        WHERE parent_user_id = $1
          AND student_user_id = $2
          AND is_active = TRUE
        LIMIT 1
      `,
      [parentUserId, studentUserId]
    );
    return Boolean(result.rows[0]);
  }

  async function listParentLinkedStudents(parentUserId) {
    const result = await pool.query(
      `
        SELECT
          l.id AS link_id,
          l.relationship_label,
          l.created_at AS linked_at,
          u.*,
          s.name AS school_name,
          s.state_name AS school_state_name,
          s.lga_name AS school_lga_name
        FROM sf_parent_student_links l
        JOIN sf_users u ON u.id = l.student_user_id
        LEFT JOIN sf_schools s ON s.id = u.school_id
        WHERE l.parent_user_id = $1
          AND l.is_active = TRUE
          AND u.role = 'student'
        ORDER BY u.name ASC
      `,
      [parentUserId]
    );
    return result.rows;
  }

  app.get(
    "/parent/link-code",
    auth,
    requireRole([ROLE.STUDENT]),
    asyncRoute(async (req, res) => {
      let code = normalizeOptionalText(req.user.parent_link_code);
      if (!code && isUnder18Dob(req.user.date_of_birth)) {
        code = makeParentLinkCode(8);
        await pool.query(
          `
            UPDATE sf_users
            SET parent_link_code = $1, updated_at = $2
            WHERE id = $3
          `,
          [code, nowIso(), req.user.id]
        );
      }
      if (!code) {
        return res.status(404).json({
          error:
            "Parent link code is available for under-18 students after date of birth is provided.",
        });
      }
      return res.json({
        linkCode: code,
        under18: isUnder18Dob(req.user.date_of_birth),
        generatedForUserId: req.user.id,
      });
    })
  );

  app.post(
    "/parent/link-code/regenerate",
    auth,
    requireRole([ROLE.STUDENT]),
    asyncRoute(async (req, res) => {
      if (!isUnder18Dob(req.user.date_of_birth)) {
        return res.status(400).json({
          error: "Parent link code regeneration is only available for students under 18 years.",
        });
      }

      const linkCode = makeParentLinkCode(8);
      await pool.query(
        `
          UPDATE sf_users
          SET parent_link_code = $1, updated_at = $2
          WHERE id = $3
        `,
        [linkCode, nowIso(), req.user.id]
      );
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "parent.link_code_regenerated",
        status: "success",
        entityType: "user",
        entityId: req.user.id,
        summary: "Student regenerated parent link code.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp: requestIp(req),
      });
      return res.json({ ok: true, linkCode });
    })
  );

  app.get(
    "/parent/children",
    auth,
    requireRole([ROLE.PARENT]),
    asyncRoute(async (req, res) => {
      const linkedRows = await listParentLinkedStudents(req.user.id);
      const tasks = await fetchTasksByStudentIds(linkedRows.map((row) => row.id));

      return res.json(
        buildParentChildSummaries({
          linkedRows,
          tasks,
          mapUser,
          computeAgeFromDob,
          isUnder18Dob,
          canonicalStatus,
          computeEffectiveProgress,
          STATUS,
        })
      );
    })
  );

  app.post(
    "/parent/children/link",
    auth,
    requireRole([ROLE.PARENT]),
    asyncRoute(async (req, res) => {
      const studentIdInput = normalizeOptionalText(req.body.studentId);
      const studentEmailInput = normalizeEmail(req.body.studentEmail);
      const linkCode = normalizeText(req.body.linkCode).toUpperCase();
      const relationshipLabel = normalizeOptionalText(req.body.relationshipLabel);

      if (!linkCode) {
        return res.status(400).json({ error: "Student link code is required" });
      }
      if (!studentIdInput && !studentEmailInput) {
        return res
          .status(400)
          .json({ error: "Provide student ID or student email for linking" });
      }

      const query = studentIdInput
        ? `
            SELECT u.*
            FROM sf_users u
            WHERE u.id = $1
              AND u.role = 'student'
            LIMIT 1
          `
        : `
            SELECT u.*
            FROM sf_users u
            WHERE u.email = $1
              AND u.role = 'student'
            LIMIT 1
          `;
      const studentResult = await pool.query(query, [
        studentIdInput || studentEmailInput,
      ]);
      const student = studentResult.rows[0];

      if (!student) {
        return res.status(404).json({ error: "Student account was not found" });
      }

      if (!isUnder18Dob(student.date_of_birth)) {
        return res.status(400).json({
          error: "Only students under 18 can be linked to parent accounts.",
        });
      }

      if (
        !student.parent_link_code ||
        normalizeText(student.parent_link_code).toUpperCase() !== linkCode
      ) {
        return res.status(400).json({ error: "Invalid student link code" });
      }

      const linkId = makeId();
      await pool.query(
        `
          INSERT INTO sf_parent_student_links (
            id, parent_user_id, student_user_id, relationship_label, is_active, created_at, updated_at
          )
          VALUES ($1,$2,$3,$4,TRUE,$5,$6)
          ON CONFLICT (parent_user_id, student_user_id)
          DO UPDATE
          SET
            relationship_label = COALESCE(EXCLUDED.relationship_label, sf_parent_student_links.relationship_label),
            is_active = TRUE,
            updated_at = EXCLUDED.updated_at
        `,
        [linkId, req.user.id, student.id, relationshipLabel, nowIso(), nowIso()]
      );

      safeNotify([student.id], {
        actorUserId: req.user.id,
        type: "parent_linked",
        title: "Parent account linked",
        body: `${req.user.name || "A parent"} is now linked to your account.`,
        entityType: "user",
        entityId: student.id,
      });
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "parent.child_linked",
        status: "success",
        entityType: "user",
        entityId: student.id,
        summary: "Parent account linked to under-18 student.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp: requestIp(req),
        metadata: {
          studentId: student.id,
          relationshipLabel: relationshipLabel || null,
        },
      });

      return res.status(201).json({
        ok: true,
        studentId: student.id,
        studentName: student.name,
        relationshipLabel: relationshipLabel || "",
      });
    })
  );

  app.get(
    "/students/:id/parent-reviews",
    auth,
    requireRole([ROLE.STUDENT, ROLE.PARENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const studentId = normalizeText(req.params.id);
      if (!studentId) return res.status(400).json({ error: "Student id is required" });

      const studentResult = await pool.query(
        `
          SELECT id, school_id, state_name, role
          FROM sf_users
          WHERE id = $1
            AND role = 'student'
          LIMIT 1
        `,
        [studentId]
      );
      const student = studentResult.rows[0];
      if (!student) return res.status(404).json({ error: "Student was not found" });

      if (req.user.role === ROLE.STUDENT && req.user.id !== student.id) {
        return res.status(403).json({ error: "Student is outside your scope" });
      }
      if (req.user.role === ROLE.PARENT) {
        const linked = await isParentLinkedToStudent(req.user.id, student.id);
        if (!linked) {
          return res.status(403).json({ error: "Student is outside your linked scope" });
        }
      }
      if (
        req.user.role === ROLE.SCHOOL ||
        req.user.role === ROLE.STATE ||
        req.user.role === ROLE.FEDERAL
      ) {
        if (!canAccessStudent(req.user, student)) {
          return res.status(403).json({ error: "Student is outside your scope" });
        }
      }

      const result = await pool.query(
        `
          SELECT
            r.*,
            p.name AS parent_name
          FROM sf_parent_reviews r
          JOIN sf_users p ON p.id = r.parent_user_id
          WHERE r.student_user_id = $1
          ORDER BY r.updated_at DESC
          LIMIT 120
        `,
        [student.id]
      );
      return res.json(mapParentReviewRows(result.rows));
    })
  );

  app.post(
    "/students/:id/parent-reviews",
    auth,
    requireRole([ROLE.PARENT]),
    asyncRoute(async (req, res) => {
      const studentId = normalizeText(req.params.id);
      const reviewText = normalizeText(req.body.reviewText);
      const ratingInput = Number(req.body.rating);
      const rating = Number.isFinite(ratingInput)
        ? Math.max(1, Math.min(5, Math.round(ratingInput)))
        : 5;

      if (!studentId) return res.status(400).json({ error: "Student id is required" });
      if (!reviewText) {
        return res.status(400).json({ error: "Parent review text is required" });
      }

      const studentResult = await pool.query(
        `
          SELECT id, role
          FROM sf_users
          WHERE id = $1
            AND role = 'student'
          LIMIT 1
        `,
        [studentId]
      );
      const student = studentResult.rows[0];
      if (!student) return res.status(404).json({ error: "Student was not found" });

      const linked = await isParentLinkedToStudent(req.user.id, student.id);
      if (!linked) {
        return res.status(403).json({ error: "Student is outside your linked scope" });
      }

      await pool.query(
        `
          INSERT INTO sf_parent_reviews (
            id, parent_user_id, student_user_id, rating, review_text, created_at, updated_at
          )
          VALUES ($1,$2,$3,$4,$5,$6,$7)
          ON CONFLICT (parent_user_id, student_user_id)
          DO UPDATE
          SET
            rating = EXCLUDED.rating,
            review_text = EXCLUDED.review_text,
            updated_at = EXCLUDED.updated_at
        `,
        [makeId(), req.user.id, student.id, rating, reviewText.slice(0, 4000), nowIso(), nowIso()]
      );

      safeNotify([student.id], {
        actorUserId: req.user.id,
        type: "parent_review_added",
        title: "New parent review",
        body: `${req.user.name || "Parent"} submitted a review note for your profile.`,
        entityType: "student_parent_review",
        entityId: student.id,
      });
      safeAudit({
        actorUserId: req.user.id,
        actorRole: req.user.role,
        eventType: "parent.review_upserted",
        status: "success",
        entityType: "student_parent_review",
        entityId: student.id,
        summary: "Parent submitted/updated a student review.",
        requestMethod: req.method,
        requestPath: req.originalUrl || req.path,
        requestIp: requestIp(req),
        metadata: { studentId: student.id, rating },
      });

      return res.json({ ok: true, studentId: student.id, rating });
    })
  );
}

module.exports = {
  buildParentChildSummaries,
  mapParentReviewRows,
  registerParentRoutes,
};
