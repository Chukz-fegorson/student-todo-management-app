/**
 * Scheduled background jobs for StudyFlow.
 *
 * These run when the backend server starts. On serverless deployments
 * (e.g. Vercel functions) the scheduler will not run reliably, so the
 * same jobs can also be triggered manually or via an external cron service.
 */

const cron = require("node-cron");
const { formatFeeReminder, sendSms } = require("./sms");

function koboToNaira(kobo) {
  return Number(kobo || 0) / 100;
}

function formatNaira(value) {
  return `N${Number(value || 0).toLocaleString()}`;
}

function startScheduledJobs({ pool, safeNotify, nowIso }) {
  if (!pool || typeof safeNotify !== "function") {
    console.warn("[scheduler] Missing dependencies; scheduled jobs disabled.");
    return { stop: () => {} };
  }

  // Run every day at 08:00 Nigeria time.
  const invoiceReminderTask = cron.schedule(
    "0 8 * * *",
    async () => {
      try {
        await sendFeeDueReminders({ pool, safeNotify, nowIso });
      } catch (error) {
        console.error("[scheduler] Fee due reminder job failed:", error?.message || error);
      }
    },
    {
      scheduled: true,
      timezone: "Africa/Lagos",
    }
  );

  return {
    stop: () => {
      invoiceReminderTask.stop();
    },
  };
}

async function sendFeeDueReminders({ pool, safeNotify, nowIso }) {
  const reminderWindowDays = 3;
  const now = new Date();
  const windowEnd = new Date(now.getTime() + reminderWindowDays * 24 * 60 * 60 * 1000).toISOString();

  // Find unpaid invoices due within the next 3 days that have not been reminded yet today.
  const result = await pool.query(
    `
      SELECT
        i.id,
        i.title,
        i.amount_kobo,
        i.due_at,
        i.school_id,
        student.id AS student_id,
        student.name AS student_name,
        student.email AS student_email,
        school.name AS school_name
      FROM sf_fee_invoices i
      JOIN sf_users student ON student.id = i.student_id
      JOIN sf_schools school ON school.id = i.school_id
      WHERE i.status = 'Unpaid'
        AND i.due_at <= $1
        AND (
          i.last_reminded_at IS NULL
          OR i.last_reminded_at < DATE_TRUNC('day', NOW() AT TIME ZONE 'Africa/Lagos')
        )
      ORDER BY i.due_at ASC
    `,
    [windowEnd]
  );

  if (!result.rows.length) return { reminded: 0 };

  // Group by student so we send one notification per student per run.
  const byStudent = new Map();
  for (const row of result.rows) {
    const existing = byStudent.get(row.student_id);
    if (!existing) {
      byStudent.set(row.student_id, [row]);
    } else {
      existing.push(row);
    }
  }

  // Batch-load parent and student phones for SMS reminders.
  const studentIds = Array.from(byStudent.keys());
  const phoneMap = new Map();
  if (studentIds.length) {
    const phoneResult = await pool.query(
      `
        SELECT
          link.student_user_id AS student_id,
          ARRAY_AGG(DISTINCT parent.phone) FILTER (WHERE parent.phone IS NOT NULL AND parent.phone <> '') AS parent_phones,
          MAX(student.phone) AS student_phone
        FROM sf_parent_student_links link
        JOIN sf_users parent ON parent.id = link.parent_user_id
        JOIN sf_users student ON student.id = link.student_user_id
        WHERE link.student_user_id = ANY($1)
        GROUP BY link.student_user_id
      `,
      [studentIds]
    );
    for (const row of phoneResult.rows) {
      const phones = [...(row.parent_phones || [])];
      if (row.student_phone) phones.push(row.student_phone);
      phoneMap.set(row.student_id, phones);
    }
  }

  let reminded = 0;
  for (const [studentId, invoices] of byStudent.entries()) {
    const first = invoices[0];
    const totalKobo = invoices.reduce((sum, inv) => sum + Number(inv.amount_kobo || 0), 0);
    const totalNaira = formatNaira(koboToNaira(totalKobo));

    const title =
      invoices.length === 1
        ? `Fee reminder: ${first.title}`
        : `You have ${invoices.length} upcoming fee payments`;
    const body =
      invoices.length === 1
        ? `${first.school_name} — ${totalNaira} is due ${formatDueDate(first.due_at)}.`
        : `${first.school_name} — ${totalNaira} total is due across ${invoices.length} invoice(s).`;

    safeNotify([studentId], {
      type: "fee_reminder",
      title,
      body,
      entityType: "fees",
      entityId: first.id,
    });

    // Also send SMS to linked parents/student if a provider is configured.
    const phones = phoneMap.get(studentId) || [];
    if (phones.length) {
      const message = formatFeeReminder({
        studentName: first.student_name,
        invoiceTitle: invoices.length === 1 ? first.title : "school fees",
        amountNaira: koboToNaira(totalKobo),
        dueDate: formatDueDate(first.due_at),
        schoolName: first.school_name,
      });
      for (const phone of phones) {
        try {
          await sendSms({ to: phone, message });
        } catch (err) {
          console.warn(`[scheduler] SMS reminder failed for ${phone}:`, err.message);
        }
      }
    }

    reminded += invoices.length;
  }

  // Mark reminded invoices.
  const invoiceIds = result.rows.map((row) => row.id);
  if (invoiceIds.length) {
    await pool.query(
      `
        UPDATE sf_fee_invoices
        SET last_reminded_at = $1
        WHERE id = ANY($2)
      `,
      [nowIso(), invoiceIds]
    );
  }

  console.log(`[scheduler] Sent ${reminded} fee due reminders.`);
  return { reminded };
}

function formatDueDate(iso) {
  if (!iso) return "soon";
  const date = new Date(iso);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(date);
  due.setHours(0, 0, 0, 0);
  const diffDays = Math.round((due - today) / (1000 * 60 * 60 * 24));

  if (diffDays < 0) return "overdue";
  if (diffDays === 0) return "today";
  if (diffDays === 1) return "tomorrow";
  return `in ${diffDays} days`;
}

module.exports = {
  sendFeeDueReminders,
  startScheduledJobs,
};
