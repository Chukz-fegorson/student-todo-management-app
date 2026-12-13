/**
 * System/bootstrap routes.
 *
 * Endpoints:
 *   GET /
 *   GET /health
 *   POST /system/seed-demo-accounts  (protected by SEED_DEMO_SECRET)
 */

const crypto = require("node:crypto");

const PASSWORD = process.env.SMOKE_PASSWORD || "password";

const ACCOUNTS = {
  federal: {
    email: "ministry@studyflow.com",
    name: "Federal Ministry of Education",
    role: "federal",
  },
  state: {
    email: "lagos@studyflow.com",
    name: "Lagos State Ministry of Education",
    role: "state",
    state_name: "Lagos",
  },
  school: {
    email: "ikejasecondaryschool1lagos@studyflow.com",
    name: "Ikeja Secondary School 1",
    role: "school",
    state_name: "Lagos",
    lga_name: "Ikeja",
  },
  student: {
    email: "ada.okeke@studyflow.com",
    name: "Ada Okeke",
    role: "student",
    state_name: "Lagos",
    lga_name: "Ikeja",
    grade_level: "SS2",
    date_of_birth: "2010-06-15",
  },
  parent: {
    email: "chinedu.okeke.parent@studyflow.com",
    name: "Chinedu Okeke",
    role: "parent",
    state_name: "Lagos",
    lga_name: "Ikeja",
  },
};

function hashPassword(password) {
  // Use bcryptjs synchronously for deterministic seeding.
  const bcrypt = require("bcryptjs");
  return bcrypt.hashSync(password, 10);
}

function makeLinkCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 8; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function getDeployedCommit() {
  return (
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.RENDER_GIT_COMMIT ||
    "unknown"
  );
}

function registerSystemRoutes(deps) {
  const { app, asyncRoute, pool } = deps;

  app.get("/", (req, res) => {
    res.json({
      ok: true,
      message: "StudyFlow backend is running",
      commit: getDeployedCommit(),
    });
  });

  app.get("/version", (req, res) => {
    res.json({
      ok: true,
      commit: getDeployedCommit(),
      nodeEnv: process.env.NODE_ENV || "development",
      timestamp: new Date().toISOString(),
    });
  });

  app.get(
    "/health",
    asyncRoute(async (req, res) => {
      await pool.query("SELECT 1 AS ok");
      res.json({ ok: true });
    })
  );

  app.post(
    "/system/seed-demo-accounts",
    asyncRoute(async (req, res) => {
      const seedSecret = process.env.SEED_DEMO_SECRET;
      if (!seedSecret) {
        return res.status(503).json({
          error: "Seed endpoint is disabled. Set SEED_DEMO_SECRET to enable it.",
        });
      }
      const provided = req.headers["x-seed-secret"] || req.body?.secret;
      if (provided !== seedSecret) {
        return res.status(401).json({ error: "Invalid seed secret" });
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const passwordHash = hashPassword(PASSWORD);
        const created = [];

        // Federal
        let federalId = await findUser(client, ACCOUNTS.federal.email);
        if (!federalId) {
          federalId = crypto.randomUUID();
          await client.query(
            `INSERT INTO sf_users (id, name, email, password_hash, role)
             VALUES ($1, $2, $3, $4, $5)`,
            [federalId, ACCOUNTS.federal.name, ACCOUNTS.federal.email, passwordHash, ACCOUNTS.federal.role]
          );
          created.push({ role: "federal", email: ACCOUNTS.federal.email, password: PASSWORD });
        }

        // State
        let stateId = await findUser(client, ACCOUNTS.state.email);
        if (!stateId) {
          stateId = crypto.randomUUID();
          await client.query(
            `INSERT INTO sf_users (id, name, email, password_hash, role, state_name, address_line)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [stateId, ACCOUNTS.state.name, ACCOUNTS.state.email, passwordHash, ACCOUNTS.state.role, ACCOUNTS.state.state_name, `${ACCOUNTS.state.state_name} State Secretariat`]
          );
          created.push({ role: "state", email: ACCOUNTS.state.email, password: PASSWORD });
        }

        // School
        let schoolId = await findSchool(client, ACCOUNTS.school.name, ACCOUNTS.school.state_name, ACCOUNTS.school.lga_name);
        if (!schoolId) {
          schoolId = crypto.randomUUID();
          await client.query(
            `INSERT INTO sf_schools (id, name, state_name, lga_name, status)
             VALUES ($1, $2, $3, $4, 'active')`,
            [schoolId, ACCOUNTS.school.name, ACCOUNTS.school.state_name, ACCOUNTS.school.lga_name]
          );
        }

        // School owner
        let ownerId = await findUser(client, ACCOUNTS.school.email);
        if (!ownerId) {
          ownerId = crypto.randomUUID();
          await client.query(
            `INSERT INTO sf_users (id, name, email, password_hash, role, school_id, state_name, lga_name, address_line)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [ownerId, ACCOUNTS.school.name, ACCOUNTS.school.email, passwordHash, ACCOUNTS.school.role, schoolId, ACCOUNTS.school.state_name, ACCOUNTS.school.lga_name, `${ACCOUNTS.school.lga_name}, ${ACCOUNTS.school.state_name}`]
          );
          created.push({ role: "school", email: ACCOUNTS.school.email, password: PASSWORD });
        }
        await client.query("UPDATE sf_schools SET owner_user_id = $1 WHERE id = $2", [ownerId, schoolId]);

        // Student
        let studentId = await findUser(client, ACCOUNTS.student.email);
        if (!studentId) {
          studentId = crypto.randomUUID();
          await client.query(
            `INSERT INTO sf_users (id, name, email, password_hash, role, school_id, state_name, lga_name,
              grade_level, date_of_birth, address_line, parent_link_code)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [studentId, ACCOUNTS.student.name, ACCOUNTS.student.email, passwordHash, ACCOUNTS.student.role, schoolId, ACCOUNTS.student.state_name, ACCOUNTS.student.lga_name, ACCOUNTS.student.grade_level, ACCOUNTS.student.date_of_birth, `${ACCOUNTS.student.lga_name}, ${ACCOUNTS.student.state_name}`, makeLinkCode()]
          );
          created.push({ role: "student", email: ACCOUNTS.student.email, password: PASSWORD });
        }

        // Parent
        let parentId = await findUser(client, ACCOUNTS.parent.email);
        if (!parentId) {
          parentId = crypto.randomUUID();
          await client.query(
            `INSERT INTO sf_users (id, name, email, password_hash, role, state_name, lga_name, address_line)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [parentId, ACCOUNTS.parent.name, ACCOUNTS.parent.email, passwordHash, ACCOUNTS.parent.role, ACCOUNTS.parent.state_name, ACCOUNTS.parent.lga_name, `${ACCOUNTS.parent.lga_name}, ${ACCOUNTS.parent.state_name}`]
          );
          created.push({ role: "parent", email: ACCOUNTS.parent.email, password: PASSWORD });
        }

        // Link
        const existingLink = await client.query(
          "SELECT 1 FROM sf_parent_student_links WHERE parent_user_id = $1 AND student_user_id = $2 LIMIT 1",
          [parentId, studentId]
        );
        if (existingLink.rows.length === 0) {
          await client.query(
            `INSERT INTO sf_parent_student_links (id, parent_user_id, student_user_id, relationship_label)
             VALUES ($1, $2, $3, $4)`,
            [crypto.randomUUID(), parentId, studentId, "Father"]
          );
        }

        await client.query("COMMIT");
        return res.json({ ok: true, created, skipped: !created.length, password: PASSWORD });
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    })
  );
}

async function findUser(client, email) {
  const result = await client.query("SELECT id FROM sf_users WHERE email = $1 LIMIT 1", [email]);
  return result.rows[0]?.id || null;
}

async function findSchool(client, name, state, lga) {
  const result = await client.query(
    "SELECT id FROM sf_schools WHERE LOWER(name) = LOWER($1) AND LOWER(state_name) = LOWER($2) AND LOWER(lga_name) = LOWER($3) LIMIT 1",
    [name, state, lga]
  );
  return result.rows[0]?.id || null;
}

module.exports = { registerSystemRoutes };
