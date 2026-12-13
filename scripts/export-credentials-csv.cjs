/**
 * Export StudyFlow demo credentials from PostgreSQL to a CSV file.
 */

const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("../server/node_modules/pg");

const CSV_FILE = "C:\\Users\\chuks.omedo\\Documents\\Projects\\StudyFlow Demo Credentials.csv";
const PASSWORD = "password";

const pool = new Pool({
  connectionString: "postgresql://studyflow:password@localhost:5432/studyflow",
});

async function run() {
  const client = await pool.connect();
  try {
    const result = await client.query(`
      SELECT
        u.role,
        u.name,
        u.email,
        u.state_name AS state,
        u.lga_name AS lga,
        s.name AS school_name,
        u.grade_level AS grade,
        u.parent_link_code AS link_code,
        su.email AS linked_student_email,
        pu.email AS linked_parent_email
      FROM sf_users u
      LEFT JOIN sf_schools s ON s.id = u.school_id
      LEFT JOIN sf_parent_student_links l ON l.parent_user_id = u.id OR l.student_user_id = u.id
      LEFT JOIN sf_users su ON su.id = l.student_user_id AND u.role = 'parent'
      LEFT JOIN sf_users pu ON pu.id = l.parent_user_id AND u.role = 'student'
      WHERE u.role IN ('state', 'school', 'student', 'parent')
      ORDER BY
        CASE u.role
          WHEN 'state' THEN 1
          WHEN 'school' THEN 2
          WHEN 'student' THEN 3
          WHEN 'parent' THEN 4
        END,
        u.state_name,
        u.lga_name,
        u.email
    `);

    const headers = [
      "role",
      "name",
      "email",
      "password",
      "state",
      "lga",
      "school_name",
      "grade",
      "link_code",
      "linked_student_email",
      "linked_parent_email",
    ];

    const rows = result.rows.map((row) =>
      [
        row.role,
        row.name,
        row.email,
        PASSWORD,
        row.state || "",
        row.lga || "",
        row.school_name || "",
        row.grade || "",
        row.link_code || "",
        row.linked_student_email || "",
        row.linked_parent_email || "",
      ]
        .map((value) => {
          const str = String(value || "").replace(/"/g, '""');
          return `"${str}"`;
        })
        .join(",")
    );

    fs.writeFileSync(CSV_FILE, [headers.join(","), ...rows].join("\r\n"), "utf8");
    console.log(`Exported ${rows.length} accounts to: ${CSV_FILE}`);
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
