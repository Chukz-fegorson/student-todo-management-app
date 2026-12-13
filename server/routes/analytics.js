/**
 * Analytics routes.
 */

function registerAnalyticsRoutes(deps) {
  const {
    APP_BASE_URL,
    AUTH_DEBUG_RESET,
    GRADE_SCORE_MAP,
    JITSI_BASE_URL,
    RESET_PASSWORD_TOKEN_TTL_MINUTES,
    ROLE,
    STATUS,
    app,
    asyncRoute,
    auth,
    buildAuthRateLimitKey,
    buildMeetingCalendarIcs,
    buildStudentCgpaSummary,
    canAccessCourse,
    canAccessTask,
    canManageBundle,
    canManageCourse,
    canTransitionStatus,
    canonicalStatus,
    clearAuthFailures,
    computeEffectiveProgress,
    countStudentAssessmentAttempts,
    crypto,
    deriveActionClientKey,
    fetchActionItemById,
    fetchActionItemsByUser,
    fetchAssessmentAttempts,
    fetchAssessmentById,
    fetchAssessmentQuestions,
    fetchBundleCourses,
    fetchCourseAssessments,
    fetchCourseBundleById,
    fetchCourseById,
    fetchCourseEnrollments,
    fetchCourseModules,
    fetchMeetingById,
    fetchMeetingParticipants,
    fetchStudentCourseEnrollment,
    fetchTaskById,
    fetchTasksByStudentIds,
    filterAccessibleStudentIds,
    findUserById,
    getAuthRateLimitState,
    hashResetToken,
    isAllowedCreateStatus,
    isCourseEnrollmentActive,
    isMeetingParticipant,
    isSubmittedStatus,
    isUnder18Dob,
    listAccessibleUsers,
    listMeetingsForUser,
    listScopedCourseBundles,
    listScopedCourses,
    listScopedSchools,
    listScopedStudents,
    makeId,
    makeParentLinkCode,
    mapActionItem,
    mapAssessmentQuestion,
    mapCourse,
    mapCourseAssessment,
    mapCourseAttempt,
    mapCourseBundle,
    mapCourseModule,
    mapMeeting,
    mapMessage,
    mapNotification,
    mapTask,
    mapUser,
    normalizeActionClientKey,
    normalizeAssessmentType,
    normalizeBoundedInteger,
    normalizeCategory,
    normalizeCourseEnrollmentStatus,
    normalizeCourseOwnerRole,
    normalizeCoursePricingType,
    normalizeEmail,
    normalizeIdArray,
    normalizeOptionalText,
    normalizePriority,
    normalizeProgress,
    normalizeQuestionType,
    normalizeReminderOffsets,
    normalizeRole,
    normalizeStatus,
    normalizeText,
    nowIso,
    parseOptionalDeadline,
    pool,
    recordAuthFailure,
    registerAuthRoutes,
    registerCollaborationRoutes,
    registerCoursesRoutes,
    registerDirectoryRoutes,
    registerNotificationsRoutes,
    registerTasksRoutes,
    rejectTooManyAttempts,
    requestIp,
    requireRole,
    safeAudit,
    safeNotify,
    signToken,
    validatePrivilegedSignupKey,
  } = deps;

  app.get(
  "/analytics/overview",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const scopedStudents = await listScopedStudents(req.user, {
      schoolId: req.query.schoolId,
      lga: req.query.lga,
      state: req.query.state,
    });
    const studentIds = scopedStudents.map((student) => student.id);
    const tasks = await fetchTasksByStudentIds(studentIds);
    const schools = await listScopedSchools(req.user, {
      lga: req.query.lga,
      state: req.query.state,
    });

    let submittedCount = 0;
    let gradedCount = 0;
    let progressSum = 0;
    let effectiveSum = 0;

    for (const task of tasks) {
      if (task.status === "Submitted") submittedCount += 1;
      if (task.grade) gradedCount += 1;
      progressSum += Number(task.progress) || 0;
      effectiveSum += computeEffectiveProgress(task.progress, task.grade);
    }

    const schoolsByLgaMap = {};
    for (const school of schools) {
      const key = school.lga_name || "Unspecified";
      if (!schoolsByLgaMap[key]) {
        schoolsByLgaMap[key] = {
          lgaName: key,
          schoolsCount: 0,
          studentsCount: 0,
          tasksCount: 0,
        };
      }
      schoolsByLgaMap[key].schoolsCount += 1;
      schoolsByLgaMap[key].studentsCount += Number(school.student_count) || 0;
      schoolsByLgaMap[key].tasksCount += Number(school.task_count) || 0;
    }

    const tasksCount = tasks.length;

    res.json({
      role: req.user.role,
      scopeState: req.user.state_name || null,
      studentsCount: scopedStudents.length,
      schoolsCount: schools.length,
      tasksCount,
      submittedCount,
      gradedCount,
      avgProgress: tasksCount ? Math.round(progressSum / tasksCount) : 0,
      avgEffectiveProgress: tasksCount
        ? Math.round(effectiveSum / tasksCount)
        : 0,
      schoolsByLga: Object.values(schoolsByLgaMap).sort((a, b) =>
        a.lgaName.localeCompare(b.lgaName)
      ),
    });
  })
);

  app.get(
  "/analytics/scorecard",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const requestedDays = Number(req.query.days);
    const windowDays = Number.isFinite(requestedDays)
      ? Math.max(7, Math.min(365, Math.round(requestedDays)))
      : 30;
    const windowStart = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();

    const scopedSchools = await listScopedSchools(req.user, {});
    const scopedSchoolIds = scopedSchools.map((row) => row.id);
    const requireSchoolScope = req.user.role !== ROLE.FEDERAL;
    if (requireSchoolScope && !scopedSchoolIds.length) {
      return res.json({
        windowDays,
        schoolCount: 0,
        feeMetrics: {
          invoicesIssued: 0,
          invoicesPaid: 0,
          paidRate: 0,
          issuedAmountNaira: 0,
          paidAmountNaira: 0,
        },
        marketMetrics: {
          ordersTotal: 0,
          ordersCompleted: 0,
          completionRate: 0,
          grossVolumeNaira: 0,
          platformRevenueNaira: 0,
          sellerNetNaira: 0,
        },
        disputeMetrics: {
          openDisputes: 0,
          totalDisputes: 0,
        },
      });
    }

    const feeParams = [windowStart];
    const feeClauses = ["i.created_at >= $1"];
    if (requireSchoolScope) {
      feeParams.push(scopedSchoolIds);
      feeClauses.push(`i.school_id = ANY($${feeParams.length}::uuid[])`);
    }
    const feeResult = await pool.query(
      `
        SELECT
          COUNT(*)::int AS invoices_issued,
          SUM(CASE WHEN i.status = 'Paid' THEN 1 ELSE 0 END)::int AS invoices_paid,
          COALESCE(SUM(i.amount_kobo), 0)::bigint AS issued_amount_kobo,
          COALESCE(SUM(CASE WHEN i.status = 'Paid' THEN i.amount_kobo ELSE 0 END), 0)::bigint AS paid_amount_kobo
        FROM sf_fee_invoices i
        WHERE ${feeClauses.join(" AND ")}
      `,
      feeParams
    );

    const marketParams = [windowStart];
    const marketClauses = ["o.created_at >= $1"];
    if (requireSchoolScope) {
      marketParams.push(scopedSchoolIds);
      marketClauses.push(
        `(seller.school_id = ANY($${marketParams.length}::uuid[]) OR buyer.school_id = ANY($${marketParams.length}::uuid[]))`
      );
    }
    const marketResult = await pool.query(
      `
        SELECT
          COUNT(*)::int AS orders_total,
          SUM(CASE WHEN o.status = 'Completed' THEN 1 ELSE 0 END)::int AS orders_completed,
          COALESCE(SUM(o.total_amount_kobo), 0)::bigint AS gross_volume_kobo,
          COALESCE(SUM(o.platform_fee_kobo), 0)::bigint AS platform_fee_kobo,
          COALESCE(SUM(o.seller_net_kobo), 0)::bigint AS seller_net_kobo
        FROM sf_market_orders o
        JOIN sf_users seller ON seller.id = o.seller_user_id
        JOIN sf_users buyer ON buyer.id = o.buyer_user_id
        WHERE ${marketClauses.join(" AND ")}
      `,
      marketParams
    );

    const disputeParams = [windowStart];
    const disputeClauses = ["d.created_at >= $1"];
    if (requireSchoolScope) {
      disputeParams.push(scopedSchoolIds);
      disputeClauses.push(`seller.school_id = ANY($${disputeParams.length}::uuid[])`);
    }
    const disputeResult = await pool.query(
      `
        SELECT
          COUNT(*)::int AS total_disputes,
          SUM(CASE WHEN d.status = 'Open' THEN 1 ELSE 0 END)::int AS open_disputes
        FROM sf_market_disputes d
        JOIN sf_market_orders o ON o.id = d.order_id
        JOIN sf_users seller ON seller.id = o.seller_user_id
        WHERE ${disputeClauses.join(" AND ")}
      `,
      disputeParams
    );

    const fees = feeResult.rows[0] || {};
    const market = marketResult.rows[0] || {};
    const disputes = disputeResult.rows[0] || {};

    const invoicesIssued = Number(fees.invoices_issued || 0);
    const invoicesPaid = Number(fees.invoices_paid || 0);
    const ordersTotal = Number(market.orders_total || 0);
    const ordersCompleted = Number(market.orders_completed || 0);

    return res.json({
      windowDays,
      schoolCount: scopedSchools.length,
      feeMetrics: {
        invoicesIssued,
        invoicesPaid,
        paidRate: invoicesIssued
          ? Math.round((invoicesPaid / invoicesIssued) * 100)
          : 0,
        issuedAmountNaira: Number(fees.issued_amount_kobo || 0) / 100,
        paidAmountNaira: Number(fees.paid_amount_kobo || 0) / 100,
      },
      marketMetrics: {
        ordersTotal,
        ordersCompleted,
        completionRate: ordersTotal
          ? Math.round((ordersCompleted / ordersTotal) * 100)
          : 0,
        grossVolumeNaira: Number(market.gross_volume_kobo || 0) / 100,
        platformRevenueNaira: Number(market.platform_fee_kobo || 0) / 100,
        sellerNetNaira: Number(market.seller_net_kobo || 0) / 100,
      },
      disputeMetrics: {
        openDisputes: Number(disputes.open_disputes || 0),
        totalDisputes: Number(disputes.total_disputes || 0),
      },
    });
  })
);

  app.get(
  "/analytics/intelligence",
  auth,
  requireRole([ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
  asyncRoute(async (req, res) => {
    const requestedDays = Number(req.query.days);
    const windowDays = Number.isFinite(requestedDays)
      ? Math.max(7, Math.min(365, Math.round(requestedDays)))
      : 30;
    const now = Date.now();
    const windowMs = windowDays * 24 * 60 * 60 * 1000;
    const currentStart = now - windowMs;
    const previousStart = now - windowMs * 2;

    const scopedStudents = await listScopedStudents(req.user, {
      schoolId: req.query.schoolId,
      lga: req.query.lga,
      state: req.query.state,
    });
    const studentIds = scopedStudents.map((student) => student.id);
    const tasks = await fetchTasksByStudentIds(studentIds);

    const updatedAt = (task) =>
      new Date(task.updated_at || task.created_at || 0).getTime() || 0;
    const currentTasks = tasks.filter((task) => updatedAt(task) >= currentStart);
    const previousTasks = tasks.filter(
      (task) => updatedAt(task) >= previousStart && updatedAt(task) < currentStart
    );

    const isOverdue = (task) =>
      !!task.deadline &&
      new Date(task.deadline).getTime() < now &&
      !["Done", "Graded"].includes(task.status);
    const isSubmitted = (task) =>
      ["Submitted", "Graded", "Done"].includes(task.status);
    const isAwaitingReview = (task) => task.status === "Submitted";

    const summarize = (rows) => {
      const total = rows.length;
      const overdue = rows.filter(isOverdue).length;
      const backlog = rows.filter(isAwaitingReview).length;
      const submitted = rows.filter(isSubmitted).length;
      const progressSum = rows.reduce(
        (sum, task) =>
          sum + computeEffectiveProgress(task.progress, task.grade),
        0
      );
      return {
        total,
        overdue,
        backlog,
        submitted,
        submissionRate: total ? Math.round((submitted / total) * 100) : 0,
        avgProgress: total ? Math.round(progressSum / total) : 0,
      };
    };

    const current = summarize(currentTasks);
    const previous = summarize(previousTasks);

    const trend = (id, label, currentValue, previousValue, unit, higherIsBetter) => {
      const deltaValue = currentValue - previousValue;
      let tone = "stable";
      if (deltaValue !== 0) {
        tone = (deltaValue > 0) === higherIsBetter ? "improving" : "worsening";
      }
      return { id, label, currentValue, previousValue, deltaValue, unit, tone };
    };

    const trends = [
      trend(
        "effective-progress",
        "Avg effective progress",
        current.avgProgress,
        previous.avgProgress,
        "%",
        true
      ),
      trend(
        "submission-rate",
        "Submission rate",
        current.submissionRate,
        previous.submissionRate,
        "%",
        true
      ),
      trend(
        "overdue",
        "Overdue tasks",
        current.overdue,
        previous.overdue,
        "tasks",
        false
      ),
      trend(
        "review-backlog",
        "Awaiting review",
        current.backlog,
        previous.backlog,
        "tasks",
        false
      ),
    ];

    const alerts = [];
    if (current.overdue > 0) {
      alerts.push({
        id: "alert-overdue",
        severity: current.overdue >= 5 ? "critical" : "elevated",
        signal: "Deadline pressure",
        title: `${current.overdue} overdue task${current.overdue === 1 ? "" : "s"} in scope`,
        summary:
          "Tasks past their deadline without a final grade are reducing the reliability of the current progress picture.",
        recommendation:
          "Review the overdue list with the responsible students and agree a recovery deadline this week.",
      });
    }
    if (current.backlog > 0) {
      alerts.push({
        id: "alert-review-backlog",
        severity: current.backlog >= 10 ? "elevated" : "watch",
        signal: "Review backlog",
        title: `${current.backlog} submission${current.backlog === 1 ? "" : "s"} awaiting review`,
        summary:
          "Submitted work is waiting for feedback, which delays the grade-weighted progress signal.",
        recommendation:
          "Clear the oldest submissions first and add feedback so students can act on it.",
      });
    }
    if (current.total > 0 && current.avgProgress < 50) {
      alerts.push({
        id: "alert-low-progress",
        severity: "elevated",
        signal: "Progress risk",
        title: "Average effective progress is below 50%",
        summary:
          "The current scope is trending behind the expected pace for this window.",
        recommendation:
          "Pick the lowest-progress students from the intervention queue and assign a short, measurable recovery task.",
      });
    }
    if (current.total === 0 && scopedStudents.length > 0) {
      alerts.push({
        id: "alert-no-activity",
        severity: "watch",
        signal: "No recent activity",
        title: "No task activity recorded in this window",
        summary:
          "Students are in scope but no task updates were captured during the selected window.",
        recommendation:
          "Confirm that tasks are being created or updated, then refresh the dashboard.",
      });
    }

    const studentById = new Map(
      scopedStudents.map((student) => [student.id, student])
    );
    const groupKey = (task) => {
      if (req.user.role === ROLE.SCHOOL) return task.student_id;
      const student = studentById.get(task.student_id);
      return student?.school_id || `state:${student?.state_name || "unknown"}`;
    };
    const groups = new Map();
    for (const task of tasks) {
      const key = groupKey(task);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(task);
    }

    const interventionQueue = [];
    for (const [key, rows] of groups) {
      const stats = summarize(rows);
      const firstTask = rows[0];
      const student = studentById.get(firstTask.student_id);
      const isStudentScope = req.user.role === ROLE.SCHOOL;
      const label = isStudentScope
        ? student?.name || "Student"
        : student?.school_name || student?.state_name || "School group";
      const distinctStudents = new Set(rows.map((task) => task.student_id)).size;
      const riskScore = Math.min(
        100,
        Math.round(
          stats.overdue * 25 +
            stats.backlog * 15 +
            Math.max(0, 60 - stats.avgProgress) * 0.6 +
            (stats.total ? 0 : 20)
        )
      );
      const riskLevel =
        riskScore >= 70
          ? "critical"
          : riskScore >= 45
            ? "elevated"
            : riskScore >= 25
              ? "watch"
              : "healthy";
      if (riskLevel === "healthy") continue;

      const recommendation =
        stats.overdue > 0
          ? "Resolve overdue work and confirm a recovery plan."
          : stats.backlog > 0
            ? "Review submitted work so students receive feedback."
            : "Agree one measurable improvement task for this window.";

      interventionQueue.push({
        id: `queue-${key}`,
        label,
        scopeType: isStudentScope ? "student" : "school",
        schoolName: student?.school_name || null,
        lgaName: student?.lga_name || null,
        stateName: student?.state_name || null,
        studentCount: isStudentScope ? 1 : distinctStudents,
        taskCount: stats.total,
        overdueCount: stats.overdue,
        submittedBacklogCount: stats.backlog,
        avgEffectiveProgress: stats.avgProgress,
        riskScore,
        riskLevel,
        recommendation,
      });
    }
    interventionQueue.sort((a, b) => b.riskScore - a.riskScore);

    return res.json({
      windowDays,
      generatedAt: new Date().toISOString(),
      trends,
      alerts,
      interventionQueue: interventionQueue.slice(0, 12),
    });
  })
);

registerDirectoryRoutes({
  app,
  auth,
  asyncRoute,
  requireRole,
  ROLE,
  listScopedStudents,
  fetchTasksByStudentIds,
  computeEffectiveProgress,
  mapUser,
  listScopedSchools,
});

registerAuthRoutes({
  app,
  asyncRoute,
  auth,
  normalizeText,
  normalizeOptionalText,
  normalizeEmail,
  normalizeRole,
  ROLE,
  buildAuthRateLimitKey,
  getAuthRateLimitState,
  rejectTooManyAttempts,
  recordAuthFailure,
  clearAuthFailures,
  validatePrivilegedSignupKey,
  requestIp,
  pool,
  makeId,
  makeParentLinkCode,
  nowIso,
  findUserById,
  signToken,
  safeAudit,
  mapUser,
  hashResetToken,
  RESET_PASSWORD_TOKEN_TTL_MINUTES,
  AUTH_DEBUG_RESET,
  APP_BASE_URL,
  isUnder18Dob,
});

registerCoursesRoutes({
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
});

registerCollaborationRoutes({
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
});

registerNotificationsRoutes({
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
});

registerTasksRoutes({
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
});


}

module.exports = { registerAnalyticsRoutes };
