import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = join(__dirname, "..", "..");
const SERVER_DIR = join(PROJECT_ROOT, "server");

const TEST_DB = "studyflow_test";
const BASE_URL = "http://localhost:4001";

async function loadPgClient(connectionString) {
  const pg = await import(pathToFileURL(join(SERVER_DIR, "node_modules", "pg", "lib", "index.js")).href);
  const client = new pg.default.Client({ connectionString });
  await client.connect();
  return client;
}

async function resetTestDatabase() {
  const baseUrl = process.env.DATABASE_URL || "postgresql://studyflow:password@localhost:5432/studyflow";
  const admin = await loadPgClient(baseUrl);
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
    await admin.query(`CREATE DATABASE ${TEST_DB}`);
  } finally {
    await admin.end();
  }
  const testDb = await loadPgClient(baseUrl.replace(/\/[^/]+$/, `/${TEST_DB}`));
  try {
    await testDb.query("DROP SCHEMA IF EXISTS public CASCADE");
    await testDb.query("CREATE SCHEMA public");
  } finally {
    await testDb.end();
  }
}

function startServer() {
  const env = {
    ...process.env,
    PORT: "4001",
    DATABASE_URL: (process.env.DATABASE_URL || "postgresql://studyflow:password@localhost:5432/studyflow").replace(
      /\/[^/]+$/,
      `/${TEST_DB}`
    ),
  };

  return new Promise((resolve, reject) => {
    const proc = spawn("node", ["index.js"], {
      cwd: SERVER_DIR,
      env,
      stdio: "pipe",
    });

    let output = "";
    proc.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    proc.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });

    proc.on("error", reject);

    const timer = setInterval(async () => {
      try {
        const res = await fetch(`${BASE_URL}/health`);
        if (res.ok) {
          clearInterval(timer);
          resolve(proc);
        }
      } catch {
        if (!proc.killed && output.includes("Unhandled server error")) {
          clearInterval(timer);
          proc.kill();
          reject(new Error(`Server failed to start: ${output.slice(-500)}`));
        }
      }
    }, 500);

    setTimeout(() => {
      clearInterval(timer);
      proc.kill();
      reject(new Error(`Server startup timed out: ${output.slice(-500)}`));
    }, 30000);
  });
}

function stopServer(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.killed) return resolve();
    proc.kill();
    proc.on("exit", resolve);
    setTimeout(() => {
      if (!proc.killed) proc.kill("SIGKILL");
      resolve();
    }, 5000);
  });
}

async function api(path, { method = "GET", body = null, token = null } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

test("auth + fees + tasks + parent + admin integration", async () => {
  await resetTestDatabase();
  const proc = await startServer();

  try {
    const ts = Date.now();
    const stateEmail = `api-state-${ts}@studyflow.test`;
    const schoolEmail = `api-school-${ts}@studyflow.test`;
    const studentEmail = `api-student-${ts}@studyflow.test`;
    const password = "password";

    // Register state ministry user.
    const stateRegister = await api("/auth/register", {
      method: "POST",
      body: {
        name: "API Test State",
        email: stateEmail,
        password,
        role: "state",
        state: "Lagos",
        stateSignupKey: "state-test-2026",
      },
    });
    assert.equal(stateRegister.status, 201, `state register failed: ${JSON.stringify(stateRegister.json)}`);
    assert.ok(stateRegister.json.token, "state register should return token");
    assert.equal(stateRegister.json.user.role, "state");

    // Register school user (creates school).
    const schoolRegister = await api("/auth/register", {
      method: "POST",
      body: {
        name: "API Test School",
        email: schoolEmail,
        password,
        role: "school",
        schoolName: "API Test Academy",
        state: "Lagos",
        lga: "Ikeja",
        schoolSignupKey: "school-test-2026",
      },
    });
    assert.equal(schoolRegister.status, 201, `school register failed: ${JSON.stringify(schoolRegister.json)}`);
    let schoolToken = schoolRegister.json.token;

    // Login school and verify /me to get the resolved school_id.
    const schoolLogin = await api("/auth/login", {
      method: "POST",
      body: { email: schoolEmail, password },
    });
    assert.equal(schoolLogin.status, 200);
    schoolToken = schoolLogin.json.token;
    const schoolMe = await api("/me", { token: schoolToken });
    assert.equal(schoolMe.status, 200);
    assert.equal(schoolMe.json.user.role, "school");
    const schoolId = schoolMe.json.user.schoolId;
    assert.ok(schoolId, "school user should have school_id");

    // Create a fee plan.
    const plan = await api("/fees/plans", {
      method: "POST",
      token: schoolToken,
      body: {
        title: "API Test Plan",
        amountNaira: 2500,
        description: "Fee plan created during API test",
      },
    });
    assert.equal(plan.status, 201, `plan create failed: ${JSON.stringify(plan.json)}`);
    const planId = plan.json.id;

    // Register a student attached to the school.
    const studentRegister = await api("/auth/register", {
      method: "POST",
      body: {
        name: "API Test Student",
        email: studentEmail,
        password,
        role: "student",
        schoolId,
        dateOfBirth: "2015-06-12",
      },
    });
    assert.equal(studentRegister.status, 201, `student register failed: ${JSON.stringify(studentRegister.json)}`);
    const studentToken = studentRegister.json.token;
    const studentId = studentRegister.json.user.id;

    // School issues invoice to student.
    const invoice = await api("/fees/invoices", {
      method: "POST",
      token: schoolToken,
      body: {
        studentIds: [studentId],
        planId,
        title: "API Test Invoice",
        amountNaira: 2500,
        description: "Invoice created during API test",
      },
    });
    assert.equal(invoice.status, 201, `invoice create failed: ${JSON.stringify(invoice.json)}`);
    const invoiceId = Array.isArray(invoice.json) ? invoice.json[0].id : invoice.json.id;
    assert.ok(invoiceId, "invoice id missing");

    // Student lists invoices.
    const invoices = await api("/fees/invoices", { token: studentToken });
    assert.equal(invoices.status, 200);
    assert.ok(invoices.json.some((i) => i.id === invoiceId), "student should see invoice");

    // Online checkout is unavailable because no Paystack secret key is set.
    const checkout = await api(`/fees/invoices/${invoiceId}/checkout`, {
      method: "POST",
      token: studentToken,
      body: { paidForLabel: "API test checkout" },
    });
    assert.equal(checkout.status, 400);
    assert.match(checkout.json.error || "", /online checkout is not configured/i);

    // Manual on_platform is rejected.
    const markPaidOnPlatform = await api(`/fees/invoices/${invoiceId}/mark-paid`, {
      method: "POST",
      token: studentToken,
      body: { paymentMethod: "on_platform", paidForLabel: "API test" },
    });
    assert.equal(markPaidOnPlatform.status, 400);
    assert.match(markPaidOnPlatform.json.error || "", /online checkout flow/i);

    // Student submits manual transfer payment.
    const markPaid = await api(`/fees/invoices/${invoiceId}/mark-paid`, {
      method: "POST",
      token: studentToken,
      body: {
        paymentMethod: "transfer",
        paidForLabel: "API test transfer",
        transactionReference: "API-TRF-001",
        receiptMedia: [{ kind: "image", url: "data:image/png;base64,AAAA" }],
      },
    });
    assert.equal(markPaid.status, 201, `mark-paid failed: ${JSON.stringify(markPaid.json)}`);
    assert.equal(markPaid.json.status, "PendingConfirmation");
    assert.ok(markPaid.json.confirmationCode, "confirmation code should be present");
    const paymentId = markPaid.json.id;

    // School confirms payment.
    const confirm = await api(`/fees/payments/${paymentId}/confirm`, {
      method: "POST",
      token: schoolToken,
      body: { confirmationCode: markPaid.json.confirmationCode },
    });
    assert.equal(confirm.status, 200, `confirm failed: ${JSON.stringify(confirm.json)}`);
    assert.equal(confirm.json.invoice.status, "Paid");
    assert.match(confirm.json.receipt.receiptNo, /^SF-REC-/);

    // Student lists payments.
    const payments = await api("/fees/payments", { token: studentToken });
    assert.equal(payments.status, 200);
    const confirmedPayment = payments.json.find((p) => p.id === paymentId);
    assert.ok(confirmedPayment, "student should see payment");
    assert.equal(confirmedPayment.status, "Confirmed");

    // School creates a task for the student.
    const task = await api("/tasks", {
      method: "POST",
      token: schoolToken,
      body: {
        title: "API Test Task",
        description: "Task created during API test",
        category: "Assignment",
        priority: "High",
        deadline: new Date(Date.now() + 86400000).toISOString(),
        studentId,
      },
    });
    assert.equal(task.status, 201, `task create failed: ${JSON.stringify(task.json)}`);
    const taskId = Array.isArray(task.json) ? task.json[0].id : task.json.id;
    assert.ok(taskId, "task id missing");

    // Student lists tasks.
    const tasks = await api("/tasks", { token: studentToken });
    assert.equal(tasks.status, 200);
    assert.ok(tasks.json.some((t) => t.id === taskId), "student should see task");

    // Student submits the task.
    const submit = await api(`/tasks/${taskId}`, {
      method: "PUT",
      token: studentToken,
      body: {
        status: "Submitted",
        progress: 100,
        learningSummary: "Completed the assignment",
      },
    });
    assert.equal(submit.status, 200, `task submit failed: ${JSON.stringify(submit.json)}`);
    assert.equal(submit.json.status, "Submitted");

    // School grades the task.
    const grade = await api(`/tasks/${taskId}/grade`, {
      method: "POST",
      token: schoolToken,
      body: { grade: "A", gradeFeedback: "Excellent work" },
    });
    assert.equal(grade.status, 200, `task grade failed: ${JSON.stringify(grade.json)}`);
    assert.equal(grade.json.status, "Graded");
    assert.equal(grade.json.grade, "A");

    // Parent links to the student and can view tasks.
    const studentMe = await api("/me", { token: studentToken });
    assert.equal(studentMe.status, 200);
    const parentLinkCode = studentMe.json.user.parentLinkCode;
    assert.ok(parentLinkCode, "student should have parent link code");

    const parentEmail = `api-parent-${ts}@studyflow.test`;
    const parentRegister = await api("/auth/register", {
      method: "POST",
      body: {
        name: "API Test Parent",
        email: parentEmail,
        password,
        role: "parent",
        relationshipLabel: "Mother",
        state: "Lagos",
        lga: "Ikeja",
        location: "Ikeja, Lagos",
        childEmail: studentEmail,
        childLinkCode: parentLinkCode,
      },
    });
    assert.equal(parentRegister.status, 201, `parent register failed: ${JSON.stringify(parentRegister.json)}`);
    const parentToken = parentRegister.json.token;
    const parentTasks = await api("/tasks", { token: parentToken });
    assert.equal(parentTasks.status, 200);
    assert.ok(parentTasks.json.some((t) => t.id === taskId), "parent should see linked student task");

    // Admin login and admin endpoints.
    const adminLogin = await api("/auth/login", {
      method: "POST",
      body: { email: "admin@studyflow.local", password: "StudyFlow.Admin.2026" },
    });
    assert.equal(adminLogin.status, 200, `admin login failed: ${JSON.stringify(adminLogin.json)}`);
    const adminToken = adminLogin.json.token;
    const adminMe = await api("/admin/me", { token: adminToken });
    assert.equal(adminMe.status, 200);
    assert.equal(adminMe.json.role, "admin");
    const adminUsers = await api("/admin/users", { token: adminToken });
    assert.equal(adminUsers.status, 200);
    assert.ok(Array.isArray(adminUsers.json), "admin users should be an array");
    assert.ok(adminUsers.json.length >= 4, "admin should see registered users");
  } finally {
    await stopServer(proc);
  }
});
