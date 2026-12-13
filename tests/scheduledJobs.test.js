import assert from "node:assert/strict";
import test from "node:test";
import { sendFeeDueReminders } from "../server/scheduledJobs.js";

function createMockPool(rows = []) {
  return {
    query: async (sql, params) => {
      if (sql.includes("FROM sf_fee_invoices")) {
        return { rows };
      }
      if (sql.includes("UPDATE sf_fee_invoices")) {
        return { rowCount: rows.length };
      }
      return { rows: [] };
    },
  };
}

test("sendFeeDueReminders sends one notification per student and marks invoices", async () => {
  const notified = [];
  const pool = createMockPool([
    {
      id: "inv-1",
      title: "Tuition",
      amount_kobo: 500000,
      due_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      school_id: "school-1",
      student_id: "student-1",
      student_name: "Ada",
      student_email: "ada@studyflow.com",
      school_name: "Greenfield Academy",
    },
    {
      id: "inv-2",
      title: "Exam fee",
      amount_kobo: 250000,
      due_at: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
      school_id: "school-1",
      student_id: "student-1",
      student_name: "Ada",
      student_email: "ada@studyflow.com",
      school_name: "Greenfield Academy",
    },
  ]);

  const result = await sendFeeDueReminders({
    pool,
    safeNotify: (userIds, payload) => {
      notified.push({ userIds, payload });
    },
    nowIso: () => new Date().toISOString(),
  });

  assert.equal(result.reminded, 2);
  assert.equal(notified.length, 1);
  assert.deepEqual(notified[0].userIds, ["student-1"]);
  assert.ok(notified[0].payload.title.includes("2 upcoming fee payments"));
  assert.ok(notified[0].payload.body.includes("N7,500"));
});

test("sendFeeDueReminders handles single invoice per student", async () => {
  const notified = [];
  const pool = createMockPool([
    {
      id: "inv-3",
      title: "Tuition",
      amount_kobo: 100000,
      due_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      school_id: "school-1",
      student_id: "student-2",
      student_name: "Ben",
      student_email: "ben@studyflow.com",
      school_name: "Greenfield Academy",
    },
  ]);

  const result = await sendFeeDueReminders({
    pool,
    safeNotify: (userIds, payload) => {
      notified.push({ userIds, payload });
    },
    nowIso: () => new Date().toISOString(),
  });

  assert.equal(result.reminded, 1);
  assert.equal(notified.length, 1);
  assert.ok(notified[0].payload.title.includes("Tuition"));
  assert.ok(notified[0].payload.body.includes("N1,000"));
});

test("sendFeeDueReminders does nothing when no invoices are due", async () => {
  const notified = [];
  const pool = createMockPool([]);

  const result = await sendFeeDueReminders({
    pool,
    safeNotify: (userIds, payload) => {
      notified.push({ userIds, payload });
    },
    nowIso: () => new Date().toISOString(),
  });

  assert.equal(result.reminded, 0);
  assert.equal(notified.length, 0);
});
