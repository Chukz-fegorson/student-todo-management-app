/**
 * Directory/read-only listing routes for students and schools.
 *
 * Endpoints:
 *   GET /students
 *   GET /schools
 *   GET /directory/schools
 */

function registerDirectoryRoutes(deps) {
  const {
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
    normalizeOptionalText,
    pool,
  } = deps;

  app.get(
    "/students",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const students = await listScopedStudents(req.user, {
        studentId: req.query.studentId,
        schoolId: req.query.schoolId,
        lga: req.query.lga,
        state: req.query.state,
      });

      const ids = students.map((student) => student.id);
      const tasks = await fetchTasksByStudentIds(ids);

      const defaultStats = {
        totalTasks: 0,
        submittedTasks: 0,
        gradedTasks: 0,
        avgProgress: 0,
        avgEffectiveProgress: 0,
      };

      const statsMap = new Map();
      for (const id of ids) {
        statsMap.set(id, { ...defaultStats, progressSum: 0, effectiveSum: 0 });
      }

      for (const task of tasks) {
        const stats = statsMap.get(task.student_id);
        if (!stats) continue;

        stats.totalTasks += 1;
        stats.progressSum += Number(task.progress) || 0;
        stats.effectiveSum += computeEffectiveProgress(task.progress, task.grade);
        if (task.status === "Submitted") stats.submittedTasks += 1;
        if (task.grade) stats.gradedTasks += 1;
      }

      const payload = students.map((studentRow) => {
        const stats = statsMap.get(studentRow.id) || { ...defaultStats };
        const total = stats.totalTasks || 0;

        return {
          ...mapUser(studentRow),
          totalTasks: total,
          submittedTasks: stats.submittedTasks || 0,
          gradedTasks: stats.gradedTasks || 0,
          avgProgress: total ? Math.round(stats.progressSum / total) : 0,
          avgEffectiveProgress: total ? Math.round(stats.effectiveSum / total) : 0,
        };
      });

      res.json(payload);
    })
  );

  app.get(
    "/schools",
    auth,
    requireRole([ROLE.STUDENT, ROLE.SCHOOL, ROLE.STATE, ROLE.FEDERAL]),
    asyncRoute(async (req, res) => {
      const schools = await listScopedSchools(req.user, {
        state: req.query.state,
        lga: req.query.lga,
      });

      res.json(
        schools.map((row) => ({
          id: row.id,
          name: row.name,
          stateName: row.state_name,
          lgaName: row.lga_name,
          ownerUserId: row.owner_user_id || null,
          studentCount: row.student_count || 0,
          taskCount: row.task_count || 0,
          createdAt: row.created_at,
        }))
      );
    })
  );

  app.get(
    "/directory/schools",
    asyncRoute(async (req, res) => {
      const stateFilter = normalizeOptionalText(req.query.state);
      const lgaFilter = normalizeOptionalText(req.query.lga);
      const params = [];
      const clauses = ["1=1"];

      if (stateFilter) {
        params.push(stateFilter.toLowerCase());
        clauses.push(`LOWER(state_name) = $${params.length}`);
      }
      if (lgaFilter) {
        params.push(lgaFilter.toLowerCase());
        clauses.push(`LOWER(lga_name) = $${params.length}`);
      }

      const query = `
        SELECT id, name, state_name, lga_name, created_at
        FROM sf_schools
        WHERE ${clauses.join(" AND ")}
        ORDER BY state_name, lga_name, name
        LIMIT 1000
      `;
      const result = await pool.query(query, params);
      res.json(
        result.rows.map((row) => ({
          id: row.id,
          name: row.name,
          stateName: row.state_name,
          lgaName: row.lga_name,
          createdAt: row.created_at,
        }))
      );
    })
  );
}

module.exports = { registerDirectoryRoutes };
