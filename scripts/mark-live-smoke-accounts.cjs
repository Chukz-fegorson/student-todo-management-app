/**
 * Read the StudyFlow credentials file, randomly select smoke-test accounts
 * for a live deployment (5 states, 2 schools/state, 1 student/school),
 * and add a separated, italicized section at the top of the file.
 *
 * The full demo account list is preserved below the new section.
 */

const fs = require("node:fs");

const CRED_FILE = "C:\\Users\\chuks.omedo\\Documents\\Projects\\Login Credentials.txt";
const STATES_TO_SELECT = 5;
const SCHOOLS_PER_STATE = 2;
const STUDENTS_PER_SCHOOL = 1;

function parseCredentials(text) {
  const lines = text.split("\n");
  const states = [];
  let currentState = null;
  let currentSchool = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, "");

    const stateMatch = line.match(/^STATE:\s*(.+)$/);
    if (stateMatch) {
      currentState = { name: stateMatch[1].trim(), schools: [] };
      states.push(currentState);
      currentSchool = null;
      continue;
    }

    const schoolMatch = line.match(/^---\s*School\s*\d+:\s*(.+?)\s*\((.+?),\s*(.+?)\)\s*---$/);
    if (schoolMatch && currentState) {
      currentSchool = {
        name: schoolMatch[1].trim(),
        lga: schoolMatch[2].trim(),
        state: schoolMatch[3].trim(),
        ownerLine: null,
        studentLines: [],
      };
      currentState.schools.push(currentSchool);
      continue;
    }

    if (currentSchool && line.startsWith("School owner login:")) {
      currentSchool.ownerLine = line.trim();
      continue;
    }

    if (currentSchool && /^\s*\d+\./.test(line)) {
      currentSchool.studentLines.push(line.trim());
    }
  }

  return states;
}

function pickRandom(arr, count) {
  const shuffled = [...arr].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, Math.min(count, shuffled.length));
}

function italicize(line) {
  return `*${line}*`;
}

function run() {
  if (!fs.existsSync(CRED_FILE)) {
    console.error(`Credentials file not found: ${CRED_FILE}`);
    process.exit(1);
  }

  const original = fs.readFileSync(CRED_FILE, "utf8");

  // Find where the demo accounts block starts so we can preserve the header/signup-key section.
  const demoStartMarkers = ["STUDYFLOW DEMO ACCOUNTS", "STUDYFLOW TEST ACCOUNTS"];
  let demoStart = -1;
  for (const marker of demoStartMarkers) {
    const idx = original.indexOf(marker);
    if (idx !== -1 && (demoStart === -1 || idx < demoStart)) {
      demoStart = idx;
    }
  }

  if (demoStart === -1) {
    console.error("Could not find demo accounts block in credentials file.");
    process.exit(1);
  }

  const prefix = original.slice(0, demoStart);
  const demoBlock = original.slice(demoStart);

  const states = parseCredentials(demoBlock);
  if (states.length < STATES_TO_SELECT) {
    console.error(`Not enough states found: ${states.length}`);
    process.exit(1);
  }

  const selectedStates = pickRandom(states, STATES_TO_SELECT);
  const selectedEntries = [];

  for (const state of selectedStates) {
    if (state.schools.length < SCHOOLS_PER_STATE) {
      console.error(`State ${state.name} has only ${state.schools.length} schools.`);
      process.exit(1);
    }

    const selectedSchools = pickRandom(state.schools, SCHOOLS_PER_STATE);
    for (const school of selectedSchools) {
      if (school.studentLines.length < STUDENTS_PER_SCHOOL) {
        console.error(`School ${school.name} has no students.`);
        process.exit(1);
      }

      const selectedStudents = pickRandom(school.studentLines, STUDENTS_PER_SCHOOL);
      selectedEntries.push({
        state: state.name,
        school,
        students: selectedStudents,
      });
    }
  }

  const today = new Date().toISOString().slice(0, 10);
  const liveSection = [
    "",
    "===========================================",
    `LIVE DEPLOYMENT SMOKE TEST ACCOUNTS - ${today}`,
    "Selected for push to the live deployed environment",
    "All accounts share password: password",
    "Federal account: ministry@studyflow.com / password",
    "===========================================",
    "",
    italicize("Federal account:"),
    italicize("  ministry@studyflow.com / password"),
    "",
    ...selectedEntries.flatMap((entry) => {
      const lines = [
        "",
        italicize(`STATE: ${entry.state}`),
        italicize(`  School: ${entry.school.name} (${entry.school.lga}, ${entry.school.state})`),
        italicize(`  ${entry.school.ownerLine}`),
        italicize("  Students:"),
      ];
      for (const studentLine of entry.students) {
        lines.push(italicize(`    ${studentLine}`));
      }
      return lines;
    }),
    "",
    "===========================================",
    "",
  ].join("\n");

  fs.writeFileSync(CRED_FILE, prefix + liveSection + demoBlock, "utf8");

  console.log("Updated credentials file.");
  console.log(`Selected ${selectedEntries.length} schools across ${STATES_TO_SELECT} states.`);
  for (const entry of selectedEntries) {
    console.log(`- ${entry.state} / ${entry.school.name}`);
  }
}

run();
