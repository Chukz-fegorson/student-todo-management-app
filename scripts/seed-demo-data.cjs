/**
 * Seed StudyFlow with demo data directly into PostgreSQL.
 *
 * Creates, per Nigerian state:
 *   - 1 state ministry account (if it does not already exist)
 *   - 10 schools, each in a different LGA
 *   - 10 students per school
 *   - 1 linked parent per student
 *
 * All accounts use password: "password"
 */

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const { Pool } = require("../server/node_modules/pg");
const bcrypt = require("../server/node_modules/bcryptjs");

const PASSWORD = "password";
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 10);
const DOB = "2010-06-15";
const SCHOOLS_PER_STATE = 10;
const STUDENTS_PER_SCHOOL = 10;

const CRED_FILE = "C:\\Users\\chuks.omedo\\Documents\\Projects\\Login Credentials.txt";

const pool = new Pool({
  connectionString: "postgresql://studyflow:password@localhost:5432/studyflow",
});

const locationData = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "src", "lib", "nigeriaStateLgas.json"), "utf8")
);

const rawFirstNames = [
  "Ade", "Adesuwa", "Aisha", "Akin", "Amara", "Amina", "Ayodele", "Bolanle", "Chidi", "Chidinma",
  "Chinedu", "Chioma", "Chukwuemeka", "Damilola", "Efe", "Ekwueme", "Emeka", "Esther", "Folake", "Funmilayo",
  "Gbenga", "Grace", "Hadiza", "Hauwa", "Ibrahim", "Ifeanyi", "Ismaila", "Jide", "Kemi", "Kunle",
  "Lola", "Mfon", "Mohammed", "Ngozi", "Nkechi", "Obi", "Olumide", "Omotola", "Sani", "Segun",
  "Temitope", "Tunde", "Uche", "Umar", "Yakubu", "Yemi", "Yusuf", "Zainab", "Abiodun", "Abosede",
  "Adebisi", "Adewale", "Ajoke", "Alero", "Alimi", "Aminat", "Anayo", "Angela", "Austin", "Babatunde",
  "Bamidele", "Bosede", "Charles", "Dapo", "Dare", "David", "Dorcas", "Ebele", "Eghosa",
  "Ejiro", "Ekene", "Emmanuel", "Ezinne", "Femi", "Ganiyat", "Gideon", "Habiba", "Hassan", "Ijeoma",
  "Ikemefuna", "Ireti", "Jumoke", "Kabiru", "Kafilat", "Kehinde", "Khadija", "Ladi", "Lanre", "Lilian",
  "Mairo", "Mark", "Mary", "Musa", "Nnamdi", "Nneka", "Nwoye", "Olufemi", "Omolara", "Onyeka"
];

const rawLastNames = [
  "Adeyemi", "Afolabi", "Ahmad", "Akintola", "Aliyu", "Balogun", "Bello", "Chukwu", "Danjuma", "Eze",
  "Fashola", "Garba", "Ibrahim", "Johnson", "Kalu", "Lawal", "Mohammed", "Nwosu", "Okafor", "Ogunleye",
  "Okeke", "Okonkwo", "Okoro", "Olayinka", "Onuoha", "Suleiman", "Umeh", "Yusuf", "Abdullahi", "Abubakar",
  "Adeleke", "Ademola", "Adeoti", "Adewumi", "Agboola", "Ajayi", "Akindele", "Akpan", "Alabi", "Alhassan",
  "Bako", "Balogun", "Bassey", "Braimoh", "Chukwuma", "Dauda", "Egwu", "Etim", "Fadahunsi", "Fagbemi",
  "Gbadamosi", "Hassan", "Ibe", "Idris", "Igwe", "Ikokwu", "Isah", "Jibril", "Kazeem", "Kolawole",
  "Ladan", "Madu", "Makinde", "Mbah", "Musa", "Ndukwe", "Nnamani", "Obi", "Odumosu", "Ogbonna",
  "Ojo", "Okonkwo", "Okotie", "Oladele", "Olaniyan", "Olatunji", "Olawale", "Olusegun", "Onwudiwe", "Ovie",
  "Sadiq", "Salami", "Sule", "Taiwo", "Udo", "Umaru", "Uzo", "Waziri", "Yakubu", "Yusuf"
];

function dedupe(arr) {
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

const firstNames = dedupe(rawFirstNames);
const lastNames = dedupe(rawLastNames);
const relationships = ["Father", "Mother"];
const grades = ["JSS1", "JSS2", "JSS3", "SS1", "SS2", "SS3"];

// Build a shuffled pool of unique full-name combinations so every school gets varied names.
const fullNames = [];
for (const first of firstNames) {
  for (const last of lastNames) {
    fullNames.push({ first, last, full: `${first} ${last}` });
  }
}
for (let i = fullNames.length - 1; i > 0; i--) {
  const j = Math.floor(Math.random() * (i + 1));
  [fullNames[i], fullNames[j]] = [fullNames[j], fullNames[i]];
}

function sanitize(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 60);
}

function makeLinkCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  for (let i = 0; i < 8; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function getFullName(counter) {
  return fullNames[counter % fullNames.length];
}

async function run() {
  const states = locationData.states;
  const totalStudents = states.length * SCHOOLS_PER_STATE * STUDENTS_PER_SCHOOL;
  const totalParents = totalStudents;
  const namePoolSize = firstNames.length * lastNames.length;

  if (namePoolSize < totalStudents + totalParents) {
    throw new Error(
      `Need ${totalStudents + totalParents} unique name combinations but only have ${namePoolSize}. ` +
        "Add more first/last names to the script."
    );
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const output = [];
    const usedEmails = new Set();

    // Preserve existing original accounts that must not change.
    const preserve = new Set(["ministry@studyflow.com", "lagos@studyflow.com"]);

    let statesCreated = 0;
    let schoolsCreated = 0;
    let studentsCreated = 0;
    let parentsCreated = 0;
    let linksCreated = 0;

    let studentCounter = 0;
    let parentCounter = totalStudents + 1; // guarantee no name overlap with students

    for (const stateObj of states) {
      const state = stateObj.name;
      const lgas = stateObj.lgas;

      // State ministry account
      const stateEmail = `${sanitize(state)}@studyflow.com`;
      if (!preserve.has(stateEmail)) {
        const exists = await client.query("SELECT id FROM sf_users WHERE email = $1 LIMIT 1", [stateEmail]);
        if (exists.rows.length === 0) {
          await client.query(
            `INSERT INTO sf_users (id, name, email, password_hash, role, state_name, address_line)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [randomUUID(), `${state} State Ministry`, stateEmail, PASSWORD_HASH, "state", state, `${state} State Secretariat`]
          );
          statesCreated += 1;
        }
      }

      output.push("");
      output.push("===========================================");
      output.push(`STATE: ${state}`);
      output.push(`State ministry login: ${stateEmail} / ${PASSWORD}`);
      output.push("===========================================");

      for (let s = 0; s < SCHOOLS_PER_STATE; s++) {
        const lga = lgas[s % lgas.length];
        const schoolName = `${lga} Secondary School ${s + 1}`;
        const schoolEmailRaw = `${schoolName} ${state}`;
        const schoolEmail = `${sanitize(schoolEmailRaw)}@studyflow.com`;

        let schoolId;
        const existingSchool = await client.query(
          "SELECT id FROM sf_schools WHERE LOWER(name) = LOWER($1) AND LOWER(state_name) = LOWER($2) AND LOWER(lga_name) = LOWER($3) LIMIT 1",
          [schoolName, state, lga]
        );

        if (existingSchool.rows.length > 0) {
          schoolId = existingSchool.rows[0].id;
        } else {
          schoolId = randomUUID();
          await client.query(
            `INSERT INTO sf_schools (id, name, state_name, lga_name, status)
             VALUES ($1, $2, $3, $4, 'active')`,
            [schoolId, schoolName, state, lga]
          );
          schoolsCreated += 1;
        }

        // School owner / school account
        let ownerId = null;
        const existingOwner = await client.query("SELECT id FROM sf_users WHERE email = $1 LIMIT 1", [schoolEmail]);
        if (existingOwner.rows.length > 0) {
          ownerId = existingOwner.rows[0].id;
        } else if (!usedEmails.has(schoolEmail)) {
          ownerId = randomUUID();
          await client.query(
            `INSERT INTO sf_users (id, name, email, password_hash, role, school_id, state_name, lga_name, address_line)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [ownerId, schoolName, schoolEmail, PASSWORD_HASH, "school", schoolId, state, lga, `${lga}, ${state}`]
          );
          usedEmails.add(schoolEmail);
        }
        if (ownerId) {
          await client.query("UPDATE sf_schools SET owner_user_id = $1 WHERE id = $2", [ownerId, schoolId]);
        }

        output.push("");
        output.push(`--- School ${s + 1}: ${schoolName} (${lga}, ${state}) ---`);
        output.push(`School owner login: ${schoolEmail} / ${PASSWORD}`);
        output.push("Students & Parents:");

        for (let st = 0; st < STUDENTS_PER_SCHOOL; st++) {
          const stu = getFullName(studentCounter);
          let studentEmail = `${sanitize(stu.first)}.${sanitize(stu.last)}@studyflow.com`;
          if (usedEmails.has(studentEmail)) {
            studentEmail = `${sanitize(stu.first)}.${sanitize(stu.last)}.${studentCounter}@studyflow.com`;
          }
          usedEmails.add(studentEmail);

          const par = getFullName(parentCounter);
          let parentEmail = `${sanitize(par.first)}.${sanitize(par.last)}.parent@studyflow.com`;
          if (usedEmails.has(parentEmail)) {
            parentEmail = `${sanitize(par.first)}.${sanitize(par.last)}.parent.${parentCounter}@studyflow.com`;
          }
          usedEmails.add(parentEmail);

          const relationship = relationships[studentCounter % relationships.length];
          const grade = grades[studentCounter % grades.length];

          const studentId = randomUUID();
          await client.query(
            `INSERT INTO sf_users (id, name, email, password_hash, role, school_id, state_name, lga_name,
             grade_level, date_of_birth, address_line, parent_link_code)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
            [studentId, stu.full, studentEmail, PASSWORD_HASH, "student", schoolId, state, lga, grade, DOB, `${lga}, ${state}`, makeLinkCode()]
          );
          studentsCreated += 1;

          const parentId = randomUUID();
          await client.query(
            `INSERT INTO sf_users (id, name, email, password_hash, role, state_name, lga_name, address_line)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [parentId, par.full, parentEmail, PASSWORD_HASH, "parent", state, lga, `${lga}, ${state}`]
          );
          parentsCreated += 1;

          await client.query(
            `INSERT INTO sf_parent_student_links (id, parent_user_id, student_user_id, relationship_label)
             VALUES ($1, $2, $3, $4)`,
            [randomUUID(), parentId, studentId, relationship]
          );
          linksCreated += 1;

          output.push(
            `  ${st + 1}. ${stu.full} (${grade}) -> ${studentEmail} | ` +
              `${par.full} (${relationship}) -> ${parentEmail}`
          );

          studentCounter += 1;
          parentCounter += 1;
        }
      }
    }

    await client.query("COMMIT");

    output.push("");
    output.push("===========================================");
    output.push("SEED SUMMARY");
    output.push(`States created/skipped: ${statesCreated} / ${states.length - statesCreated}`);
    output.push(`Schools created: ${schoolsCreated}`);
    output.push(`School owners created: ${schoolsCreated}`);
    output.push(`Students created: ${studentsCreated}`);
    output.push(`Parents created: ${parentsCreated}`);
    output.push(`Parent-student links created: ${linksCreated}`);
    output.push(`Common password: ${PASSWORD}`);
    output.push("===========================================");

    // Append to credentials file, replacing any previous demo/test block.
    let existing = "";
    if (fs.existsSync(CRED_FILE)) {
      existing = fs.readFileSync(CRED_FILE, "utf8");
      const markers = ["STUDYFLOW DEMO ACCOUNTS", "STUDYFLOW TEST ACCOUNTS"];
      const idx = markers
        .map((m) => existing.indexOf(m))
        .filter((i) => i !== -1)
        .sort((a, b) => a - b)[0];
      if (idx !== undefined) {
        existing = existing.slice(0, idx);
      }
    }
    const header = [
      "",
      "",
      "===========================================",
      `STUDYFLOW DEMO ACCOUNTS - ${new Date().toISOString().slice(0, 10)}`,
      `All accounts share password: ${PASSWORD}`,
      "===========================================",
      "",
    ].join("\n");
    fs.writeFileSync(CRED_FILE, existing + header + "\n" + output.join("\n") + "\n", "utf8");

    console.log("Done. Summary:");
    console.log(`  States created/skipped: ${statesCreated} / ${states.length - statesCreated}`);
    console.log(`  Schools: ${schoolsCreated}`);
    console.log(`  Students: ${studentsCreated}`);
    console.log(`  Parents: ${parentsCreated}`);
    console.log(`  Links: ${linksCreated}`);
    console.log(`  Credentials written to: ${CRED_FILE}`);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

run().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
