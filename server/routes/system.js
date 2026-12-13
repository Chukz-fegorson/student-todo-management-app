/**
 * System/bootstrap routes.
 *
 * Endpoints:
 *   GET /
 *   GET /health
 */

function registerSystemRoutes(deps) {
  const { app, asyncRoute, pool } = deps;

  app.get("/", (req, res) => {
    res.json({ ok: true, message: "StudyFlow backend is running" });
  });

  app.get(
    "/health",
    asyncRoute(async (req, res) => {
      await pool.query("SELECT 1 AS ok");
      res.json({ ok: true });
    })
  );
}

module.exports = { registerSystemRoutes };
