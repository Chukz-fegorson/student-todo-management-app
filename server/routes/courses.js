/**
 * Courses routes.
 */

function registerCoursesRoutes(deps) {
  const {
    ROLE,
    app,
    asyncRoute,
    auth,
    buildStudentCgpaSummary,
    canAccessCourse,
    canManageBundle,
    canManageCourse,
    countStudentAssessmentAttempts,
    fetchAssessmentAttempts,
    fetchAssessmentById,
    fetchAssessmentQuestions,
    fetchBundleCourses,
    fetchCourseAssessments,
    fetchCourseBundleById,
    fetchCourseById,
    fetchCourseEnrollments,
    fetchCourseModules,
    fetchStudentCourseEnrollment,
    filterAccessibleStudentIds,
    isCourseEnrollmentActive,
    listScopedCourseBundles,
    listScopedCourses,
    makeId,
    mapAssessmentQuestion,
    mapCourse,
    mapCourseAssessment,
    mapCourseAttempt,
    mapCourseBundle,
    mapCourseModule,
    normalizeAssessmentType,
    normalizeBoundedInteger,
    normalizeCourseEnrollmentStatus,
    normalizeCourseOwnerRole,
    normalizeCoursePricingType,
    normalizeIdArray,
    normalizeOptionalText,
    normalizeQuestionType,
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
  "/courses",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courses = await listScopedCourses(req.user, {
      search: req.query.q,
      onlyPublished: req.user.role === ROLE.STUDENT,
    });
    return res.json(courses.map(mapCourse));
  })
);

  app.get(
  "/courses/cgpa/me",
  auth,
  requireRole([ROLE.STUDENT]),
  asyncRoute(async (req, res) => {
    const gradingScale = normalizeText(req.query.scale).toLowerCase() === "us_4"
      ? "us_4"
      : "ng_5";
    const summary = await buildStudentCgpaSummary(req.user.id, { gradingScale });
    return res.json(summary);
  })
);

  app.post(
  "/courses/:id/select",
  auth,
  requireRole([ROLE.STUDENT]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    if (!courseId) return res.status(400).json({ error: "Course id is required" });

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canAccessCourse(req.user, course) || !course.is_published) {
      return res.status(403).json({ error: "Course is outside your selection scope" });
    }

    const existing = await fetchStudentCourseEnrollment(courseId, req.user.id);
    if (existing) {
      const paymentMode = normalizeOptionalText(req.body.paymentMode);
      const paymentReference = normalizeOptionalText(req.body.paymentReference);
      const paymentEvidenceUrl = normalizeOptionalText(req.body.paymentEvidenceUrl);
      const currentStatus = normalizeCourseEnrollmentStatus(
        existing.payment_status,
        "active"
      );
      if (currentStatus !== "active" && (paymentMode || paymentReference || paymentEvidenceUrl)) {
        const nextStatus = paymentMode ? "pending_confirmation" : currentStatus;
        await pool.query(
          `
            UPDATE sf_course_enrollments
            SET
              payment_mode = COALESCE($1, payment_mode),
              payment_reference = COALESCE($2, payment_reference),
              payment_evidence_url = COALESCE($3, payment_evidence_url),
              payment_status = $4,
              updated_at = $5
            WHERE course_id = $6
              AND student_id = $7
          `,
          [
            paymentMode,
            paymentReference,
            paymentEvidenceUrl,
            nextStatus,
            nowIso(),
            courseId,
            req.user.id,
          ]
        );
      }
      return res.json({
        ok: true,
        alreadySelected: true,
        paymentStatus:
          paymentMode && currentStatus !== "active"
            ? "pending_confirmation"
            : existing.payment_status || "active",
        enrollmentType: existing.enrollment_type || "self_selected",
      });
    }

    const pricingType = normalizeCoursePricingType(course.pricing_type, "free");
    const paymentMode = normalizeOptionalText(req.body.paymentMode);
    const paymentReference = normalizeOptionalText(req.body.paymentReference);
    const paymentEvidenceUrl = normalizeOptionalText(req.body.paymentEvidenceUrl);

    let paymentStatus = "active";
    if (pricingType === "paid" || pricingType === "bundle") {
      paymentStatus = paymentMode ? "pending_confirmation" : "pending_payment";
    }

    await pool.query(
      `
        INSERT INTO sf_course_enrollments (
          id, course_id, student_id, assigned_by_user_id, enrollment_type, payment_status,
          payment_mode, payment_reference, payment_evidence_url, paid_amount_kobo,
          created_at, updated_at
        )
        VALUES (
          $1,$2,$3,NULL,'self_selected',$4,
          $5,$6,$7,0,
          $8,$9
        )
      `,
      [
        makeId(),
        courseId,
        req.user.id,
        paymentStatus,
        paymentMode,
        paymentReference,
        paymentEvidenceUrl,
        nowIso(),
        nowIso(),
      ]
    );

    safeNotify([course.created_by_user_id], {
      actorUserId: req.user.id,
      type: "course_selected",
      title: "Course selection request",
      body:
        paymentStatus === "active"
          ? `${req.user.name || "Student"} selected ${course.title}.`
          : `${req.user.name || "Student"} selected ${course.title} and payment confirmation is pending.`,
      entityType: "course",
      entityId: course.id,
    });

    return res.status(201).json({
      ok: true,
      courseId: course.id,
      paymentStatus,
      pricingType,
      priceNaira: Number(course.price_kobo || 0) / 100,
    });
  })
);

  app.post(
  "/courses",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const title = normalizeText(req.body.title);
    const description = normalizeOptionalText(req.body.description);
    const category = normalizeText(req.body.category) || "General";
    const level = normalizeOptionalText(req.body.level);
    const creditUnits = normalizeBoundedInteger(req.body.creditUnits, 3, 1, 10);
    let priceKobo = Math.max(
      0,
      Math.round(
        Number(req.body.priceKobo ?? Number(req.body.priceNaira || 0) * 100) || 0
      )
    );
    let pricingType = normalizeCoursePricingType(req.body.pricingType, "free");
    if (pricingType === "free") priceKobo = 0;
    if ((pricingType === "paid" || pricingType === "bundle") && priceKobo <= 0) {
      return res.status(400).json({
        error: "Paid/bundle courses must include a valid price.",
      });
    }
    const isPublished =
      req.body.isPublished === undefined ? true : Boolean(req.body.isPublished);
    const requestedStudentIds = normalizeIdArray(req.body.studentIds);

    if (!title) return res.status(400).json({ error: "Course title is required" });

    let schoolId = null;
    let stateName = null;
    const ownerRole = normalizeCourseOwnerRole(req.user.role, ROLE.SCHOOL);

    if (req.user.role === ROLE.SCHOOL) {
      if (!req.user.school_id) {
        return res.status(400).json({ error: "School account is missing school scope" });
      }
      schoolId = req.user.school_id;
      stateName = req.user.state_name || null;
    } else if (req.user.role === ROLE.STATE) {
      if (!req.user.state_name) {
        return res.status(400).json({ error: "State account is missing state scope" });
      }
      stateName = req.user.state_name;
    }

    const accessibleIds = requestedStudentIds.length
      ? await filterAccessibleStudentIds(req.user, requestedStudentIds)
      : [];

    if (accessibleIds.length !== requestedStudentIds.length) {
      return res.status(403).json({
        error: "One or more selected students are outside your scope",
      });
    }

    const client = await pool.connect();
    let courseId = null;
    try {
      await client.query("BEGIN");
      courseId = makeId();
      await client.query(
        `
          INSERT INTO sf_courses (
            id, title, description, category, level, credit_units, pricing_type, price_kobo,
            owner_role, created_by_user_id,
            school_id, state_name, is_published, is_archived, created_at, updated_at
          )
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,FALSE,$14,$15)
        `,
        [
          courseId,
          title,
          description,
          category,
          level,
          creditUnits,
          pricingType,
          priceKobo,
          ownerRole,
          req.user.id,
          schoolId,
          stateName,
          isPublished,
          nowIso(),
          nowIso(),
        ]
      );

      for (const studentId of accessibleIds) {
        await client.query(
          `
            INSERT INTO sf_course_enrollments (
              id, course_id, student_id, assigned_by_user_id, enrollment_type, payment_status,
              paid_amount_kobo, created_at, updated_at
            )
            VALUES ($1,$2,$3,$4,'assigned','active',0,$5,$6)
            ON CONFLICT (course_id, student_id) DO NOTHING
          `,
          [makeId(), courseId, studentId, req.user.id, nowIso(), nowIso()]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    if (accessibleIds.length) {
      safeNotify(accessibleIds, {
        actorUserId: req.user.id,
        type: "course_assigned",
        title: "New course available",
        body: `${req.user.name || "Your teacher"} assigned "${title}" to you.`,
        entityType: "course",
        entityId: courseId,
      });
    }

    safeAudit({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      eventType: "course.created",
      status: "success",
      entityType: "course",
      entityId: courseId,
      summary: `Created course "${title}".`,
      requestMethod: req.method,
      requestPath: req.originalUrl || req.path,
      requestIp: requestIp(req),
      metadata: {
        ownerRole,
        creditUnits,
        pricingType,
        priceNaira: priceKobo / 100,
        assignedStudents: accessibleIds.length,
      },
    });

    const row = await fetchCourseById(courseId);
    return res.status(201).json(mapCourse(row));
  })
);

  app.put(
  "/courses/:id",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    if (!courseId) return res.status(400).json({ error: "Course id is required" });

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canManageCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your management scope" });
    }

    const has = (key) => Object.prototype.hasOwnProperty.call(req.body, key);
    const title = has("title") ? normalizeText(req.body.title) : course.title;
    const description = has("description")
      ? normalizeOptionalText(req.body.description)
      : course.description;
    const category = has("category")
      ? normalizeText(req.body.category) || "General"
      : course.category;
    const level = has("level") ? normalizeOptionalText(req.body.level) : course.level;
    const creditUnits = has("creditUnits")
      ? normalizeBoundedInteger(req.body.creditUnits, Number(course.credit_units || 3), 1, 10)
      : Number(course.credit_units || 3);
    let pricingType = has("pricingType")
      ? normalizeCoursePricingType(req.body.pricingType, course.pricing_type || "free")
      : normalizeCoursePricingType(course.pricing_type, "free");
    let priceKobo = has("priceKobo") || has("priceNaira")
      ? Math.max(
          0,
          Math.round(
            Number(req.body.priceKobo ?? Number(req.body.priceNaira || 0) * 100) || 0
          )
        )
      : Number(course.price_kobo || 0);
    if (pricingType === "free") priceKobo = 0;
    if ((pricingType === "paid" || pricingType === "bundle") && priceKobo <= 0) {
      return res.status(400).json({ error: "Paid/bundle courses need a valid price." });
    }
    const isPublished = has("isPublished")
      ? Boolean(req.body.isPublished)
      : Boolean(course.is_published);

    if (!title) return res.status(400).json({ error: "Course title is required" });

    const requestedStudentIds = has("studentIds")
      ? normalizeIdArray(req.body.studentIds)
      : null;
    let accessibleIds = [];
    if (requestedStudentIds) {
      accessibleIds = requestedStudentIds.length
        ? await filterAccessibleStudentIds(req.user, requestedStudentIds)
        : [];
      if (accessibleIds.length !== requestedStudentIds.length) {
        return res.status(403).json({
          error: "One or more selected students are outside your scope",
        });
      }
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      await client.query(
        `
          UPDATE sf_courses
          SET
            title = $1,
            description = $2,
            category = $3,
            level = $4,
            credit_units = $5,
            pricing_type = $6,
            price_kobo = $7,
            is_published = $8,
            updated_at = $9
          WHERE id = $10
        `,
        [
          title,
          description,
          category,
          level,
          creditUnits,
          pricingType,
          priceKobo,
          isPublished,
          nowIso(),
          courseId,
        ]
      );

      if (requestedStudentIds) {
        await client.query("DELETE FROM sf_course_enrollments WHERE course_id = $1", [
          courseId,
        ]);

        for (const studentId of accessibleIds) {
          await client.query(
            `
              INSERT INTO sf_course_enrollments (
                id, course_id, student_id, assigned_by_user_id, enrollment_type, payment_status,
                paid_amount_kobo, created_at, updated_at
              )
              VALUES ($1,$2,$3,$4,'assigned','active',0,$5,$6)
            `,
            [makeId(), courseId, studentId, req.user.id, nowIso(), nowIso()]
          );
        }
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    safeAudit({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      eventType: "course.updated",
      status: "success",
      entityType: "course",
      entityId: courseId,
      summary: `Updated course "${title}".`,
      requestMethod: req.method,
      requestPath: req.originalUrl || req.path,
      requestIp: requestIp(req),
      metadata: {
        published: isPublished,
        creditUnits,
        pricingType,
        priceNaira: priceKobo / 100,
        enrollmentCount: requestedStudentIds ? accessibleIds.length : undefined,
      },
    });

    const updated = await fetchCourseById(courseId);
    return res.json(mapCourse(updated));
  })
);

  app.post(
  "/courses/:id/enrollments",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    const requestedStudentIds = normalizeIdArray(req.body.studentIds);
    const replaceMode = req.body.replace !== false;

    if (!courseId) return res.status(400).json({ error: "Course id is required" });
    if (!requestedStudentIds.length) {
      return res.status(400).json({ error: "Please select at least one student" });
    }

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canManageCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your management scope" });
    }

    const accessibleIds = await filterAccessibleStudentIds(req.user, requestedStudentIds);
    if (accessibleIds.length !== requestedStudentIds.length) {
      return res.status(403).json({
        error: "One or more selected students are outside your scope",
      });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (replaceMode) {
        await client.query("DELETE FROM sf_course_enrollments WHERE course_id = $1", [
          courseId,
        ]);
      }

      for (const studentId of accessibleIds) {
        await client.query(
          `
            INSERT INTO sf_course_enrollments (
              id, course_id, student_id, assigned_by_user_id, enrollment_type, payment_status,
              paid_amount_kobo, created_at, updated_at
            )
            VALUES ($1,$2,$3,$4,'assigned','active',0,$5,$6)
            ON CONFLICT (course_id, student_id) DO NOTHING
          `,
          [makeId(), courseId, studentId, req.user.id, nowIso(), nowIso()]
        );
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    safeNotify(accessibleIds, {
      actorUserId: req.user.id,
      type: "course_assigned",
      title: "Course enrollment updated",
      body: `${req.user.name || "Your teacher"} updated enrollment for "${course.title}".`,
      entityType: "course",
      entityId: courseId,
    });

    return res.json({
      ok: true,
      courseId,
      replaceMode,
      enrollments: await fetchCourseEnrollments(courseId),
    });
  })
);

  app.post(
  "/courses/:id/enrollments/:studentId/confirm",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    const studentId = normalizeText(req.params.studentId);
    if (!courseId || !studentId) {
      return res.status(400).json({ error: "Course id and student id are required" });
    }

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canManageCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your management scope" });
    }

    const enrollment = await fetchStudentCourseEnrollment(courseId, studentId);
    if (!enrollment) {
      return res.status(404).json({ error: "Enrollment record was not found" });
    }

    const nextStatus = normalizeCourseEnrollmentStatus(req.body.status, "active");
    await pool.query(
      `
        UPDATE sf_course_enrollments
        SET
          payment_status = $1,
          confirmed_by_user_id = $2,
          confirmed_at = CASE WHEN $1 = 'active' THEN $3 ELSE confirmed_at END,
          updated_at = $4
        WHERE course_id = $5
          AND student_id = $6
      `,
      [nextStatus, req.user.id, nowIso(), nowIso(), courseId, studentId]
    );

    safeNotify([studentId], {
      actorUserId: req.user.id,
      type: "course_payment_confirmed",
      title: nextStatus === "active" ? "Course unlocked" : "Course payment update",
      body:
        nextStatus === "active"
          ? `Your selection for ${course.title} has been confirmed.`
          : `Your selection for ${course.title} is currently marked as ${nextStatus}.`,
      entityType: "course",
      entityId: courseId,
    });

    return res.json({ ok: true, courseId, studentId, paymentStatus: nextStatus });
  })
);

  app.get(
  "/courses/:id",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    if (!courseId) return res.status(400).json({ error: "Course id is required" });

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canAccessCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your scope" });
    }

    const myEnrollment =
      req.user.role === ROLE.STUDENT
        ? await fetchStudentCourseEnrollment(course.id, req.user.id)
        : null;
    if (req.user.role === ROLE.STUDENT && !course.is_published) {
      return res.status(403).json({ error: "Course is not yet published" });
    }

    const [modules, assessments, enrollments, attempts] = await Promise.all([
      fetchCourseModules(course.id),
      fetchCourseAssessments(course.id, {
        includeDraft: req.user.role !== ROLE.STUDENT,
      }),
      req.user.role === ROLE.STUDENT ? Promise.resolve([]) : fetchCourseEnrollments(course.id),
      req.user.role === ROLE.STUDENT
        ? pool
            .query(
              `
                SELECT
                  a.*,
                  u.name AS student_name,
                  ass.title AS assessment_title
                FROM sf_course_attempts a
                JOIN sf_users u ON u.id = a.student_id
                JOIN sf_course_assessments ass ON ass.id = a.assessment_id
                WHERE a.course_id = $1
                  AND a.student_id = $2
                ORDER BY a.created_at DESC
                LIMIT 300
              `,
              [course.id, req.user.id]
            )
            .then((result) => result.rows.map(mapCourseAttempt))
        : Promise.resolve([]),
    ]);

    const enrollmentSummary = myEnrollment
      ? {
          paymentStatus: myEnrollment.payment_status || "active",
          paymentMode: myEnrollment.payment_mode || null,
          paymentReference: myEnrollment.payment_reference || null,
          paymentEvidenceUrl: myEnrollment.payment_evidence_url || null,
          enrollmentType: myEnrollment.enrollment_type || "self_selected",
          isActive: isCourseEnrollmentActive(myEnrollment),
          selectedAt: myEnrollment.created_at || null,
          updatedAt: myEnrollment.updated_at || myEnrollment.created_at || null,
        }
      : null;

    return res.json({
      course: mapCourse(course),
      modules: modules.map(mapCourseModule),
      assessments: assessments.map(mapCourseAssessment),
      enrollments,
      myAttempts: attempts,
      myEnrollment: enrollmentSummary,
      canAttemptAssessments:
        req.user.role !== ROLE.STUDENT || isCourseEnrollmentActive(myEnrollment),
    });
  })
);

  app.post(
  "/courses/:id/modules",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    const title = normalizeText(req.body.title);
    const content = normalizeOptionalText(req.body.content);

    if (!courseId) return res.status(400).json({ error: "Course id is required" });
    if (!title) return res.status(400).json({ error: "Module title is required" });

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canManageCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your management scope" });
    }

    const maxOrderResult = await pool.query(
      `
        SELECT COALESCE(MAX(module_order), 0)::int AS max_order
        FROM sf_course_modules
        WHERE course_id = $1
      `,
      [courseId]
    );
    const defaultOrder = Number(maxOrderResult.rows[0]?.max_order || 0) + 1;
    const moduleOrder = normalizeBoundedInteger(
      req.body.moduleOrder,
      defaultOrder,
      1,
      500
    );

    const moduleId = makeId();
    await pool.query(
      `
        INSERT INTO sf_course_modules (
          id, course_id, title, content, module_order, created_by_user_id, created_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      `,
      [moduleId, courseId, title, content, moduleOrder, req.user.id, nowIso(), nowIso()]
    );
    await pool.query("UPDATE sf_courses SET updated_at = $1 WHERE id = $2", [nowIso(), courseId]);

    const created = await pool.query(
      "SELECT * FROM sf_course_modules WHERE id = $1 LIMIT 1",
      [moduleId]
    );
    return res.status(201).json(mapCourseModule(created.rows[0]));
  })
);

  app.post(
  "/courses/:id/assessments",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const courseId = normalizeText(req.params.id);
    const title = normalizeText(req.body.title);
    const instructions = normalizeOptionalText(req.body.instructions);
    const assessmentType = normalizeAssessmentType(req.body.assessmentType, "assignment");
    const weightPercent = normalizeBoundedInteger(req.body.weightPercent, 25, 0, 100);
    const dueAt = parseOptionalDeadline(req.body.dueAt);
    const durationMinutes = normalizeBoundedInteger(req.body.durationMinutes, 30, 5, 360);
    const passMark = normalizeBoundedInteger(req.body.passMark, 50, 0, 100);
    const attemptsAllowed = normalizeBoundedInteger(req.body.attemptsAllowed, 1, 1, 20);
    const isPublished =
      req.body.isPublished === undefined ? true : Boolean(req.body.isPublished);

    if (!courseId) return res.status(400).json({ error: "Course id is required" });
    if (!title) return res.status(400).json({ error: "Assessment title is required" });
    if (dueAt === "invalid") {
      return res.status(400).json({ error: "Invalid due date format" });
    }

    const course = await fetchCourseById(courseId);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canManageCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your management scope" });
    }

    let moduleId = normalizeOptionalText(req.body.moduleId);
    if (moduleId) {
      const moduleLookup = await pool.query(
        `
          SELECT id
          FROM sf_course_modules
          WHERE id = $1 AND course_id = $2
          LIMIT 1
        `,
        [moduleId, courseId]
      );
      if (!moduleLookup.rows[0]) {
        return res.status(400).json({ error: "Selected module was not found in this course" });
      }
    } else {
      moduleId = null;
    }

    const assessmentId = makeId();
    await pool.query(
      `
        INSERT INTO sf_course_assessments (
          id, course_id, module_id, title, instructions, assessment_type,
          weight_percent, due_at, duration_minutes, pass_mark, attempts_allowed,
          is_published, created_by_user_id, created_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      `,
      [
        assessmentId,
        courseId,
        moduleId,
        title,
        instructions,
        assessmentType,
        weightPercent,
        dueAt,
        durationMinutes,
        passMark,
        attemptsAllowed,
        isPublished,
        req.user.id,
        nowIso(),
        nowIso(),
      ]
    );
    await pool.query("UPDATE sf_courses SET updated_at = $1 WHERE id = $2", [nowIso(), courseId]);

    const created = await pool.query(
      `
        SELECT
          a.*,
          0::int AS question_count
        FROM sf_course_assessments a
        WHERE a.id = $1
        LIMIT 1
      `,
      [assessmentId]
    );
    return res.status(201).json(mapCourseAssessment(created.rows[0]));
  })
);

  app.post(
  "/assessments/:id/questions",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const assessmentId = normalizeText(req.params.id);
    const prompt = normalizeText(req.body.prompt);
    const questionType = normalizeQuestionType(req.body.questionType, "mcq_single");
    const points = normalizeBoundedInteger(req.body.points, 1, 1, 100);
    const hasCustomQuestionOrder = Object.prototype.hasOwnProperty.call(
      req.body,
      "questionOrder"
    );
    let questionOrder = normalizeBoundedInteger(req.body.questionOrder, 1, 1, 1000);

    if (!assessmentId) {
      return res.status(400).json({ error: "Assessment id is required" });
    }
    if (!prompt) return res.status(400).json({ error: "Question prompt is required" });

    const assessment = await fetchAssessmentById(assessmentId);
    if (!assessment || assessment.is_archived) {
      return res.status(404).json({ error: "Assessment was not found" });
    }

    const course = await fetchCourseById(assessment.course_id);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canManageCourse(req.user, course)) {
      return res.status(403).json({ error: "Course is outside your management scope" });
    }

    let options = [];
    if (Array.isArray(req.body.options)) {
      options = req.body.options.map((entry) => normalizeText(entry)).filter(Boolean);
    } else if (typeof req.body.options === "string") {
      options = req.body.options
        .split(/\r?\n/)
        .map((entry) => normalizeText(entry))
        .filter(Boolean);
    }

    if (questionType === "mcq_single" && options.length < 2) {
      return res.status(400).json({ error: "MCQ questions need at least 2 options" });
    }

    const correctAnswer = normalizeText(req.body.correctAnswer);
    if (!correctAnswer) {
      return res.status(400).json({ error: "Correct answer is required" });
    }

    if (
      questionType === "mcq_single" &&
      !options.some((entry) => entry.toLowerCase() === correctAnswer.toLowerCase())
    ) {
      return res.status(400).json({
        error: "Correct answer must match one of the provided options",
      });
    }

    if (!hasCustomQuestionOrder) {
      const maxOrder = await pool.query(
        `
          SELECT COALESCE(MAX(question_order), 0)::int AS max_order
          FROM sf_course_questions
          WHERE assessment_id = $1
        `,
        [assessmentId]
      );
      questionOrder = Number(maxOrder.rows[0]?.max_order || 0) + 1;
    }

    const questionId = makeId();
    await pool.query(
      `
        INSERT INTO sf_course_questions (
          id, assessment_id, question_order, prompt, question_type, options_json,
          correct_answer_text, points, created_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      `,
      [
        questionId,
        assessmentId,
        questionOrder,
        prompt,
        questionType,
        questionType === "mcq_single" ? options : [],
        correctAnswer,
        points,
        nowIso(),
        nowIso(),
      ]
    );

    const created = await pool.query(
      "SELECT * FROM sf_course_questions WHERE id = $1 LIMIT 1",
      [questionId]
    );
    return res.status(201).json(
      mapAssessmentQuestion(created.rows[0], { includeAnswer: true })
    );
  })
);

  app.get(
  "/assessments/:id",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const assessmentId = normalizeText(req.params.id);
    if (!assessmentId) {
      return res.status(400).json({ error: "Assessment id is required" });
    }

    const assessment = await fetchAssessmentById(assessmentId);
    if (!assessment || assessment.is_archived) {
      return res.status(404).json({ error: "Assessment was not found" });
    }

    const course = await fetchCourseById(assessment.course_id);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canAccessCourse(req.user, course)) {
      return res.status(403).json({ error: "Assessment is outside your scope" });
    }
    if (req.user.role === ROLE.STUDENT) {
      if (!course.is_published || !assessment.is_published) {
        return res.status(403).json({ error: "Assessment is not yet published" });
      }
      const enrollment = await fetchStudentCourseEnrollment(course.id, req.user.id);
      if (!enrollment) {
        return res.status(403).json({ error: "Select this course before attempting assessments." });
      }
      if (!isCourseEnrollmentActive(enrollment)) {
        return res.status(403).json({
          error: "Your course selection is pending payment/approval.",
        });
      }
    }

    const [questions, attempts] = await Promise.all([
      fetchAssessmentQuestions(assessment.id),
      req.user.role === ROLE.STUDENT
        ? fetchAssessmentAttempts(assessment.id, { studentId: req.user.id })
        : fetchAssessmentAttempts(assessment.id),
    ]);

    return res.json({
      assessment: mapCourseAssessment(assessment),
      questions: questions.map((row) =>
        mapAssessmentQuestion(row, { includeAnswer: req.user.role !== ROLE.STUDENT })
      ),
      attempts: attempts.map(mapCourseAttempt),
    });
  })
);

  app.post(
  "/assessments/:id/attempts",
  auth,
  requireRole([ROLE.STUDENT]),
  asyncRoute(async (req, res) => {
    const assessmentId = normalizeText(req.params.id);
    if (!assessmentId) {
      return res.status(400).json({ error: "Assessment id is required" });
    }

    const assessment = await fetchAssessmentById(assessmentId);
    if (!assessment || assessment.is_archived) {
      return res.status(404).json({ error: "Assessment was not found" });
    }

    const course = await fetchCourseById(assessment.course_id);
    if (!course) return res.status(404).json({ error: "Course was not found" });
    if (!canAccessCourse(req.user, course)) {
      return res.status(403).json({ error: "Assessment is outside your scope" });
    }
    if (!course.is_published || !assessment.is_published) {
      return res.status(403).json({ error: "Assessment is not yet published" });
    }
    const enrollment = await fetchStudentCourseEnrollment(course.id, req.user.id);
    if (!enrollment) {
      return res.status(403).json({ error: "Select this course before submitting attempts." });
    }
    if (!isCourseEnrollmentActive(enrollment)) {
      return res.status(403).json({
        error: "Your course selection is pending payment/approval.",
      });
    }

    const attemptsSoFar = await countStudentAssessmentAttempts(assessment.id, req.user.id);
    if (attemptsSoFar >= Number(assessment.attempts_allowed || 1)) {
      return res.status(400).json({
        error: `Attempt limit reached (${assessment.attempts_allowed} max).`,
      });
    }

    const questions = await fetchAssessmentQuestions(assessment.id);
    if (!questions.length) {
      return res.status(400).json({ error: "Assessment has no questions yet" });
    }

    const rawAnswers =
      req.body.answers && typeof req.body.answers === "object" ? req.body.answers : {};

    let score = 0;
    let maxScore = 0;
    const savedAnswers = {};

    for (const question of questions) {
      const points = Number(question.points || 1);
      maxScore += points;
      const answerValue = normalizeText(rawAnswers[question.id]);
      savedAnswers[question.id] = answerValue;

      const expected = normalizeText(question.correct_answer_text).toLowerCase();
      if (answerValue && answerValue.toLowerCase() === expected) {
        score += points;
      }
    }

    const percent = maxScore ? Math.round((score / maxScore) * 100) : 0;
    const passed = percent >= Number(assessment.pass_mark || 50);
    const feedback = passed
      ? "Great attempt. You met the pass mark."
      : "Attempt submitted. Review the course materials and try again.";

    const attemptId = makeId();
    await pool.query(
      `
        INSERT INTO sf_course_attempts (
          id, course_id, assessment_id, student_id, answers_json, score, max_score,
          percent, passed, feedback, submitted_at, created_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      `,
      [
        attemptId,
        course.id,
        assessment.id,
        req.user.id,
        savedAnswers,
        score,
        maxScore,
        percent,
        passed,
        feedback,
        nowIso(),
        nowIso(),
        nowIso(),
      ]
    );

    safeAudit({
      actorUserId: req.user.id,
      actorRole: req.user.role,
      eventType: "assessment.attempt_submitted",
      status: "success",
      entityType: "assessment",
      entityId: assessment.id,
      summary: `Student submitted attempt for "${assessment.title}".`,
      requestMethod: req.method,
      requestPath: req.originalUrl || req.path,
      requestIp: requestIp(req),
      metadata: {
        score,
        maxScore,
        percent,
        passed,
      },
    });

    const attempt = await pool.query(
      `
        SELECT
          a.*,
          u.name AS student_name,
          ass.title AS assessment_title
        FROM sf_course_attempts a
        JOIN sf_users u ON u.id = a.student_id
        JOIN sf_course_assessments ass ON ass.id = a.assessment_id
        WHERE a.id = $1
        LIMIT 1
      `,
      [attemptId]
    );

    return res.status(201).json(mapCourseAttempt(attempt.rows[0]));
  })
);

  app.get(
  "/course-bundles",
  auth,
  requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const bundles = await listScopedCourseBundles(req.user, {
      onlyPublished: req.user.role === ROLE.STUDENT,
    });
    const bundleIds = bundles.map((bundle) => bundle.id);
    if (!bundleIds.length) return res.json([]);

    const itemsResult = await pool.query(
      `
        SELECT
          i.bundle_id,
          c.*,
          creator.name AS created_by_name,
          s.name AS school_name,
          0::int AS module_count,
          0::int AS assessment_count,
          0::int AS enrolled_count,
          FALSE AS has_enrollments
        FROM sf_course_bundle_items i
        JOIN sf_courses c ON c.id = i.course_id
        JOIN sf_users creator ON creator.id = c.created_by_user_id
        LEFT JOIN sf_schools s ON s.id = c.school_id
        WHERE i.bundle_id = ANY($1::uuid[])
          AND c.is_archived = FALSE
          AND ($2::boolean = FALSE OR c.is_published = TRUE)
      `,
      [bundleIds, req.user.role === ROLE.STUDENT]
    );

    const byBundle = new Map();
    for (const item of itemsResult.rows) {
      if (!byBundle.has(item.bundle_id)) byBundle.set(item.bundle_id, []);
      byBundle.get(item.bundle_id).push(mapCourse(item));
    }

    return res.json(
      bundles.map((bundle) => ({
        ...mapCourseBundle(bundle),
        courses: byBundle.get(bundle.id) || [],
      }))
    );
  })
);

  app.post(
  "/course-bundles",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const title = normalizeText(req.body.title);
    const description = normalizeOptionalText(req.body.description);
    const discountPercent = normalizeBoundedInteger(req.body.discountPercent, 10, 0, 90);
    const isPublished =
      req.body.isPublished === undefined ? true : Boolean(req.body.isPublished);
    const priceKobo = Math.max(
      0,
      Math.round(Number(req.body.priceKobo ?? Number(req.body.priceNaira || 0) * 100) || 0)
    );

    if (!title) return res.status(400).json({ error: "Bundle title is required" });

    let schoolId = null;
    let stateName = null;
    if (req.user.role === ROLE.SCHOOL) {
      if (!req.user.school_id) {
        return res.status(400).json({ error: "School account is missing school scope" });
      }
      schoolId = req.user.school_id;
      stateName = req.user.state_name || null;
    } else if (req.user.role === ROLE.STATE) {
      if (!req.user.state_name) {
        return res.status(400).json({ error: "State account is missing state scope" });
      }
      stateName = req.user.state_name;
    }

    const id = makeId();
    await pool.query(
      `
        INSERT INTO sf_course_bundles (
          id, title, description, owner_role, created_by_user_id,
          school_id, state_name, discount_percent, price_kobo, is_published,
          created_at, updated_at
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
      `,
      [
        id,
        title,
        description,
        req.user.role,
        req.user.id,
        schoolId,
        stateName,
        discountPercent,
        priceKobo,
        isPublished,
        nowIso(),
        nowIso(),
      ]
    );
    const created = await fetchCourseBundleById(id);
    return res.status(201).json(mapCourseBundle(created));
  })
);

  app.post(
  "/course-bundles/:id/items",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const bundleId = normalizeText(req.params.id);
    const courseIds = normalizeIdArray(req.body.courseIds);
    const replaceMode = req.body.replace !== false;

    if (!bundleId) return res.status(400).json({ error: "Bundle id is required" });
    if (!courseIds.length) return res.status(400).json({ error: "Select at least one course" });

    const bundle = await fetchCourseBundleById(bundleId);
    if (!bundle) return res.status(404).json({ error: "Bundle was not found" });
    if (!canManageBundle(req.user, bundle)) {
      return res.status(403).json({ error: "Bundle is outside your management scope" });
    }

    const courses = [];
    for (const courseId of courseIds) {
      const course = await fetchCourseById(courseId);
      if (!course || !canManageCourse(req.user, course)) {
        return res.status(403).json({ error: "One or more courses are outside your scope" });
      }
      courses.push(course);
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (replaceMode) {
        await client.query("DELETE FROM sf_course_bundle_items WHERE bundle_id = $1", [bundleId]);
      }
      for (const course of courses) {
        await client.query(
          `
            INSERT INTO sf_course_bundle_items (bundle_id, course_id, created_at)
            VALUES ($1,$2,$3)
            ON CONFLICT (bundle_id, course_id) DO NOTHING
          `,
          [bundleId, course.id, nowIso()]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    return res.json({
      ok: true,
      bundle: mapCourseBundle(await fetchCourseBundleById(bundleId)),
      courses: (await fetchBundleCourses(bundleId)).map(mapCourse),
    });
  })
);

  app.post(
  "/course-bundles/:id/select",
  auth,
  requireRole([ROLE.STUDENT]),
  asyncRoute(async (req, res) => {
    const bundleId = normalizeText(req.params.id);
    if (!bundleId) return res.status(400).json({ error: "Bundle id is required" });

    const bundle = await fetchCourseBundleById(bundleId);
    if (!bundle) return res.status(404).json({ error: "Bundle was not found" });
    if (!canAccessCourse(req.user, bundle) || !bundle.is_published) {
      return res.status(403).json({ error: "Bundle is outside your selection scope" });
    }

    const bundleCourses = (await fetchBundleCourses(bundleId)).filter(
      (course) => course.is_published && canAccessCourse(req.user, course)
    );
    if (!bundleCourses.length) {
      return res.status(400).json({ error: "Bundle has no available courses to select" });
    }

    const sumCoursePriceKobo = bundleCourses.reduce(
      (sum, course) => sum + Number(course.price_kobo || 0),
      0
    );
    const discountedKobo = Math.max(
      0,
      Math.round(sumCoursePriceKobo * (1 - Number(bundle.discount_percent || 0) / 100))
    );
    const bundlePriceKobo = Math.max(Number(bundle.price_kobo || 0), discountedKobo);

    const paymentMode = normalizeOptionalText(req.body.paymentMode);
    const paymentReference = normalizeOptionalText(req.body.paymentReference);
    const paymentEvidenceUrl = normalizeOptionalText(req.body.paymentEvidenceUrl);
    const paymentStatus =
      bundlePriceKobo > 0
        ? paymentMode
          ? "pending_confirmation"
          : "pending_payment"
        : "active";

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const course of bundleCourses) {
        await client.query(
          `
            INSERT INTO sf_course_enrollments (
              id, course_id, student_id, assigned_by_user_id, enrollment_type, payment_status,
              payment_mode, payment_reference, payment_evidence_url, paid_amount_kobo,
              created_at, updated_at
            )
            VALUES ($1,$2,$3,NULL,'bundle_selected',$4,$5,$6,$7,0,$8,$9)
            ON CONFLICT (course_id, student_id)
            DO UPDATE
            SET
              enrollment_type = EXCLUDED.enrollment_type,
              payment_status = CASE
                WHEN sf_course_enrollments.payment_status = 'active' THEN 'active'
                ELSE EXCLUDED.payment_status
              END,
              payment_mode = EXCLUDED.payment_mode,
              payment_reference = EXCLUDED.payment_reference,
              payment_evidence_url = EXCLUDED.payment_evidence_url,
              updated_at = EXCLUDED.updated_at
          `,
          [
            makeId(),
            course.id,
            req.user.id,
            paymentStatus,
            paymentMode,
            paymentReference,
            paymentEvidenceUrl,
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

    return res.status(201).json({
      ok: true,
      bundleId,
      selectedCourses: bundleCourses.length,
      paymentStatus,
      bundlePriceNaira: bundlePriceKobo / 100,
      discountPercent: Number(bundle.discount_percent || 0),
    });
  })
);


}

module.exports = { registerCoursesRoutes };
