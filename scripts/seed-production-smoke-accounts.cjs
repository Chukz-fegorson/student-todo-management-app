/**
 * Seed a small, fixed set of StudyFlow smoke-test accounts into any database.
 *
 * Usage:
 *   DATABASE_URL=postgresql://user:pass@host:port/db node scripts/seed-production-smoke-accounts.cjs
 *
 * The script is idempotent: it skips accounts/schools that already exist.
 * It is intentionally small (federal + 1 state + 1 school + 1 student + 1 parent)
 * so it is safe to run in production for demo/testing purposes.
 */

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

// Resolve pg and bcryptjs from the server node_modules folder.
const { Pool } = require(path.join(__dirname, "..", "server", "node_modules", "pg"));
const bcrypt = require(path.join(__dirname, "..", "server", "node_modules", "bcryptjs"));

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error("ERROR: DATABASE_URL environment variable is required.");
  console.error("Example:");
  console.error("  DATABASE_URL=postgresql://user:pass@host:5432/studyflow node scripts/seed-production-smoke-accounts.cjs");
  process.exit(1);
}

const PASSWORD = process.env.SMOKE_PASSWORD || "password";
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 10);

const CRED_FILE = process.env.CRED_FILE || "C:\\Users\\chuks.omedo\\Documents\\Projects\\Login Credentials.txt";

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

const poolConfig = { connectionString: DATABASE_URL };
if (!DATABASE_URL.includes("localhost") && !DATABASE_URL.includes("127.0.0.1")) {
  poolConfig.ssl = { rejectUnauthorized: false };
}
const pool = new Pool(poolConfig);

async function ensureTable(client, tableName) {
  const result = await client.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1 LIMIT 1`,
    [tableName]
  );
  if (result.rows.length === 0) {
    throw new Error(`Required table '${tableName}' does not exist. Deploy and start the backend once so it can bootstrap the schema.`);
  }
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

function makeLinkCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 8; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

async function run() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    await ensureTable(client, "sf_users");
    await ensureTable(client, "sf_schools");
    await ensureTable(client, "sf_parent_student_links");

    const output = [];
    output.push("");
    output.push("===========================================");
    output.push(`STUDYFLOW PRODUCTION SMOKE TEST ACCOUNTS - ${new Date().toISOString().slice(0, 10)}`);
    output.push(`All accounts share password: ${PASSWORD}`);
    output.push("===========================================");
    output.push("");

    // Federal account
    let federalId = await findUser(client, ACCOUNTS.federal.email);
    if (!federalId) {
      federalId = randomUUID();
      await client.query(
        `INSERT INTO sf_users (id, name, email, password_hash, role)
         VALUES ($1, $2, $3, $4, $5)`,
        [federalId, ACCOUNTS.federal.name, ACCOUNTS.federal.email, PASSWORD_HASH, ACCOUNTS.federal.role]
      );
    }
    output.push(`Federal account: ${ACCOUNTS.federal.email} / ${PASSWORD}`);

    // State account
    let stateId = await findUser(client, ACCOUNTS.state.email);
    if (!stateId) {
      stateId = randomUUID();
      await client.query(
        `INSERT INTO sf_users (id, name, email, password_hash, role, state_name, address_line)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [stateId, ACCOUNTS.state.name, ACCOUNTS.state.email, PASSWORD_HASH, ACCOUNTS.state.role, ACCOUNTS.state.state_name, `${ACCOUNTS.state.state_name} State Secretariat`]
      );
    }
    output.push(`State account (${ACCOUNTS.state.state_name}): ${ACCOUNTS.state.email} / ${PASSWORD}`);

    // School
    let schoolId = await findSchool(client, ACCOUNTS.school.name, ACCOUNTS.school.state_name, ACCOUNTS.school.lga_name);
    if (!schoolId) {
      schoolId = randomUUID();
      await client.query(
        `INSERT INTO sf_schools (id, name, state_name, lga_name, status)
         VALUES ($1, $2, $3, $4, 'active')`,
        [schoolId, ACCOUNTS.school.name, ACCOUNTS.school.state_name, ACCOUNTS.school.lga_name]
      );
    }

    // School owner account
    let ownerId = await findUser(client, ACCOUNTS.school.email);
    if (!ownerId) {
      ownerId = randomUUID();
      await client.query(
        `INSERT INTO sf_users (id, name, email, password_hash, role, school_id, state_name, lga_name, address_line)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [ownerId, ACCOUNTS.school.name, ACCOUNTS.school.email, PASSWORD_HASH, ACCOUNTS.school.role, schoolId, ACCOUNTS.school.state_name, ACCOUNTS.school.lga_name, `${ACCOUNTS.school.lga_name}, ${ACCOUNTS.school.state_name}`]
      );
    }
    await client.query("UPDATE sf_schools SET owner_user_id = $1 WHERE id = $2", [ownerId, schoolId]);
    output.push(`School owner (${ACCOUNTS.school.name}): ${ACCOUNTS.school.email} / ${PASSWORD}`);

    // Student
    let studentId = await findUser(client, ACCOUNTS.student.email);
    if (!studentId) {
      studentId = randomUUID();
      await client.query(
        `INSERT INTO sf_users (id, name, email, password_hash, role, school_id, state_name, lga_name,
          grade_level, date_of_birth, address_line, parent_link_code)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [studentId, ACCOUNTS.student.name, ACCOUNTS.student.email, PASSWORD_HASH, ACCOUNTS.student.role, schoolId, ACCOUNTS.student.state_name, ACCOUNTS.student.lga_name, ACCOUNTS.student.grade_level, ACCOUNTS.student.date_of_birth, `${ACCOUNTS.student.lga_name}, ${ACCOUNTS.student.state_name}`, makeLinkCode()]
      );
    }
    output.push(`Student: ${ACCOUNTS.student.email} / ${PASSWORD}`);

    // Parent
    let parentId = await findUser(client, ACCOUNTS.parent.email);
    if (!parentId) {
      parentId = randomUUID();
      await client.query(
        `INSERT INTO sf_users (id, name, email, password_hash, role, state_name, lga_name, address_line)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [parentId, ACCOUNTS.parent.name, ACCOUNTS.parent.email, PASSWORD_HASH, ACCOUNTS.parent.role, ACCOUNTS.parent.state_name, ACCOUNTS.parent.lga_name, `${ACCOUNTS.parent.lga_name}, ${ACCOUNTS.parent.state_name}`]
      );
    }
    output.push(`Parent: ${ACCOUNTS.parent.email} / ${PASSWORD}`);

    // Parent-student link
    const existingLink = await client.query(
      "SELECT 1 FROM sf_parent_student_links WHERE parent_user_id = $1 AND student_user_id = $2 LIMIT 1",
      [parentId, studentId]
    );
    if (existingLink.rows.length === 0) {
      await client.query(
        `INSERT INTO sf_parent_student_links (id, parent_user_id, student_user_id, relationship_label)
         VALUES ($1, $2, $3, $4)`,
        [randomUUID(), parentId, studentId, "Father"]
      );
    }

    await client.query("COMMIT");

    output.push("");
    output.push("===========================================");
    output.push("Seed complete. All accounts are idempotent;");
    output.push("run this script again safely and it will only create missing rows.");
    output.push("===========================================");

    console.log(output.join("\n"));

    // Append to the credentials file for easy reference.
    let existing = "";
    if (fs.existsSync(CRED_FILE)) {
      existing = fs.readFileSync(CRED_FILE, "utf8");
      const marker = "STUDYFLOW PRODUCTION SMOKE TEST ACCOUNTS";
      const idx = existing.indexOf(marker);
      if (idx !== -1) {
        existing = existing.slice(0, idx);
      }
    }
    fs.writeFileSync(CRED_FILE, existing + output.join("\n") + "\n", "utf8");
    console.log(`\nCredentials appended to: ${CRED_FILE}`);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("Seed failed:", err.message);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
